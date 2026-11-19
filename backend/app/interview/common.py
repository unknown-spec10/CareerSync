"""Interview System v2 — shared route helpers.

Single home for the small utilities used by both route modules
(:mod:`sessions` and :mod:`streaming`): the sendBeacon HMAC helpers,
question shaping, the retry budget, the generic async-generator streaming
adapters, and the SSE hygiene wrappers (idle timeout + heartbeat comments,
audit §4.2). No routes are defined here.

The generic request dependencies (``get_db``, ``_get_applicant``) live in
:mod:`app.api_deps`, so ``learning`` does not import interview private helpers
(P1-13). This module exposes only interview-specific helpers.
"""
import asyncio
import json
import logging
import time
from typing import Any, AsyncGenerator, Optional

from fastapi import HTTPException
from sqlalchemy.orm import Session as DBSession

from ..config import settings, INTERVIEW_CONFIG_V2
from ..db import Applicant, InterviewQuestion, InterviewSession
from .schemas import QuestionOut

logger = logging.getLogger(__name__)

MAX_EVAL_RETRIES = 3  # total attempts per answer (initial + 2 retries)

# SSE hygiene (audit §4.2): idle streams must not pin a uvicorn worker
# forever. Streams are cut after SSE_STREAM_TIMEOUT_SECONDS and emit an
# SSE comment (`: ping`) whenever idle for SSE_HEARTBEAT_INTERVAL_SECONDS.
# Frontend fetch-loops only react to `data: ` lines, so comments are a
# no-op for the UI while keeping proxies/load-balancers from closing
# idle connections.
SSE_STREAM_TIMEOUT_SECONDS = INTERVIEW_CONFIG_V2.get("SSE_STREAM_TIMEOUT_SECONDS", 120)
SSE_HEARTBEAT_INTERVAL_SECONDS = INTERVIEW_CONFIG_V2.get("SSE_HEARTBEAT_INTERVAL_SECONDS", 15)


def _hmac_key() -> Optional[bytes]:
    secret = settings.SECRET_KEY
    if not secret:
        return None
    return secret.encode()


def _make_abandon_token(session_id: str, applicant_id: int) -> str:
    """Single-purpose HMAC token authorizing abandonment of ONE session.

    navigator.sendBeacon cannot set Authorization headers, so the abandon
    endpoint accepts this token instead. It grants no other capability and is
    only derivable with the server-side SECRET_KEY. Fails closed when no
    secret is configured.
    """
    import hmac
    import hashlib
    key = _hmac_key()
    if key is None:
        logger.error("Refusing to mint abandon token: SECRET_KEY is not configured")
        raise HTTPException(status_code=500, detail="Server misconfiguration")
    msg = f"abandon:{session_id}:{applicant_id}".encode()
    return hmac.new(key, msg, hashlib.sha256).hexdigest()


def _abandon_token_is_valid(session, token: Optional[str]) -> bool:
    if not token:
        return False
    key = _hmac_key()
    if key is None:
        logger.error("Refusing to verify abandon token: SECRET_KEY is not configured")
        return False
    import hmac
    import hashlib
    msg = f"abandon:{session.id}:{session.applicant_id}".encode()
    expected = hmac.new(key, msg, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, str(token))


def get_owned_session(
    session_id: str,
    applicant: Applicant,
    db: DBSession,
    *,
    required: bool = True,
) -> Optional[InterviewSession]:
    """Fetch an interview session the applicant owns.

    One definition replaces variants that returned 404, 403, or silently did nothing.
    Ordering is deliberate and must not change: a missing session is 404 before ownership
    is considered, so the error does not reveal whether a session id exists.

    With ``required=False`` a missing session returns ``None`` instead of raising; a
    session owned by someone else still raises 403, because that is not a missing row.
    """
    session = db.query(InterviewSession).filter_by(id=session_id).first()
    if not session:
        if not required:
            return None
        raise HTTPException(status_code=404, detail="Interview session not found.")
    if session.applicant_id != applicant.id:
        raise HTTPException(status_code=403, detail="Not your session.")
    return session


def _question_to_out(q: InterviewQuestion, number: int, total: int, hint: Optional[str] = None) -> QuestionOut:
    return QuestionOut(
        id=q.id,
        text=q.question_text,
        question_number=number,
        total_questions=total,
        skill_tag=q.skill_tag,
        hint=hint,
    )


# ---------------------------------------------------------------------------
# GET /api/interview/study-plan/{session_id}  — SSE stream
# ---------------------------------------------------------------------------

async def _stream_cached_plan(plan_text: str) -> AsyncGenerator[str, None]:
    """Yield cached study plan in small chunks to simulate streaming animation quickly."""
    import asyncio
    chunk_size = 120
    for i in range(0, len(plan_text), chunk_size):
        chunk = plan_text[i:i+chunk_size]
        yield f"data: {json.dumps({'token': chunk})}\n\n"
        await asyncio.sleep(0.005)
    yield "data: [DONE]\n\n"


async def wrap_sse_with_heartbeat(
    stream: AsyncGenerator[str, None],
    timeout: float = SSE_STREAM_TIMEOUT_SECONDS,
    heartbeat_interval: float = SSE_HEARTBEAT_INTERVAL_SECONDS,
) -> AsyncGenerator[str, None]:
    """Bound an SSE stream with an idle timeout and heartbeat comments.

    Yields upstream chunks unchanged; when no chunk arrives within
    ``heartbeat_interval`` seconds a ``: ping`` comment keeps the
    connection alive. Stops after ``timeout`` seconds total so a stalled
    LLM can never pin a worker indefinitely. The inner generators already
    terminate with ``data: [DONE]`` on the success path.
    """
    start = time.monotonic()
    iterator = stream.__aiter__()
    # A single in-flight `__anext__` task survives heartbeat timeouts via
    # shield: timing out the wait must never cancel the upstream generator.
    pending = None
    try:
        while True:
            elapsed = time.monotonic() - start
            if elapsed >= timeout:
                logger.warning("SSE stream cut after %.0fs idle timeout", timeout)
                return
            if pending is None:
                pending = asyncio.ensure_future(iterator.__anext__())
            try:
                item = await asyncio.wait_for(
                    asyncio.shield(pending), timeout=heartbeat_interval
                )
                pending = None
                yield item
            except (StopAsyncIteration, StopIteration):
                return
            except asyncio.TimeoutError:
                yield ": ping\n\n"
    finally:
        if pending is not None and not pending.done():
            pending.cancel()


