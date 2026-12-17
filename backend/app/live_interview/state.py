"""The Interviewer's Notepad — live session context stored as a JSON column
on the live session row. No Redis.

Sync port of Cadence's async state.py for CareerSync's sync SQLAlchemy
stack: the per-session lock registry holds ``threading.Lock`` handles and
``edit_notepad`` is a plain context manager. The lock registry is in-process,
so this module is correct for exactly one worker/instance (the demo profile
is ``--max-instances=1``); the production port swaps it for Postgres row
locks. Weak-value handles keep idle sessions from retaining a lock forever.
"""

from __future__ import annotations

import threading
import weakref
from collections.abc import Iterator
from contextlib import contextmanager
from enum import StrEnum

from fastapi import HTTPException
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session as DBSession

from ..db.live_interview import LiveSession

DEFAULT_DURATION_SEC = 2700  # 45 minutes; mirrors db.live_interview's default


class _LockHandle:
    """Weak-referenceable holder for a threading.Lock (locks themselves are not)."""

    __slots__ = ("lock", "__weakref__")

    def __init__(self) -> None:
        self.lock = threading.Lock()


# Short-held lock serializing read-modify-write cycles on the Notepad JSON
# column (events / execute / copilot appends / turn's final merge). This is
# deliberately separate from the interview turn lock, which is held for a
# whole SSE stream: /copilot must be able to finish while a turn is still
# streaming. Held only around a re-read + mutate + commit, never across
# network calls.
_notepad_handles: weakref.WeakValueDictionary[str, _LockHandle] = weakref.WeakValueDictionary()
_notepad_handles_guard = threading.Lock()


def notepad_handle(sid: str) -> _LockHandle:
    with _notepad_handles_guard:
        handle = _notepad_handles.get(sid)
        if handle is None:
            handle = _LockHandle()
            _notepad_handles[sid] = handle
        return handle


@contextmanager
def edit_notepad(db: DBSession, sid: str) -> Iterator[tuple[LiveSession, "Notepad"]]:
    """The single doorway for mutating a session's Notepad.

    Takes the notepad lock, loads a *fresh* row (refresh defeats the
    identity-map cache when the request session already loaded it before
    a slow await — the lost-update bug), yields ``(session, notepad)`` for
    mutation, then writes back and commits. Rolls back on any exception
    from the block, so partial mutations never leak. Every notepad writer
    goes through here — do not hand-roll lock/refresh/dump/commit again.

    The caller must hold the yielded values only for the block's duration
    and must not perform network calls inside it (the lock is held).
    """
    handle = notepad_handle(sid)
    with handle.lock:
        session = db.get(LiveSession, sid)
        if session is None:
            raise HTTPException(404, "session not found")
        db.refresh(session)
        notepad = Notepad(**(session.notepad or {}))
        try:
            yield session, notepad
        except BaseException:
            db.rollback()
            raise
        session.notepad = notepad.model_dump(mode="json")
        db.commit()


RUBRIC_SIGNALS = (
    "clarified_requirements",
    "optimal_data_structure",
    "ai_code_understood",
    "handles_edge_cases",
    "needed_heavy_hint",
)


class Phase(StrEnum):
    INTRO = "INTRO"
    CALIBRATION = "CALIBRATION"
    CORE_TASK = "CORE_TASK"
    STRESS_TEST = "STRESS_TEST"
    WRAP_UP = "WRAP_UP"


class CodeState(BaseModel):
    language: str = "python"
    current_code: str = ""
    last_diff_summary: str = ""


class LastRun(BaseModel):
    passed: int = 0
    failed: int = 0
    exec_time_ms: int | None = None
    error_summary: str = ""


class ExecutionState(BaseModel):
    total_runs: int = 0
    consecutive_failures: int = 0
    last_run: LastRun = Field(default_factory=LastRun)


COPILOT_RESPONSE_MAX_CHARS = 8_000
WHITEBOARD_SCENE_MAX_BYTES = 100_000
WHITEBOARD_SUMMARY_MAX_CHARS = 1_500


class WhiteboardState(BaseModel):
    scene_json: str = ""
    summary: str = ""
    element_count: int = 0


class CopilotEntry(BaseModel):
    ts: str = ""
    prompt: str = ""
    response: str = ""
    snippet_copied: bool = False
    audited: bool = False


class Notepad(BaseModel):
    phase: Phase = Phase.INTRO
    turns_in_phase: int = 0
    probe_depth: int = 0
    hint_level: int = 0
    pending_directives: list[str] = Field(default_factory=list)
    rubric_signals: dict[str, str] = Field(
        default_factory=lambda: {s: "PENDING" for s in RUBRIC_SIGNALS}
    )
    code_state: CodeState = Field(default_factory=CodeState)
    whiteboard_state: WhiteboardState = Field(default_factory=WhiteboardState)
    execution_state: ExecutionState = Field(default_factory=ExecutionState)
    copilot_log: list[CopilotEntry] = Field(default_factory=list)

    def record_run(
        self, passed: int, failed: int, exec_time_ms: int | None, error_summary: str
    ) -> None:
        """Apply a CODE_RUN result; a run with any failure counts as a
        consecutive failure, a clean run resets the streak."""
        self.execution_state.total_runs += 1
        self.execution_state.consecutive_failures = (
            self.execution_state.consecutive_failures + 1 if failed else 0
        )
        self.execution_state.last_run = LastRun(
            passed=passed,
            failed=failed,
            exec_time_ms=exec_time_ms,
            error_summary=error_summary[:200],
        )
