"""Live-interview lifecycle routes: problems, create/start, events, execute,
end/debrief (poll-driven grading), abandon, active-resume, history, AI Guru.

Ownership mirrors the old interview package (student role, applicant-scoped,
404 before 403 via get_owned_live_session). Credits follow the house pattern:
eligibility check -> persist -> charge_for_success, delete-on-charge-failure.
Grading runs inline inside GET /debrief polls — no post-response tasks.
"""
import logging
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session as DBSession

from ..api_deps import _get_applicant, get_db
from ..auth import require_role
from ..config import CREDIT_CONFIG
from ..core.credit_service import CreditService, commit_credits
from ..core.time import utcnow
from ..db import (
    Job,
    LiveDebrief,
    LiveProblem,
    LiveSession,
    LiveSessionEvent,
    LiveTurn,
    active_job_criteria,
)
from . import runner_client
from .ai_guru import generate_live_ai_guru_profile
from .common import eval_locks, get_owned_live_session, start_lock
from .debrief import DebriefGradeError, execution_enabled, grade_debrief
from .evaluation import overall_score as rubric_overall_score
from .limiter import check_live_start_limits
from .problems import match_problem_slug, problem_in_band
from .schemas import (
    AiAssistUsedEvent,
    CodeRunEvent,
    CodeSnapshotEvent,
    CreateSession,
    EndRequest,
    EventBatch,
    ExecuteRequest,
    ProblemOut,
    SessionCreated,
)
from .state import CodeState, CopilotEntry, Notepad, edit_notepad

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/live-interview", tags=["Live Interview"])

MAX_DEBRIEF_ATTEMPTS = 2


def _problem_out(problem: LiveProblem) -> ProblemOut:
    return ProblemOut(
        id=problem.id, title=problem.title,
        statement=problem.statement, difficulty=problem.difficulty,
    )


def _created_response(session: LiveSession, problem: LiveProblem, language: str) -> SessionCreated:
    return SessionCreated(
        session_id=session.id,
        status=session.status,
        duration_sec=session.duration_sec,
        language=language,
        problem=_problem_out(problem),
        initial_code=problem.starter_code or {},
        execution_enabled=execution_enabled(),
    )


def _suggested_slug(applicant, db: DBSession) -> Optional[str]:
    """Soft lobby hint from the parsed resume (Decision 5): a suggestion,
    never a gate — and never a mislevelled one. The matched problem must
    sit inside the caller's experience band (the same junior/mid/senior
    rule the learning path applies to its LeetCode pool); an out-of-band
    match suggests nothing rather than mislevelling the student. The
    ``?job_id=`` bridge deliberately skips this filter: an explicit role
    defines what is needed. None when nothing matches."""
    try:
        parsed = applicant.parsed_record
        if parsed is None:
            return None
        from ..resume.profile_view import summary_fields

        fields = summary_fields(parsed)
        haystack = " ".join(
            [str(fields.get("target_role") or "")]
            + [str(s.get("name", "")) if isinstance(s, dict) else str(s) for s in (fields.get("skills") or [])]
        )
        level = str(fields.get("experience_level") or "junior")
    except Exception:
        logger.debug("live-interview suggestion lookup failed", exc_info=True)
        return None
    slug = match_problem_slug(haystack)
    if slug is not None and not problem_in_band(level, slug):
        return None
    return slug


def _job_suggested_slug(job: Job) -> Optional[str]:
    """Problem hint from a job's title and skill lists — same rules, so
    "Practice for this role" suggests a problem the role actually needs."""
    def skill_names(raw) -> list:
        if not isinstance(raw, list):
            return []
        return [
            str(s.get("name", "")) if isinstance(s, dict) else str(s)
            for s in raw
        ]

    haystack = " ".join(
        [str(job.title or "")]
        + skill_names(job.required_skills)
        + skill_names(job.optional_skills)
    )
    return match_problem_slug(haystack)


