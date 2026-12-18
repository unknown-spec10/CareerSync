"""Interviewer turn and copilot SSE endpoints (Cadence Plan §6.2-6.3).

Lock discipline (barge-in guard): the per-session async turn lock is acquired
in the async route, held for the whole stream without pinning any executor
thread, and released in the stream generator's ``finally`` — which
``wrap_named_sse`` reaches promptly on client disconnect/abort by cancelling
the in-flight async read and closing the inner generator. A follow-up turn
after a barge-in therefore wakes immediately with the upstream ``httpx``
socket already closed.
"""

import asyncio
import logging
import re
from contextlib import aclosing
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session as DBSession

from ..api_deps import _get_applicant, get_db
from ..auth import require_role
from ..core.llm_router import llm_router
from ..core.time import utcnow
from ..db import LiveProblem, LiveSessionEvent, LiveTurn, SessionLocal, User
from . import machine, prompts
from .common import copilot_locks, elapsed_seconds, get_owned_live_session, turn_locks
from .limiter import check_live_copilot_limits, check_live_turn_limits
from .schemas import BargeIn, CopilotRequest, TurnRequest
from .sse import ClosingStreamingResponse, sse_event, wrap_named_sse
from .state import COPILOT_RESPONSE_MAX_CHARS, CopilotEntry, Notepad, edit_notepad

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/live-interview/{session_id}", tags=["Live Interview"])

SSE_HEADERS = {"Cache-Control": "no-cache", "X-Accel-Buffering": "no"}
TRANSCRIPT_TAIL = 6

# Notepad fields a turn owns (the ones the turn/machine actually mutate).
# execution_state is deliberately NOT turn-owned: machine.after_turn never
# touches it, and merging the turn-start snapshot over it would erase runs
# recorded mid-stream.
TURN_OWNED_FIELDS = (
    "phase",
    "turns_in_phase",
    "probe_depth",
    "hint_level",
    "pending_directives",
    "rubric_signals",
    "code_state",
)


def _apply_barge_in(db: DBSession, session_id: str, barge: BargeIn) -> None:
    """Annotate the interrupted interviewer turn with what was heard.
    Unknown/stale ids are ignored: a barge-in must never fail the turn."""
    try:
        turn_id = int(barge.interrupted_turn_id)
    except (TypeError, ValueError):
        return
    turn = db.get(LiveTurn, turn_id)
    if turn is None or turn.session_id != session_id or turn.role != "interviewer":
        return
    heard = barge.heard_text.strip()
    turn.text = f"{heard} [INTERRUPTED BY CANDIDATE]" if heard else "[INTERRUPTED BY CANDIDATE]"
    db.commit()


def _prepare_turn(db: DBSession, session, problem: LiveProblem, body: TurnRequest):
    """Pre-stream setup under the turn lock: phase/directive selection,
    candidate-turn commit, prompt assembly. Notepad mutations stay in
    memory until the reply has fully streamed (an aborted turn drops them)."""
    if body.barge_in:
        _apply_barge_in(db, session.id, body.barge_in)
    db.refresh(session)
    notepad = Notepad(**(session.notepad or {}))
    if body.current_code:
        notepad.code_state.current_code = body.current_code

    elapsed = elapsed_seconds(session)
    remaining = max(0, session.duration_sec - elapsed)

    phase = machine.current_phase(elapsed, session.duration_sec, notepad)
    if phase != notepad.phase:
        notepad.phase = phase
        notepad.turns_in_phase = 0
        notepad.probe_depth = 0

    directive, phase_ended = machine.select_directive(notepad, body.trigger, remaining <= 0)
    notepad.turns_in_phase += 1

    tail_rows = db.scalars(
        select(LiveTurn)
        .where(LiveTurn.session_id == session.id)
        .order_by(LiveTurn.id.desc())
        .limit(TRANSCRIPT_TAIL)
    ).all()
    transcript_tail = [
        {"role": "user" if t.role == "candidate" else "assistant", "content": t.text}
        for t in reversed(tail_rows)
    ]

    if body.text:
        db.add(LiveTurn(session_id=session.id, role="candidate", text=body.text))
    db.commit()

    summary = prompts.notepad_summary(
        notepad, remaining, mode=session.mode or problem.mode or "coding"
    )
    messages = prompts.interviewer_messages(
        directive,
        problem,
        transcript_tail,
        summary,
        body.text,
        role_context=session.role_context,
        mode=session.mode or problem.mode or "coding",
    )
    return notepad, remaining, phase_ended, directive, messages


