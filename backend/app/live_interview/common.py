"""Live-interview route helpers: ownership, per-session locks, lock registry.

Mirrors the old interview package's helper contracts (404 before ownership,
403 for someone else's row) for LiveSession. All registries are in-process:
correct for the demo's single instance, swapped for Postgres row locks on
the production port.
"""

import asyncio
import datetime
import threading
import weakref
from collections.abc import Callable
from contextlib import contextmanager
from typing import Any

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session as DBSession

from ..core.time import utcnow
from ..db import Applicant, LiveSession


def elapsed_seconds(session: LiveSession, now: datetime.datetime | None = None) -> int:
    """Active elapsed seconds for a live session, excluding paused intervals."""
    if session.started_at is None:
        return 0
    current = now or utcnow()
    effective_now = (
        session.paused_at
        if session.status == "paused" and session.paused_at is not None
        else current
    )
    raw_elapsed = int((effective_now - session.started_at).total_seconds())
    paused_total = int(session.paused_total_sec or 0)
    return max(0, raw_elapsed - paused_total)


def finalize_open_pause(session: LiveSession, now: datetime.datetime | None = None) -> None:
    """Fold an open pause interval into ``paused_total_sec`` and clear ``paused_at``."""
    if session.paused_at is None:
        return
    current = now or utcnow()
    delta = max(0, int((current - session.paused_at).total_seconds()))
    session.paused_total_sec = int(session.paused_total_sec or 0) + delta
    session.paused_at = None


def get_owned_live_session(
    session_id: str,
    applicant: Applicant,
    db: DBSession,
    *,
    required: bool = True,
) -> LiveSession | None:
    """Fetch a live session the applicant owns (404 missing, 403 not theirs).

    Same ordering contract as the old ``get_owned_session``: a missing
    session is 404 before ownership is considered, so the error does not
    reveal whether an id exists. ``required=False`` ⇒ missing is None;
    someone else's session still 403s.
    """
    session = db.scalars(select(LiveSession).where(LiveSession.id == session_id)).first()
    if not session:
        if not required:
            return None
        # Wording deliberately matches the legacy helper/generator messages:
        # the learning-path trigger (a preserved legacy path) pins this detail.
        raise HTTPException(status_code=404, detail="Interview session not found.")
    if session.applicant_id != applicant.id:
        raise HTTPException(status_code=403, detail="Not your session.")
    return session


def require_live_session(
    session_id: str,
    applicant: Applicant,
    db: DBSession,
    *,
    statuses: tuple[str, ...] = ("active",),
) -> LiveSession:
    """Owned session that must currently be in one of ``statuses`` (409 else)."""
    session = get_owned_live_session(session_id, applicant, db)
    assert session is not None  # required=True never returns None
    if session.status not in statuses:
        raise HTTPException(
            status_code=409, detail=f"Live session is {session.status}, not {'/'.join(statuses)}."
        )
    return session


# --- lock registries ---------------------------------------------------------
# A paid start is not idempotent, and a turn stream holds its lock for the
# whole SSE response. Both serialize per id in-process (single instance).

_START_LOCKS: dict[int, threading.Lock] = {}
_START_LOCKS_GUARD = threading.Lock()


def start_lock(applicant_id: int) -> threading.Lock:
    """Per-applicant lock serialising (re)starts so a duplicate create can
    never double-charge: the second caller reuses the first caller's paid
    CREATED/ACTIVE session inside the lock."""
    with _START_LOCKS_GUARD:
        return _START_LOCKS.setdefault(applicant_id, threading.Lock())


class _LockHandle:
    """Weak-referenceable holder for a lock (locks themselves are not)."""

    __slots__ = ("lock", "__weakref__")

    def __init__(self, lock_factory: Callable[[], Any] = threading.Lock) -> None:
        self.lock = lock_factory()


class _LockRegistry:
    """Weak-value registry of per-key locks (idle keys retain nothing)."""

    def __init__(self, lock_factory: Callable[[], Any] = threading.Lock) -> None:
        self._lock_factory = lock_factory
        self._handles: weakref.WeakValueDictionary[str, _LockHandle] = weakref.WeakValueDictionary()
        self._guard = threading.Lock()

    def handle(self, key: str) -> _LockHandle:
        with self._guard:
            handle = self._handles.get(key)
            if handle is None:
                handle = _LockHandle(self._lock_factory)
                self._handles[key] = handle
            return handle

    def lock(self, key: str) -> Any:
        return self.handle(key).lock

    def acquire_handle(self, key: str) -> tuple[_LockHandle, Any]:
        """Return (handle, lock); the CALLER must keep the handle alive for
        as long as it holds/wait on the lock. Returning the bare lock loses
        the handle to refcounting (the weak registry alone cannot keep it),
        so the next caller would mint a different lock for the same key —
        found by a duplicate-debrief-insert race in the real run."""
        handle = self.handle(key)
        return handle, handle.lock


# One turn per session at a time (async lock held across the whole SSE stream);
# one copilot stream per session at a time (async non-blocking acquire, separate
# from turn_locks so copilot can run mid-turn); one debrief grading attempt per
# session at a time (sync non-blocking acquire); one on-demand AI Guru
# regeneration per applicant at a time (sync blocking acquire); code execution
# and evaluation retries serialize their limit-check-plus-record sequence across
# concurrent requests.
turn_locks = _LockRegistry(asyncio.Lock)
copilot_locks = _LockRegistry(asyncio.Lock)
eval_locks = _LockRegistry(threading.Lock)
ai_guru_locks = _LockRegistry(threading.Lock)
execute_locks = _LockRegistry(threading.Lock)
retry_eval_locks = _LockRegistry(threading.Lock)


@contextmanager
def session_operation_lock(registry: _LockRegistry, session_id: str):
    """Hold a registry lock while keeping its weak-registry handle alive."""
    handle, lock = registry.acquire_handle(session_id)
    with lock:
        yield handle