@router.get("/problems")
def list_problems(
    db: DBSession = Depends(get_db),
    current_user=Depends(require_role("student")),
    job_id: Optional[int] = None,
):
    """Problem bank for the lobby picker (+ execution flag + soft hint).

    ``job_id`` makes the hint role-aware (the "Practice for this role"
    bridge): the job must pass ``active_job_criteria`` — a hidden or
    expired job is not suggestible — and answers 404 when it does not,
    mirroring the public job-detail route. A job that matches no problem
    falls back to the resume hint, still a suggestion, never a gate.
    """
    applicant = _get_applicant(current_user, db)
    suggested = None
    suggested_for_job = False
    if job_id is not None:
        job = (
            db.query(Job)
            .filter(Job.id == job_id, *active_job_criteria(utcnow()))
            .first()
        )
        if job is None:
            raise HTTPException(status_code=404, detail="job not found")
        suggested = _job_suggested_slug(job)
        suggested_for_job = suggested is not None
    if suggested is None:
        suggested = _suggested_slug(applicant, db)
    rows = db.query(LiveProblem).order_by(LiveProblem.id).all()
    return {
        "problems": [
            {
                "id": p.id,
                "title": p.title,
                "difficulty": p.difficulty,
                "duration_sec": p.duration_sec,
            }
            for p in rows
        ],
        "execution_enabled": execution_enabled(),
        "suggested_slug": suggested,
        "suggested_for_job": suggested_for_job,
    }


def _create_or_reuse(data: CreateSession, db: DBSession, applicant) -> SessionCreated:
    problem = db.get(LiveProblem, data.problem_slug)
    if problem is None:
        raise HTTPException(status_code=404, detail=f"problem '{data.problem_slug}' not found")
    if data.language not in (problem.starter_code or {}):
        raise HTTPException(
            status_code=400,
            detail=f"no starter code for language '{data.language}' on problem '{problem.id}'",
        )

    # Reuse CREATED or ACTIVE (Phase 3 guard): refreshing between create and
    # start must land on the same paid session, never a second 10-credit
    # charge. A still-unstarted CREATED session adopts the caller's latest
    # problem/language in place (notepad reset) so nobody is silently
    # dropped into the wrong problem; an ACTIVE session is already running
    # and is returned untouched (the lobby offers Resume for it).
    existing = (
        db.query(LiveSession)
        .filter(
            LiveSession.applicant_id == applicant.id,
            LiveSession.status.in_(("created", "active")),
        )
        .order_by(LiveSession.created_at.desc())
        .first()
    )
    if existing is not None:
        existing_problem = db.get(LiveProblem, existing.problem_id)
        assert existing_problem is not None
        language = Notepad(**(existing.notepad or {})).code_state.language
        if existing.status == "created" and (
            existing.problem_id != problem.id or language != data.language
        ):
            existing.problem_id = problem.id
            existing.duration_sec = problem.duration_sec
            existing.notepad = Notepad(
                code_state=CodeState(language=data.language)
            ).model_dump(mode="json")
            db.commit()
            db.refresh(existing)
            existing_problem = problem
            language = data.language
        return _created_response(existing, existing_problem, language)

    check_live_start_limits(applicant.id, db)

    cost = int(CREDIT_CONFIG["LIVE_INTERVIEW_COST"])
    credit_service = CreditService(db)
    eligible, msg, _ctx = credit_service.check_eligibility(
        applicant_id=applicant.id,
        activity_type="full_interview",
        custom_cost=cost,
    )
    # Eligibility may have staged writes (account/stats creation, refill);
    # the service only flushes, so the route commits — before the 402 too.
    commit_credits(db, context=f"live-interview eligibility for applicant {applicant.id}")
    if not eligible:
        raise HTTPException(status_code=402, detail=msg)

    session = LiveSession(
        applicant_id=applicant.id,
        problem_id=problem.id,
        duration_sec=problem.duration_sec,
        notepad=Notepad(code_state=CodeState(language=data.language)).model_dump(mode="json"),
    )
    db.add(session)
    db.commit()
    session_id = session.id

    try:
        credit_service.charge_for_success(
            applicant.id,
            "full_interview",
            cost,
            reference_type="live_interview_session",
            description=f"Started live interview ({problem.id}, {data.language})",
        )
    except Exception:
        logger.error("Live-interview credit deduction failed; deleting session %s", session_id, exc_info=True)
        try:
            db.rollback()
            unpaid = db.get(LiveSession, session_id)
            if unpaid is not None:
                db.delete(unpaid)
                db.commit()
        except Exception:
            db.rollback()
            logger.exception("Could not delete unpaid live session %s after a failed charge", session_id)
        raise HTTPException(
            status_code=402, detail="Could not charge credits for this session. Please try again."
        )

    db.refresh(session)
    return _created_response(session, problem, data.language)


@router.post("/sessions", response_model=SessionCreated)
def create_session(
    data: CreateSession,
    db: DBSession = Depends(get_db),
    current_user=Depends(require_role("student")),
):
    applicant = _get_applicant(current_user, db)
    with start_lock(applicant.id):
        return _create_or_reuse(data, db, applicant)