def _validate_turn_request(db: DBSession, current_user, session_id: str):
    applicant = _get_applicant(current_user, db)
    session = get_owned_live_session(session_id, applicant, db)
    assert session is not None
    if session.status != "active":
        raise HTTPException(
            status_code=409,
            detail=f"Live session is {session.status}, not active.",
        )
    problem = db.get(LiveProblem, session.problem_id)
    assert problem is not None
    # Pacing after ownership/state (rejected requests spend no allowance).
    check_live_turn_limits(db, session.id)
    return session, problem


def _commit_interviewer_turn(sid: str, text: str, notepad: Notepad) -> str:
    """Persist the completed interviewer turn and turn-owned notepad fields."""
    with SessionLocal() as db2, edit_notepad(db2, sid) as (_row, current):
        interviewer_turn_row = LiveTurn(session_id=sid, role="interviewer", text=text)
        db2.add(interviewer_turn_row)
        for field in TURN_OWNED_FIELDS:
            setattr(current, field, getattr(notepad, field))
        db2.flush()
        return str(interviewer_turn_row.id)


def _prepare_copilot_request(db: DBSession, current_user, session_id: str, body: CopilotRequest):
    applicant = _get_applicant(current_user, db)
    session = get_owned_live_session(session_id, applicant, db)
    assert session is not None
    if session.mode and session.mode != "coding":
        raise HTTPException(
            status_code=400,
            detail=f"The AI assistant is not available in {session.mode} mode.",
        )
    if session.status != "active":
        raise HTTPException(
            status_code=409,
            detail=f"Live session is {session.status}, not active.",
        )
    problem = db.get(LiveProblem, session.problem_id)
    assert problem is not None
    check_live_copilot_limits(db, session.id)

    sid = session.id
    notepad_snapshot = Notepad(**(session.notepad or {}))
    # Prefer the code the client just sent; fall back to the last snapshot.
    current_code = body.current_code or notepad_snapshot.code_state.current_code
    messages = prompts.copilot_messages(
        problem,
        current_code,
        body.prompt,
        history=notepad_snapshot.copilot_log,
    )

    # Record the pacing/cap event before streaming starts so aborted or failed
    # streams still enforce the 2s interval and per-session cap.
    pacing_event = LiveSessionEvent(
        session_id=sid,
        type="COPILOT",
        payload={"status": "started"},
    )
    db.add(pacing_event)
    db.commit()
    return sid, messages, pacing_event.id


def _commit_copilot_usage(sid: str, prompt: str, response: str, event_id: int) -> None:
    """Persist the copilot log entry (prompt, bounded reply, elapsed ts) and
    finalise its pacing event off-loop."""
    with SessionLocal() as db2, edit_notepad(db2, sid) as (session_row, current):
        elapsed = 0
        if session_row.started_at is not None:
            elapsed = max(0, int((utcnow() - session_row.started_at).total_seconds()))
        ts = f"{elapsed // 60:02d}:{elapsed % 60:02d}"
        current.copilot_log.append(
            CopilotEntry(
                ts=ts,
                prompt=prompt,
                response=response[:COPILOT_RESPONSE_MAX_CHARS],
            )
        )
        event_row = db2.get(LiveSessionEvent, event_id)
        if event_row is not None:
            event_row.payload = {"chars": len(response)}


