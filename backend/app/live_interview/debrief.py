"""Poll-driven debrief grading service.

One grading attempt runs *inside* a GET /debrief request (never a
post-response background task — Cloud Run throttles CPU once the response
is sent, AGENTS.md #7). The route owns storage/attempt bookkeeping and
status transitions; this module owns producing one validated payload:

    messages -> llm_router (json_object, low reasoning) -> defensive parse
    -> DebriefPayload -> check_hard_facts -> one silent corrective retry
    on schema/fact issues (Cadence semantics, capped at 2 provider calls).
"""
import logging
import time
from typing import Any, Dict

from sqlalchemy.orm import Session as DBSession

from ..config import LIVE_INTERVIEW_CONFIG, settings
from ..core.llm_router import AdapterClientError, llm_router
from ..db import LiveProblem, LiveSession, LiveSessionEvent, LiveTurn
from .evaluation import check_hard_facts, parse_json_object
from .prompts import debrief_messages
from .schemas import DebriefPayload
from .state import Notepad

logger = logging.getLogger(__name__)


class DebriefGradeError(RuntimeError):
    """The grading attempt failed in a caller-recoverable way (provider,
    JSON, or schema). The route stores it as a retryable error debrief."""


def execution_enabled() -> bool:
    """Whether a runner is configured. Read by routes for response flags and
    by grading for the prompt/facts guard — one definition, two readers."""
    return bool(settings.RUNNER_URL)


def build_grading_context(db: DBSession, session: LiveSession, notepad: Notepad) -> Dict[str, Any]:
    """Ground-truth counters the facts check compares claims against."""
    run_events = (
        db.query(LiveSessionEvent)
        .filter(
            LiveSessionEvent.session_id == session.id,
            LiveSessionEvent.type == "CODE_RUN",
        )
        .all()
    )
    return {
        "total_runs": notepad.execution_state.total_runs,
        "best_passed": max(
            (int((e.payload or {}).get("passed") or 0) for e in run_events), default=0
        ),
        "total_cases": max(
            (
                int((e.payload or {}).get("passed") or 0)
                + int((e.payload or {}).get("failed") or 0)
                for e in run_events
            ),
            default=0,
        ),
        "copilot_calls": len(notepad.copilot_log),
        "ai_pasted_count": sum(1 for e in notepad.copilot_log if e.snippet_copied),
    }


def grade_debrief(db: DBSession, session: LiveSession) -> DebriefPayload:
    """Produce one validated debrief payload for an EVALUATING session.

    Raises DebriefGradeError when no usable payload was produced within the
    2-call budget. Soft fact warnings on the second attempt are accepted
    and logged rather than blocking the student (Cadence semantics).
    """
    session_id = session.id
    problem = db.get(LiveProblem, session.problem_id)
    if problem is None:
        raise DebriefGradeError(f"problem '{session.problem_id}' not found")
    notepad = Notepad(**(session.notepad or {}))
    transcript = (
        db.query(LiveTurn)
        .filter(LiveTurn.session_id == session_id)
        .order_by(LiveTurn.id)
        .all()
    )
    enabled = execution_enabled()
    mode = session.mode or problem.mode or "coding"
    role_context = session.role_context
    ctx = build_grading_context(db, session, notepad)
    messages = debrief_messages(
        problem,
        transcript,
        notepad,
        execution_enabled=enabled,
        mode=mode,
        role_context=role_context,
    )
    # Release the read transaction before outbound LLM calls so the database
    # connection is returned to the pool instead of staying pinned across calls.
    db.commit()

    issues: list[str] = []
    errors: list[str] = []
    for attempt in range(2):  # one silent corrective retry, capped at 2 calls
        attempt_messages = messages
        if attempt == 1 and issues:
            attempt_messages = [
                *messages,
                {
                    "role": "user",
                    "content": (
                        "Your previous debrief response had problems. Fix exactly these "
                        "and return ONLY the corrected JSON object:\n"
                        + "\n".join(f"- {issue}" for issue in issues)
                    ),
                },
            ]
        try:
            res = llm_router.generate_chat_completion(
                messages=attempt_messages,
                provider=None,
                capability="chat",
                temperature=0.2,
                max_tokens=int(LIVE_INTERVIEW_CONFIG["DEBRIEF_MAX_TOKENS"]),
                response_format={"type": "json_object"},
                timeout=int(LIVE_INTERVIEW_CONFIG["DEBRIEF_TIMEOUT_SECONDS"]),
                extra_headers={"x-opencode-session": session_id},
                # Confirmed A1: debrief reasoning is the one explicit opt-in;
                # it overrides OPENCODE_DISABLE_REASONING for this call only.
                reasoning_effort="low",
            )
            payload_obj = DebriefPayload(**parse_json_object(res["content"]))
        except (RuntimeError, ValueError, AdapterClientError) as exc:
            issues = [f"JSON/schema: {exc}"]
            errors.append(str(exc))
            logger.warning("live debrief attempt %s failed for %s: %s", attempt, session_id, exc)
            if attempt == 0:
                time.sleep(1)  # brief pause before the silent retry
                continue
            break
        except Exception:
            logger.exception("live debrief grading crashed for %s", session_id)
            raise DebriefGradeError("evaluation crashed unexpectedly")

        issues = check_hard_facts(payload_obj, ctx, execution_enabled=enabled, mode=mode)
        if not issues:
            return payload_obj
        if attempt == 0:
            time.sleep(1)
            continue
        logger.warning(
            "live debrief hard-fact warnings accepted for %s: %s", session_id, issues
        )
        return payload_obj

    raise DebriefGradeError((errors[-1] if errors else "unknown error")[:500])