@router.post("/{session_id}/start")
def start_session(
    session_id: str,
    db: DBSession = Depends(get_db),
    current_user=Depends(require_role("student")),
):
    applicant = _get_applicant(current_user, db)
    session = get_owned_live_session(session_id, applicant, db)
    assert session is not None
    if session.status == "created":
        session.status = "active"
        session.started_at = utcnow()
        db.commit()
        db.refresh(session)
    elif session.status != "active":
        raise HTTPException(
            status_code=409, detail=f"Live session is {session.status}, not created/active."
        )
    return {
        "session_id": session.id,
        "status": session.status,
        "started_at": session.started_at.isoformat() if session.started_at else None,
        "duration_sec": session.duration_sec,
        "execution_enabled": execution_enabled(),
    }


@router.get("/active")
def get_active_session(
    db: DBSession = Depends(get_db),
    current_user=Depends(require_role("student")),
):
    """Caller's latest CREATED/ACTIVE session with full UI state — the
    reload-resume path (a refresh must not orphan a paid session). Scoped
    per applicant: never another user's session."""
    applicant = _get_applicant(current_user, db)
    session = (
        db.query(LiveSession)
        .filter(
            LiveSession.applicant_id == applicant.id,
            LiveSession.status.in_(("created", "active")),
        )
        .order_by(LiveSession.created_at.desc())
        .first()
    )
    if session is None:
        return {"status": "none"}
    problem = db.get(LiveProblem, session.problem_id)
    notepad = Notepad(**(session.notepad or {}))
    elapsed = 0
    if session.started_at is not None:
        elapsed = max(0, int((utcnow() - session.started_at).total_seconds()))

    def turn_ts(ts) -> str:
        e = 0
        if session.started_at is not None:
            e = max(0, int((ts - session.started_at).total_seconds()))
        return f"{e // 60:02d}:{e % 60:02d}"

    transcript = [
        {"role": t.role, "text": t.text, "ts": turn_ts(t.ts)}
        for t in db.query(LiveTurn)
        .filter(LiveTurn.session_id == session.id)
        .order_by(LiveTurn.id)
        .all()
    ]
    return {
        "status": session.status,
        "session_id": session.id,
        "problem": _problem_out(problem).model_dump() if problem else None,
        "initial_code": (problem.starter_code or {}) if problem else {},
        "language": notepad.code_state.language,
        "code": notepad.code_state.current_code,
        "phase": str(notepad.phase),
        "remaining_sec": max(0, session.duration_sec - elapsed),
        "duration_sec": session.duration_sec,
        "transcript": transcript,
        "execution_enabled": execution_enabled(),
    }


@router.post("/{session_id}/abandon")
def abandon_session(
    session_id: str,
    db: DBSession = Depends(get_db),
    current_user=Depends(require_role("student")),
):
    """Discard an in-progress session without burning an evaluation."""
    applicant = _get_applicant(current_user, db)
    session = get_owned_live_session(session_id, applicant, db)
    assert session is not None
    if session.status in ("created", "active"):
        session.status = "abandoned"
        session.ended_at = utcnow()
        db.commit()
        db.refresh(session)
    return {"session_id": session.id, "status": session.status}


@router.get("/history")
def get_live_history(
    db: DBSession = Depends(get_db),
    current_user=Depends(require_role("student")),
):
    """Caller's live sessions, newest first (lobby list)."""
    applicant = _get_applicant(current_user, db)
    rows = (
        db.query(LiveSession, LiveProblem)
        .join(LiveProblem, LiveProblem.id == LiveSession.problem_id)
        .filter(LiveSession.applicant_id == applicant.id)
        .order_by(LiveSession.created_at.desc())
        .limit(50)
        .all()
    )
    return [
        {
            "session_id": s.id,
            "status": s.status,
            "problem_id": p.id,
            "problem_title": p.title,
            "difficulty": p.difficulty,
            "overall_score": s.overall_score,
            "created_at": s.created_at.isoformat() if s.created_at else None,
            "started_at": s.started_at.isoformat() if s.started_at else None,
            "completed_at": s.completed_at.isoformat() if s.completed_at else None,
        }
        for s, p in rows
    ]


def _record_ai_usage(notepad: Notepad, event: AiAssistUsedEvent) -> None:
    entry = CopilotEntry(ts=event.ts, prompt=event.prompt, snippet_copied=event.pasted, audited=False)
    if event.pasted:
        for prev in reversed(notepad.copilot_log):
            if prev.prompt == event.prompt:
                prev.snippet_copied = True
                break
        else:
            notepad.copilot_log.append(entry)
        if "AUDIT_AI_CODE" not in notepad.pending_directives:
            notepad.pending_directives.append("AUDIT_AI_CODE")
    else:
        notepad.copilot_log.append(entry)