@router.post("/turn")
async def interviewer_turn(
    session_id: str,
    body: TurnRequest,
    db: Annotated[DBSession, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
):
    session, problem = await asyncio.to_thread(_validate_turn_request, db, current_user, session_id)

    # Plain values only past this point: the request-scoped ORM object must
    # not be touched from the stream (expired PET commit, other thread).
    sid = session.id
    # Keep the handle alive in this frame (and in stream's closure below):
    # the weak registry alone cannot, and a dropped handle means the next
    # request mints a different lock for the same session.
    handle, lock = turn_locks.acquire_handle(sid)
    await lock.acquire()
    try:
        notepad, remaining, phase_ended, directive, messages = await asyncio.to_thread(
            _prepare_turn, db, session, problem, body
        )
    except BaseException:
        lock.release()
        raise

    async def stream():
        _keepalive = handle  # closure cell keeps the lock handle alive
        try:
            yield sse_event(
                "state_sync",
                {
                    "phase": str(notepad.phase),
                    "remaining_sec": remaining,
                    "interviewer_state": "thinking",
                },
            )
            chunks: list[str] = []
            pending = ""
            try:
                async with aclosing(
                    llm_router.agenerate_chat_completion_stream(
                        messages=messages,
                        provider=None,
                        capability="chat",
                        temperature=0.7,
                        max_tokens=1000,
                        extra_headers={"x-opencode-session": sid},
                        reasoning_effort=None,
                    )
                ) as astream:
                    async for delta in astream:
                        chunks.append(delta)
                        yield sse_event("token", {"delta": delta})
                        pending += delta
                        while m := re.search(r"[.!?]+(?:\s|$)", pending):
                            sentence = pending[: m.end()].strip()
                            pending = pending[m.end() :]
                            if sentence:
                                yield sse_event("sentence", {"text": sentence})
            except Exception as exc:
                # Abandoned turn: in-memory notepad changes are dropped.
                logger.warning("live interviewer turn failed for %s: %s", sid, exc)
                yield sse_event("error", {"message": "Connection hiccup — try saying that again."})
                return

            if pending_tail := pending.strip():
                yield sse_event("sentence", {"text": pending_tail})

            text = "".join(chunks)
            machine.after_turn(notepad, directive)
            # Fresh DB session offloaded to a worker thread so SQLAlchemy I/O
            # and edit_notepad's threading.Lock never run on the event loop.
            turn_id = await asyncio.to_thread(_commit_interviewer_turn, sid, text, notepad)
            yield sse_event("turn_complete", {"turn_id": turn_id, "phase_ended": phase_ended})
        finally:
            lock.release()

    return ClosingStreamingResponse(
        wrap_named_sse(stream()), media_type="text/event-stream", headers=SSE_HEADERS
    )


@router.post("/copilot")
async def copilot(
    session_id: str,
    body: CopilotRequest,
    db: Annotated[DBSession, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
):
    # Keep the handle alive in this frame (and in stream's closure below) so
    # the weak registry retains the lock for the whole stream.
    handle, lock = copilot_locks.acquire_handle(session_id)
    if lock.locked():
        raise HTTPException(
            status_code=429,
            detail="A copilot request is already in progress for this session.",
        )
    await lock.acquire()
    try:
        sid, messages, pacing_event_id = await asyncio.to_thread(
            _prepare_copilot_request, db, current_user, session_id, body
        )
    except BaseException:
        lock.release()
        raise

    async def stream():
        _keepalive = handle  # closure cell keeps the lock handle alive
        try:
            chunks: list[str] = []
            try:
                async with aclosing(
                    llm_router.agenerate_chat_completion_stream(
                        messages=messages,
                        provider=None,
                        capability="chat",
                        temperature=0.7,
                        max_tokens=1000,
                        extra_headers={"x-opencode-session": sid},
                        reasoning_effort=None,
                    )
                ) as astream:
                    async for delta in astream:
                        chunks.append(delta)
                        yield sse_event("token", {"delta": delta})
            except Exception as exc:
                logger.warning("live copilot stream failed for %s: %s", sid, exc)
                yield sse_event("error", {"message": "The assistant is unreachable right now."})
                return

            text = "".join(chunks)
            # Auto-log usage and finalise the pre-stream pacing event off-loop.
            await asyncio.to_thread(_commit_copilot_usage, sid, body.prompt, text, pacing_event_id)
            yield sse_event("complete", {"chars": len(text)})
        finally:
            lock.release()

    return ClosingStreamingResponse(
        wrap_named_sse(stream()), media_type="text/event-stream", headers=SSE_HEADERS
    )