@router.post("/{session_id}/events")
def post_events(
    session_id: str,
    body: EventBatch,
    db: DBSession = Depends(get_db),
    current_user=Depends(require_role("student")),
):
    applicant = _get_applicant(current_user, db)
    get_owned_live_session(session_id, applicant, db)
    with edit_notepad(db, session_id) as (session, notepad):
        if session.status != "active":
            raise HTTPException(
                status_code=409, detail=f"Live session is {session.status}, not active."
            )
        for event in body.events:
            db.add(LiveSessionEvent(session_id=session_id, type=event.type, payload=event.model_dump(mode="json")))
            if isinstance(event, CodeSnapshotEvent):
                notepad.code_state.current_code = event.code
                notepad.code_state.last_diff_summary = event.diff_summary
                if event.language:
                    notepad.code_state.language = event.language
            elif isinstance(event, AiAssistUsedEvent):
                _record_ai_usage(notepad, event)
            elif isinstance(event, CodeRunEvent):
                notepad.record_run(event.passed, event.failed, event.exec_time_ms, event.error_summary)
    return {"ok": True}


def _run_error(result: dict) -> str:
    for case in result.get("cases", []):
        if not case.get("passed") and case.get("error"):
            return str(case["error"])[:200]
    return ""


@router.post("/{session_id}/execute")
def execute_code(
    session_id: str,
    body: ExecuteRequest,
    db: DBSession = Depends(get_db),
    current_user=Depends(require_role("student")),
):
    """Run code via the runner. Phase 1: no runner configured -> 503 before
    any work (the frontend hides Run off the same flag)."""
    applicant = _get_applicant(current_user, db)
    session = get_owned_live_session(session_id, applicant, db)
    assert session is not None
    if session.status != "active":
        raise HTTPException(status_code=409, detail=f"Live session is {session.status}, not active.")
    if not execution_enabled():
        raise HTTPException(status_code=503, detail="Code execution is not configured.")

    problem = db.get(LiveProblem, session.problem_id)
    assert problem is not None
    language = body.language or Notepad(**(session.notepad or {})).code_state.language
    harness = (problem.test_harness or {}).get(language)
    if not harness:
        raise HTTPException(status_code=400, detail=f"no test harness for language '{language}'")

    try:
        result = runner_client.run_code(
            language,
            body.code,
            harness,
            expected_case_ids=(problem.test_harness or {}).get("case_ids", []),
        )
    except runner_client.RunnerError as exc:
        raise HTTPException(status_code=502, detail=str(exc))

    with edit_notepad(db, session_id) as (_session, fresh):
        fresh.record_run(result["passed"], result["failed"], result["exec_time_ms"], _run_error(result))
        db.add(
            LiveSessionEvent(
                session_id=session_id,
                type="CODE_RUN",
                payload={k: result.get(k) for k in ("passed", "failed", "exec_time_ms", "cases")},
            )
        )
        consecutive_failures = fresh.execution_state.consecutive_failures

    return {
        **result,
        "console_output": (result.get("console_output") or "")[:1000],
        "should_trigger_interviewer": consecutive_failures >= 3,
    }


@router.post("/{session_id}/end")
def end_session(
    session_id: str,
    body: EndRequest,
    db: DBSession = Depends(get_db),
    current_user=Depends(require_role("student")),
):
    """Lock the session into EVALUATING. Grading happens inline on the next
    GET /debrief poll — nothing is scheduled after this response."""
    applicant = _get_applicant(current_user, db)
    get_owned_live_session(session_id, applicant, db)
    with edit_notepad(db, session_id) as (session, notepad):
        if session.status in ("created", "active"):
            session.status = "evaluating"
            session.ended_at = utcnow()
            if body.final_code:
                notepad.code_state.current_code = body.final_code
        result = {"session_id": session.id, "status": session.status}
    return result


def _error_attempts(row: Optional[LiveDebrief]) -> int:
    if row is None:
        return 0
    try:
        return int((row.payload or {}).get("_eval_attempts") or 0)
    except (TypeError, ValueError):
        return 0


def _store_error(db: DBSession, session_id: str, message: str, attempts: int) -> None:
    row = db.get(LiveDebrief, session_id)
    payload = {"error": message[:500], "_eval_attempts": attempts}
    if row is None:
        db.add(LiveDebrief(session_id=session_id, payload=payload))
    else:
        row.payload = payload
    db.commit()


@router.get("/{session_id}/debrief")
def get_debrief(
    session_id: str,
    db: DBSession = Depends(get_db),
    current_user=Depends(require_role("student")),
):
    """Poll endpoint. While EVALUATING with attempts left, this request
    itself grades inline (the poll *is* the worker — see debrief.py)."""
    applicant = _get_applicant(current_user, db)
    session = get_owned_live_session(session_id, applicant, db)
    assert session is not None

    if session.status == "abandoned":
        return {"session_id": session.id, "status": "ABANDONED"}

    row = db.get(LiveDebrief, session.id)
    if row is not None and "error" not in (row.payload or {}):
        return {"session_id": session.id, "status": "READY", **(row.payload or {})}
    if session.status != "evaluating":
        return {"session_id": session.id, "status": "PENDING"}

    attempts = _error_attempts(row)
    if row is not None and "error" in (row.payload or {}) and attempts >= MAX_DEBRIEF_ATTEMPTS:
        return {
            "session_id": session.id,
            "status": "ERROR",
            "message": (row.payload or {}).get("error"),
        }

    _eval_handle, lock = eval_locks.acquire_handle(session.id)
    if not lock.acquire(blocking=False):
        return {"session_id": session.id, "status": "PENDING"}
    try:
        try:
            payload_obj = grade_debrief(db, session)
        except DebriefGradeError as exc:
            _store_error(db, session.id, str(exc), attempts + 1)
            return {"session_id": session.id, "status": "ERROR", "message": str(exc)[:500]}
        except Exception:
            logger.exception("live debrief grading crashed for %s", session.id)
            _store_error(db, session.id, "evaluation crashed unexpectedly", attempts + 1)
            return {"session_id": session.id, "status": "ERROR", "message": "evaluation crashed unexpectedly"}

        payload = payload_obj.model_dump(mode="json")
        if row is not None:
            db.delete(row)
        db.add(LiveDebrief(session_id=session.id, payload=payload))
        db.flush()
        session.overall_score = rubric_overall_score(payload_obj)
        session.status = "ready"
        session.completed_at = utcnow()
        db.commit()
    finally:
        lock.release()

    # Best-effort AI Guru refresh from the new debrief; a profile failure
    # must never turn a READY debrief into an error.
    try:
        generate_live_ai_guru_profile(applicant.id, db, latest_session_id=session.id)
    except Exception:
        logger.exception("live AI Guru refresh failed for applicant %s", applicant.id)
    return {"session_id": session.id, "status": "READY", **payload}


@router.post("/{session_id}/retry-eval")
def retry_evaluation(
    session_id: str,
    db: DBSession = Depends(get_db),
    current_user=Depends(require_role("student")),
):
    """Reset a failed evaluation; the next debrief poll re-grades inline."""
    applicant = _get_applicant(current_user, db)
    session = get_owned_live_session(session_id, applicant, db)
    assert session is not None
    row = db.get(LiveDebrief, session.id)
    if row is None or "error" not in (row.payload or {}):
        raise HTTPException(
            status_code=409,
            detail=f"no failed evaluation to retry (session is {session.status})",
        )
    db.delete(row)
    db.commit()
    return {"session_id": session.id, "status": session.status}


def _ai_guru_profile(db: DBSession, current_user):
    applicant = _get_applicant(current_user, db)
    if not applicant.candidate_profile:
        return {
            "status": "no_sessions",
            "message": "Complete at least one live interview session to unlock AI Guru.",
        }
    return applicant.candidate_profile


@router.get("/ai-guru")
def get_ai_guru(
    db: DBSession = Depends(get_db),
    current_user=Depends(require_role("student")),
):
    """Stored cumulative profile (generated at debrief finalize), same
    contract as the legacy route."""
    return _ai_guru_profile(db, current_user)


# Legacy-path alias: the frontend's AI Guru page (and existing bookmarks)
# call /api/interview/ai-guru. A second decorated wrapper on its own
# prefixed router keeps both the runtime mount and the docs-guard's static
# route extraction correct.
legacy_ai_guru_router = APIRouter(prefix="/api/interview", tags=["Live Interview (legacy paths)"])


@legacy_ai_guru_router.get("/ai-guru")
def get_ai_guru_legacy(
    db: DBSession = Depends(get_db),
    current_user=Depends(require_role("student")),
):
    """Legacy-path alias of GET /api/live-interview/ai-guru (same handler)."""
    return _ai_guru_profile(db, current_user)
