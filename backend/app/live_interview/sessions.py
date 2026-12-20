"""Live-interview lifecycle routes: problems, create/start, events, execute,
end/debrief (poll-driven grading), abandon, active-resume, history, AI Guru.

Ownership mirrors the old interview package (student role, applicant-scoped,
404 before 403 via get_owned_live_session). Credits follow the house pattern:
eligibility check -> persist -> charge_for_success, delete-on-charge-failure.
Grading runs inline inside GET /debrief polls — no post-response tasks.
"""

import inspect
import logging
import re
from collections.abc import Sequence
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import delete, select
from sqlalchemy.orm import Session as DBSession

from ..api_deps import _get_applicant, get_db
from ..auth import require_role
from ..config import CREDIT_CONFIG, LIVE_INTERVIEW_CONFIG
from ..core.credit_service import (
    CreditService,
    InsufficientCreditsError,
    commit_credits,
    credit_error_detail,
)
from ..core.time import utcnow
from ..db import (
    AiGuruCoachMessage,
    Job,
    LiveDebrief,
    LiveProblem,
    LiveSession,
    LiveSessionEvent,
    LiveTurn,
    User,
    active_job_criteria,
)
from ..routers.deps import rate_limit
from . import runner_client
from .ai_guru import (
    AI_GURU_COACH_MAX_HISTORY,
    ScoredSessionSummary,
    answer_ai_guru_question,
    build_practice_links,
    build_session_links,
    enrich_technical_skills,
    fetch_scored_session_summaries,
    generate_live_ai_guru_profile,
)
from .common import (
    elapsed_seconds,
    eval_locks,
    execute_locks,
    finalize_open_pause,
    get_owned_live_session,
    retry_eval_locks,
    session_operation_lock,
    start_lock,
)
from .debrief import DebriefGradeError, execution_enabled, grade_debrief
from .evaluation import overall_score as rubric_overall_score
from .limiter import (
    check_ai_guru_coach_limits,
    check_ai_guru_refresh_limits,
    check_live_events_limits,
    check_live_execute_limits,
    check_live_retry_eval_limits,
    check_live_start_limits,
)
from .problems import (
    CODING,
    PROBLEMS,
    ROLE_CATALOG,
    ROLE_SKILLS_KEY,
    best_problem_for_role,
    problem_in_band,
    rank_problems,
    recommended_mode,
    role_skills,
)
from .schemas import (
    AiAssistUsedEvent,
    AiGuruCoachRequest,
    CodeSnapshotEvent,
    CreateSession,
    EndRequest,
    EventBatch,
    ExecuteRequest,
    ProblemOut,
    RoleOut,
    SessionCreated,
    WhiteboardSnapshotEvent,
)
from .state import CodeState, CopilotEntry, Notepad, edit_notepad

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/live-interview", tags=["Live Interview"])

MAX_DEBRIEF_ATTEMPTS = 2

# Free-text roles end up in a prompt, so they are sanitised on write: no
# control characters, no newlines that could fake a new section, bounded length.
ROLE_TEXT_LIMIT = 80
ROLE_SKILL_LIMIT = 40
ROLE_SKILLS_MAX = 10
_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")


def _clean_role_text(value: object, limit: int = ROLE_TEXT_LIMIT) -> str:
    text = _CONTROL_RE.sub(" ", str(value or ""))
    return " ".join(text.split())[:limit]


def _clean_role_skills(raw: object) -> list[str]:
    if isinstance(raw, str):
        values = [part for part in raw.split(",")]
    elif isinstance(raw, (list, tuple)):
        values = list(raw)
    else:
        values = []
    cleaned: list[str] = []
    seen: set[str] = set()
    for value in values:
        skill = _clean_role_text(value, ROLE_SKILL_LIMIT)
        if not skill:
            continue
        key = skill.lower()
        if key in seen:
            continue
        seen.add(key)
        cleaned.append(skill)
        if len(cleaned) >= ROLE_SKILLS_MAX:
            break
    return cleaned


def _skill_names(raw: object) -> list[str]:
    if not isinstance(raw, list):
        return []
    return [str(s.get("name", "")) if isinstance(s, dict) else str(s) for s in raw]


def _resolve_job_role(job: Job) -> dict:
    """Snapshot a posting into the role context the session will carry."""
    return {
        "source": "job",
        "job_id": job.id,
        "title": _clean_role_text(job.title),
        "company": _clean_role_text(getattr(job.employer, "company_name", None)),
        "skills": _clean_role_skills(
            _skill_names(job.required_skills) + _skill_names(job.optional_skills)
        ),
    }


def _catalog_role(title: str) -> dict | None:
    """Exact catalog hit (case-insensitive); free text keeps its own title."""
    for name, spec in ROLE_CATALOG.items():
        if name.lower() == str(title or "").strip().lower():
            return {
                "source": "manual",
                "job_id": None,
                "title": name,
                "company": None,
                "skills": _clean_role_skills(spec[ROLE_SKILLS_KEY]),
                "role_families": list(spec["role_families"]),
            }
    return None


def _manual_role(role_title: object, role_skills: object = None) -> dict | None:
    title = _clean_role_text(role_title)
    if not title:
        return None
    role = _catalog_role(title)
    if role is not None:
        if role_skills:
            role["skills"] = _clean_role_skills(role_skills) or role_skills(role)
        return role
    return {
        "source": "manual",
        "job_id": None,
        "title": title,
        "company": None,
        "skills": _clean_role_skills(role_skills),
    }


def _resume_role(applicant) -> dict | None:
    """The resume's target role as a role context, or None.

    Only the displayed/ranked role: whether the *suggested problem* is in the
    caller's difficulty band is a separate rule (see _suggested_slug).
    """
    try:
        parsed = applicant.parsed_record
        if parsed is None:
            return None
        from ..resume.profile_view import summary_fields

        fields = summary_fields(parsed)
        title = _clean_role_text(fields.get("target_role"))
        if not title:
            return None
        skills = [
            str(s.get("name", "")) if isinstance(s, dict) else str(s)
            for s in (fields.get("skills") or [])
        ]
        return {
            "source": "resume",
            "job_id": None,
            "title": title,
            "company": None,
            "skills": _clean_role_skills(skills),
        }
    except Exception:
        logger.debug("live-interview resume role lookup failed", exc_info=True)
        return None


def _role_out(role: dict | None) -> RoleOut | None:
    if not role:
        return None
    return RoleOut(
        source=str(role.get("source") or "manual"),
        title=str(role.get("title") or ""),
        company=role.get("company") or None,
        job_id=role.get("job_id"),
        skills=role_skills(role),
    )


def _session_role(session: LiveSession) -> RoleOut | None:
    ctx = session.role_context or {}
    if not ctx and not session.role_title:
        return None
    return RoleOut(
        source=str(session.role_source or ctx.get("source") or "manual"),
        title=str(session.role_title or ctx.get("title") or ""),
        company=ctx.get("company") or None,
        job_id=session.job_id or ctx.get("job_id"),
        skills=role_skills(ctx),
    )


def _session_context(session: LiveSession) -> dict:
    """Mode + role block every session surface carries (workspace, results)."""
    role = _session_role(session)
    return {
        "mode": session.mode or "coding",
        "role": role.model_dump() if role else None,
    }


def _problem_out(problem: LiveProblem) -> ProblemOut:
    return ProblemOut(
        id=problem.id,
        title=problem.title,
        statement=problem.statement,
        difficulty=problem.difficulty,
        mode=problem.mode or "coding",
    )


def _created_response(session: LiveSession, problem: LiveProblem, language: str) -> SessionCreated:
    return SessionCreated(
        session_id=session.id,
        status=session.status,
        duration_sec=session.duration_sec,
        language=language,
        problem=_problem_out(problem),
        initial_code=problem.starter_code or {},
        mode=session.mode or problem.mode or "coding",
        role=_session_role(session),
        execution_enabled=execution_enabled(),
    )


def _suggested_slug(applicant) -> str | None:
    """Soft lobby hint from the parsed resume (Decision 5): a suggestion,
    never a gate — and never a mislevelled one. The matched problem must
    sit inside the caller's experience band (the same junior/mid/senior
    rule the learning path applies to its LeetCode pool); an out-of-band
    match suggests nothing rather than mislevelling the student. An explicit
    role (job or manual) deliberately skips this filter: a role defines what
    is needed. None when nothing matches."""
    try:
        parsed = applicant.parsed_record
        if parsed is None:
            return None
        from ..resume.profile_view import summary_fields

        fields = summary_fields(parsed)
        level = str(fields.get("experience_level") or "junior")
    except Exception:
        logger.debug("live-interview suggestion lookup failed", exc_info=True)
        return None
    role = _resume_role(applicant)
    if role is None:
        return None
    slug = best_problem_for_role(role)
    if slug is not None and not problem_in_band(level, slug):
        return None
    return slug


@router.get("/problems")
def list_problems(
    db: Annotated[DBSession, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
    job_id: int | None = None,
    role_title: str | None = None,
    role_skills: str | None = None,
):
    """Bank + role ranking for the role-first lobby.

    Role precedence: ``job_id`` (validated with ``active_job_criteria`` — a
    hidden or expired job answers 404, mirroring the public job-detail route)
    -> ``role_title`` (catalog hit or free text) -> the applicant's parsed
    resume ``target_role`` -> no role at all. ``ranked`` carries a reason per
    item built from the tags that actually matched; ``match_strength`` says
    ``general`` when nothing did, never a fabricated stack. ``suggested_slug``
    stays as the resume/job coding hint for older clients.
    """
    applicant = _get_applicant(current_user, db)
    job = None
    role = None
    if job_id is not None:
        job = db.scalars(
            select(Job).where(Job.id == job_id, *active_job_criteria(utcnow()))
        ).first()
        if job is None:
            raise HTTPException(status_code=404, detail="job not found")
        role = _resolve_job_role(job)
    elif role_title:
        role = _manual_role(role_title, role_skills)
    if role is None:
        role = _resume_role(applicant)

    if job is not None or (role is not None and role.get("source") == "manual"):
        role_slug = best_problem_for_role(role)
        suggested = role_slug
        suggested_for_job = bool(role_slug) and role.get("source") == "job"
    else:
        suggested = None
        suggested_for_job = False
    if suggested is None:
        # No skill tag matched the role (or there is no role): the resume hint
        # stays honest as a fallback, exactly as it did before the role work.
        suggested = _suggested_slug(applicant)

    ranked_all = rank_problems(role)
    by_id = {row["id"]: row for row in ranked_all}
    order = {row["id"]: index for index, row in enumerate(ranked_all)}
    rows = list(
        db.execute(
            select(
                LiveProblem.id,
                LiveProblem.title,
                LiveProblem.difficulty,
                LiveProblem.duration_sec,
                LiveProblem.mode,
            ).order_by(LiveProblem.id)
        ).all()
    )
    rows.sort(key=lambda problem: order.get(problem.id, len(order)))
    ranked = [
        {**by_id[problem.id], "mode": problem.mode or by_id[problem.id]["mode"]}
        for problem in rows
        if problem.id in by_id
    ]
    return {
        "problems": [
            {
                "id": p.id,
                "title": p.title,
                "difficulty": p.difficulty,
                "duration_sec": p.duration_sec,
                "mode": p.mode or "coding",
            }
            for p in rows
        ],
        "ranked": ranked,
        "role": _role_out(role).model_dump() if role else None,
        "roles": [
            {"name": name, "families": list(spec["role_families"])}
            for name, spec in ROLE_CATALOG.items()
        ],
        "recommended_mode": recommended_mode(role),
        "execution_enabled": execution_enabled(),
        "suggested_slug": suggested,
        "suggested_for_job": suggested_for_job,
    }


def _create_or_reuse(data: CreateSession, db: DBSession, applicant) -> SessionCreated:
    problem = db.get(LiveProblem, data.problem_slug)
    if problem is None:
        raise HTTPException(status_code=404, detail=f"problem '{data.problem_slug}' not found")
    mode = problem.mode or CODING
    if mode != CODING:
        # No editor, no runner: non-coding modes use the scratchpad notes pane.
        language = "notes"
    else:
        language = data.language
        if language not in (problem.starter_code or {}):
            raise HTTPException(
                status_code=400,
                detail=f"no starter code for language '{language}' on problem '{problem.id}'",
            )

    # Role snapshot: a job wins over the manual fields; both are sanitised
    # above. No resume fallback here — a session only carries a role the
    # student actually chose, so a role-less create behaves as before.
    role = None
    if data.job_id is not None:
        job = db.scalars(
            select(Job).where(Job.id == data.job_id, *active_job_criteria(utcnow()))
        ).first()
        if job is None:
            raise HTTPException(status_code=404, detail="job not found")
        role = _resolve_job_role(job)
    else:
        role = _manual_role(data.role_title, data.role_skills)
    role_context = None
    if role is not None:
        role_context = {
            key: role.get(key) for key in ("job_id", "title", "company", "skills", "source")
        }

    # Reuse CREATED or ACTIVE (Phase 3 guard): refreshing between create and
    # start must land on the same paid session, never a second 10-credit
    # charge. A still-unstarted CREATED session adopts the caller's latest
    # problem/language/mode/role in place (notepad reset) so nobody is
    # silently dropped into the wrong interview; an ACTIVE session is already
    # running and is returned untouched (the lobby offers Resume, or Abandon
    # and start new with the credit warning).
    existing = db.scalars(
        select(LiveSession)
        .where(
            LiveSession.applicant_id == applicant.id,
            LiveSession.status.in_(("created", "active", "paused")),
        )
        .order_by(LiveSession.created_at.desc())
        .limit(1)
    ).first()
    if existing is not None:
        existing_problem = db.get(LiveProblem, existing.problem_id)
        assert existing_problem is not None
        existing_language = Notepad(**(existing.notepad or {})).code_state.language
        if existing.status == "created":
            changed = (
                existing.problem_id != problem.id
                or existing_language != language
                or (existing.mode or "coding") != mode
                or (existing.role_context or None) != role_context
            )
            if changed:
                existing.problem_id = problem.id
                existing.duration_sec = problem.duration_sec
                existing.mode = mode
                existing.job_id = role_context.get("job_id") if role_context else None
                existing.role_source = role_context.get("source") if role_context else None
                existing.role_title = role_context.get("title") if role_context else None
                existing.role_context = role_context
                existing.notepad = Notepad(code_state=CodeState(language=language)).model_dump(
                    mode="json"
                )
                db.commit()
                db.refresh(existing)
            return _created_response(existing, problem, language)
        return _created_response(existing, existing_problem, existing_language)

    check_live_start_limits(applicant.id, db)

    cost = int(CREDIT_CONFIG["LIVE_INTERVIEW_COST"])
    credit_service = CreditService(db)
    eligible, msg, ctx = credit_service.check_eligibility(
        applicant_id=applicant.id,
        activity_type="full_interview",
        custom_cost=cost,
    )
    # Eligibility may have staged writes (account/stats creation, refill);
    # the service only flushes, so the route commits — before the 402 too.
    commit_credits(db, context=f"live-interview eligibility for applicant {applicant.id}")
    if not eligible:
        raise HTTPException(status_code=402, detail=credit_error_detail(msg, ctx))

    session = LiveSession(
        applicant_id=applicant.id,
        problem_id=problem.id,
        duration_sec=problem.duration_sec,
        mode=mode,
        job_id=role_context.get("job_id") if role_context else None,
        role_source=role_context.get("source") if role_context else None,
        role_title=role_context.get("title") if role_context else None,
        role_context=role_context,
        notepad=Notepad(code_state=CodeState(language=language)).model_dump(mode="json"),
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
            description=f"Started live interview ({problem.id}, {mode}, {language})",
        )
    except Exception as exc:
        logger.error(
            "Live-interview credit deduction failed; deleting session %s", session_id, exc_info=True
        )
        try:
            db.rollback()
            unpaid = db.get(LiveSession, session_id)
            if unpaid is not None:
                db.delete(unpaid)
                db.commit()
        except Exception:
            db.rollback()
            logger.exception(
                "Could not delete unpaid live session %s after a failed charge", session_id
            )
        detail = (
            exc.payload
            if isinstance(exc, InsufficientCreditsError) and exc.payload
            else {
                "message": "Could not charge credits for this session. Please try again.",
                "reason": "credit_charge_failed",
                "can_upgrade_to_resolve": False,
            }
        )
        raise HTTPException(status_code=402, detail=detail) from exc

    db.refresh(session)
    return _created_response(session, problem, language)


@router.post("/sessions", response_model=SessionCreated)
def create_session(
    data: CreateSession,
    db: Annotated[DBSession, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
):
    applicant = _get_applicant(current_user, db)
    with start_lock(applicant.id):
        return _create_or_reuse(data, db, applicant)


@router.post("/{session_id}/start")
def start_session(
    session_id: str,
    db: Annotated[DBSession, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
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


@router.post("/{session_id}/pause")
def pause_session(
    session_id: str,
    db: Annotated[DBSession, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
):
    """Pause an active session so the countdown clock freezes."""
    applicant = _get_applicant(current_user, db)
    get_owned_live_session(session_id, applicant, db)
    with edit_notepad(db, session_id) as (session, _notepad):
        if session.status == "active":
            session.status = "paused"
            session.paused_at = utcnow()
        elif session.status != "paused":
            raise HTTPException(
                status_code=409,
                detail=f"Live session is {session.status}, cannot pause.",
            )
        remaining_sec = max(0, session.duration_sec - elapsed_seconds(session))
        result = {
            "session_id": session.id,
            "status": session.status,
            "paused_at": session.paused_at.isoformat() if session.paused_at else None,
            "paused_total_sec": int(session.paused_total_sec or 0),
            "remaining_sec": remaining_sec,
        }
    return result


@router.post("/{session_id}/resume")
def resume_session(
    session_id: str,
    db: Annotated[DBSession, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
):
    """Resume a paused session and fold the paused interval into paused_total_sec."""
    applicant = _get_applicant(current_user, db)
    get_owned_live_session(session_id, applicant, db)
    with edit_notepad(db, session_id) as (session, _notepad):
        if session.status == "paused":
            finalize_open_pause(session)
            session.status = "active"
        elif session.status != "active":
            raise HTTPException(
                status_code=409,
                detail=f"Live session is {session.status}, cannot resume.",
            )
        remaining_sec = max(0, session.duration_sec - elapsed_seconds(session))
        result = {
            "session_id": session.id,
            "status": session.status,
            "paused_at": None,
            "paused_total_sec": int(session.paused_total_sec or 0),
            "remaining_sec": remaining_sec,
        }
    return result


def _session_transcript(db: DBSession, session: LiveSession) -> list[dict]:
    def turn_ts(ts) -> str:
        e = 0
        if session.started_at is not None and ts is not None:
            e = max(0, int((ts - session.started_at).total_seconds()))
        return f"{e // 60:02d}:{e % 60:02d}"

    return [
        {"role": t.role, "text": t.text, "ts": turn_ts(t.ts)}
        for t in db.scalars(
            select(LiveTurn).where(LiveTurn.session_id == session.id).order_by(LiveTurn.id)
        ).all()
    ]


def _session_copilot_log(notepad: Notepad) -> list[dict]:
    return [
        {
            "ts": entry.ts,
            "prompt": entry.prompt,
            "response": entry.response,
            "snippet_copied": entry.snippet_copied,
        }
        for entry in notepad.copilot_log
    ]


def _debrief_review_data(db: DBSession, session: LiveSession) -> dict:
    problem = db.get(LiveProblem, session.problem_id)
    notepad = Notepad(**(session.notepad or {}))
    catalog_entry = PROBLEMS.get(session.problem_id)
    return {
        "problem": (
            {
                "id": problem.id,
                "title": problem.title,
                "difficulty": problem.difficulty,
                "mode": problem.mode or "coding",
            }
            if problem
            else None
        ),
        "language": notepad.code_state.language,
        "final_code": notepad.code_state.current_code,
        "whiteboard": notepad.whiteboard_state.model_dump(mode="json"),
        "transcript": _session_transcript(db, session),
        "copilot_log": _session_copilot_log(notepad),
        "reference_solution": (
            catalog_entry.get("reference_solution")
            if catalog_entry and (session.mode or "coding") != "behavioral"
            else None
        ),
    }


def _session_hydration_payload(db: DBSession, session: LiveSession) -> dict:
    problem = db.get(LiveProblem, session.problem_id)
    notepad = Notepad(**(session.notepad or {}))
    elapsed = elapsed_seconds(session)
    transcript = _session_transcript(db, session)
    role_out = _session_role(session)
    return {
        "status": session.status,
        "session_id": session.id,
        "problem": _problem_out(problem).model_dump() if problem else None,
        "initial_code": (problem.starter_code or {}) if problem else {},
        "language": notepad.code_state.language,
        "code": notepad.code_state.current_code,
        "whiteboard": notepad.whiteboard_state.model_dump(mode="json"),
        "mode": session.mode or (problem.mode if problem else "coding") or "coding",
        "role": role_out.model_dump() if role_out else None,
        "phase": str(notepad.phase),
        "remaining_sec": max(0, session.duration_sec - elapsed),
        "duration_sec": session.duration_sec,
        "paused_at": session.paused_at.isoformat() if session.paused_at else None,
        "paused_total_sec": int(session.paused_total_sec or 0),
        "transcript": transcript,
        "copilot_log": _session_copilot_log(notepad),
        "execution_enabled": execution_enabled(),
    }


@router.get("/active")
def get_active_session(
    db: Annotated[DBSession, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
):
    """Caller's latest CREATED/ACTIVE session with full UI state — the
    reload-resume path (a refresh must not orphan a paid session). Scoped
    per applicant: never another user's session."""
    applicant = _get_applicant(current_user, db)
    session = db.scalars(
        select(LiveSession)
        .where(
            LiveSession.applicant_id == applicant.id,
            LiveSession.status.in_(("created", "active", "paused")),
        )
        .order_by(LiveSession.created_at.desc())
        .limit(1)
    ).first()
    if session is None:
        return {"status": "none"}
    return _session_hydration_payload(db, session)


@router.post("/{session_id}/abandon")
def abandon_session(
    session_id: str,
    db: Annotated[DBSession, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
):
    """Discard an in-progress session without burning an evaluation."""
    applicant = _get_applicant(current_user, db)
    session = get_owned_live_session(session_id, applicant, db)
    assert session is not None
    if session.status in ("created", "active", "paused"):
        now = utcnow()
        if session.status == "paused":
            finalize_open_pause(session, now)
        session.status = "abandoned"
        session.ended_at = now
        db.commit()
        db.refresh(session)
    return {"session_id": session.id, "status": session.status}


@router.get("/history")
def get_live_history(
    db: Annotated[DBSession, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
):
    """Caller's live sessions, newest first (lobby list)."""
    applicant = _get_applicant(current_user, db)
    rows = db.execute(
        select(
            LiveSession.id.label("session_id"),
            LiveSession.status,
            LiveSession.mode.label("session_mode"),
            LiveSession.role_title,
            LiveSession.role_context,
            LiveSession.overall_score,
            LiveSession.created_at,
            LiveSession.started_at,
            LiveSession.completed_at,
            LiveProblem.id.label("problem_id"),
            LiveProblem.title.label("problem_title"),
            LiveProblem.difficulty,
            LiveProblem.mode.label("problem_mode"),
        )
        .join(LiveProblem, LiveProblem.id == LiveSession.problem_id)
        .where(LiveSession.applicant_id == applicant.id)
        .order_by(LiveSession.created_at.desc())
        .limit(50)
    ).all()
    return [
        {
            "session_id": row.session_id,
            "status": row.status,
            "problem_id": row.problem_id,
            "problem_title": row.problem_title,
            "difficulty": row.difficulty,
            "mode": row.session_mode or row.problem_mode or "coding",
            "role_title": row.role_title,
            "role_context": row.role_context,
            "overall_score": row.overall_score,
            "created_at": row.created_at.isoformat() if row.created_at else None,
            "started_at": row.started_at.isoformat() if row.started_at else None,
            "completed_at": row.completed_at.isoformat() if row.completed_at else None,
        }
        for row in rows
    ]


def _record_ai_usage(notepad: Notepad, event: AiAssistUsedEvent) -> None:
    entry = CopilotEntry(
        ts=event.ts, prompt=event.prompt, snippet_copied=event.pasted, audited=False
    )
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

    max_entries = int(LIVE_INTERVIEW_CONFIG["MAX_COPILOT_LOG_ENTRIES"])
    if max_entries > 0 and len(notepad.copilot_log) > max_entries:
        del notepad.copilot_log[:-max_entries]


@router.post("/{session_id}/events")
def post_events(
    session_id: str,
    body: EventBatch,
    request: Request,
    db: Annotated[DBSession, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
):
    applicant = _get_applicant(current_user, db)
    session = get_owned_live_session(session_id, applicant, db)
    assert session is not None
    if session.status != "active":
        raise HTTPException(
            status_code=409, detail=f"Live session is {session.status}, not active."
        )
    rate_limit(
        request,
        max_requests=int(LIVE_INTERVIEW_CONFIG["EVENTS_RATE_LIMIT_MAX_REQUESTS"]),
        window=int(LIVE_INTERVIEW_CONFIG["EVENTS_RATE_LIMIT_WINDOW_SECONDS"]),
        key=f"user:{current_user.id}",
        bucket="live-interview/events",
    )
    with edit_notepad(db, session_id) as (session, notepad):
        if session.status != "active":
            raise HTTPException(
                status_code=409, detail=f"Live session is {session.status}, not active."
            )
        check_live_events_limits(db, session_id, len(body.events))
        for event in body.events:
            db.add(
                LiveSessionEvent(
                    session_id=session_id, type=event.type, payload=event.model_dump(mode="json")
                )
            )
            if isinstance(event, CodeSnapshotEvent):
                notepad.code_state.current_code = event.code
                notepad.code_state.last_diff_summary = event.diff_summary
                if event.language:
                    notepad.code_state.language = event.language
            elif isinstance(event, AiAssistUsedEvent):
                _record_ai_usage(notepad, event)
            elif isinstance(event, WhiteboardSnapshotEvent):
                notepad.whiteboard_state.scene_json = event.scene_json
                notepad.whiteboard_state.summary = event.summary
                notepad.whiteboard_state.element_count = event.element_count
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
    request: Request,
    db: Annotated[DBSession, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
):
    """Run code via the runner. Phase 1: no runner configured -> 503 before
    any work (the frontend hides Run off the same flag)."""

    def _load_execute_context() -> tuple[str, str, list[str]]:
        applicant = _get_applicant(current_user, db)
        session = get_owned_live_session(session_id, applicant, db)
        assert session is not None
        if session.mode and session.mode != "coding":
            raise HTTPException(
                status_code=400,
                detail=f"Code execution is not available in {session.mode} mode.",
            )
        if session.status != "active":
            raise HTTPException(
                status_code=409, detail=f"Live session is {session.status}, not active."
            )
        if not execution_enabled():
            raise HTTPException(status_code=503, detail="Code execution is not configured.")

        problem = db.get(LiveProblem, session.problem_id)
        assert problem is not None
        language = str(body.language or Notepad(**(session.notepad or {})).code_state.language)
        test_harness = problem.test_harness or {}
        harness = test_harness.get(language)
        if not harness:
            raise HTTPException(
                status_code=400, detail=f"no test harness for language '{language}'"
            )
        return language, str(harness), list(test_harness.get("case_ids", []))

    # Ownership/state checks run before the rate-limit allowance is spent. Release the
    # read connection before waiting on the per-session lock so queued requests do not
    # exhaust the DB pool.
    _load_execute_context()
    db.rollback()
    db.close()

    rate_limit(
        request,
        max_requests=int(LIVE_INTERVIEW_CONFIG["EXECUTE_RATE_LIMIT_MAX_REQUESTS"]),
        window=int(LIVE_INTERVIEW_CONFIG["EXECUTE_RATE_LIMIT_WINDOW_SECONDS"]),
        key=f"user:{current_user.id}",
        bucket="live-interview/execute",
    )

    # Serialize context re-check + limit check + runner + CODE_RUN persistence per session
    # so concurrent requests cannot both pass the count/pacing guard.
    with session_operation_lock(execute_locks, session_id):
        language, harness, expected_case_ids = _load_execute_context()
        check_live_execute_limits(db, session_id)

        # End the read transaction and return the DB connection to the pool before
        # blocking on the runner HTTP call. Detached ORM objects must not be used below.
        db.rollback()
        db.close()

        # Phase 2: execute code on the runner with no DB connection checked out.
        try:
            result = runner_client.run_code(
                language,
                body.code,
                harness,
                expected_case_ids=expected_case_ids,
            )
        except runner_client.RunnerError as exc:
            logger.warning("Code execution runner failed for session %s: %s", session_id, exc)
            raise HTTPException(
                status_code=502,
                detail="Code execution service is temporarily unavailable.",
            )

        # Phase 3: check out a short-lived connection to persist the run result.
        with edit_notepad(db, session_id) as (_session, fresh):
            fresh.record_run(
                result["passed"], result["failed"], result["exec_time_ms"], _run_error(result)
            )
            db.add(
                LiveSessionEvent(
                    session_id=session_id,
                    type="CODE_RUN",
                    payload={
                        k: result.get(k) for k in ("passed", "failed", "exec_time_ms", "cases")
                    },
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
    db: Annotated[DBSession, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
):
    """Lock the session into EVALUATING. Grading happens inline on the next
    GET /debrief poll — nothing is scheduled after this response."""
    applicant = _get_applicant(current_user, db)
    get_owned_live_session(session_id, applicant, db)
    with edit_notepad(db, session_id) as (session, notepad):
        if session.status in ("created", "active", "paused"):
            now = utcnow()
            if session.status == "paused":
                finalize_open_pause(session, now)
            session.status = "evaluating"
            session.ended_at = now
            if body.final_code:
                notepad.code_state.current_code = body.final_code
            if body.final_whiteboard is not None:
                notepad.whiteboard_state.scene_json = body.final_whiteboard.scene_json
                notepad.whiteboard_state.summary = body.final_whiteboard.summary
                notepad.whiteboard_state.element_count = body.final_whiteboard.element_count
        result = {"session_id": session.id, "status": session.status}
    return result


def _error_attempts(row: LiveDebrief | None) -> int:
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
    db: Annotated[DBSession, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
):
    """Poll endpoint. While EVALUATING with attempts left, this request
    itself grades inline (the poll *is* the worker — see debrief.py)."""
    applicant = _get_applicant(current_user, db)
    session = get_owned_live_session(session_id, applicant, db)
    assert session is not None

    if session.status == "abandoned":
        return {"session_id": session.id, "status": "ABANDONED", **_session_context(session)}

    row = db.get(LiveDebrief, session.id)
    if row is not None and "error" not in (row.payload or {}):
        return {
            "session_id": session.id,
            "status": "READY",
            **_session_context(session),
            **_debrief_review_data(db, session),
            **(row.payload or {}),
        }
    if session.status in ("created", "active", "paused"):
        return {
            "session_id": session.id,
            "status": "NOT_ENDED",
            "session_status": session.status,
            **_session_context(session),
        }
    if session.status != "evaluating":
        return {"session_id": session.id, "status": "PENDING", **_session_context(session)}

    attempts = _error_attempts(row)
    if row is not None and "error" in (row.payload or {}) and attempts >= MAX_DEBRIEF_ATTEMPTS:
        return {
            "session_id": session.id,
            "status": "ERROR",
            **_session_context(session),
            "message": (row.payload or {}).get("error"),
        }

    _eval_handle, lock = eval_locks.acquire_handle(session.id)
    if not lock.acquire(blocking=False):
        return {"session_id": session.id, "status": "PENDING", **_session_context(session)}
    try:
        try:
            payload_obj = grade_debrief(db, session)
        except DebriefGradeError as exc:
            _store_error(db, session.id, str(exc), attempts + 1)
            return {
                "session_id": session.id,
                "status": "ERROR",
                **_session_context(session),
                "message": str(exc)[:500],
            }
        except Exception:
            logger.exception("live debrief grading crashed for %s", session.id)
            _store_error(db, session.id, "evaluation crashed unexpectedly", attempts + 1)
            return {
                "session_id": session.id,
                "status": "ERROR",
                **_session_context(session),
                "message": "evaluation crashed unexpectedly",
            }

        payload = payload_obj.model_dump(mode="json")
        if row is not None:
            db.delete(row)
        db.add(LiveDebrief(session_id=session.id, payload=payload))
        db.flush()
        session.overall_score = rubric_overall_score(payload_obj, session.mode or "coding")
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
    return {
        "session_id": session.id,
        "status": "READY",
        **_session_context(session),
        **_debrief_review_data(db, session),
        **payload,
    }


@router.post("/{session_id}/retry-eval")
def retry_evaluation(
    session_id: str,
    request: Request,
    db: Annotated[DBSession, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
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
    db.rollback()
    db.close()
    rate_limit(
        request,
        max_requests=int(LIVE_INTERVIEW_CONFIG["RETRY_EVAL_RATE_LIMIT_MAX_REQUESTS"]),
        window=int(LIVE_INTERVIEW_CONFIG["RETRY_EVAL_RATE_LIMIT_WINDOW_SECONDS"]),
        key=f"user:{current_user.id}",
        bucket="live-interview/retry-eval",
    )
    with session_operation_lock(retry_eval_locks, session_id):
        applicant = _get_applicant(current_user, db)
        session = get_owned_live_session(session_id, applicant, db)
        assert session is not None
        row = db.get(LiveDebrief, session.id)
        if row is None or "error" not in (row.payload or {}):
            raise HTTPException(
                status_code=409,
                detail=f"no failed evaluation to retry (session is {session.status})",
            )
        check_live_retry_eval_limits(db, session.id)
        db.add(
            LiveSessionEvent(
                session_id=session.id,
                type="EVAL_RETRY",
                payload={"previous_error": str((row.payload or {}).get("error", ""))[:200]},
            )
        )
        db.delete(row)
        db.commit()
        return {"session_id": session.id, "status": session.status}


def _call_generate_live_ai_guru_profile(
    applicant_id: int,
    db: DBSession,
    *,
    latest_session_id: str,
    scored_sessions: list[ScoredSessionSummary],
) -> dict | None:
    """Invoke generate_live_ai_guru_profile, passing pre-fetched summaries when supported."""
    params = inspect.signature(generate_live_ai_guru_profile).parameters
    if "scored_sessions" in params or any(
        p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()
    ):
        return generate_live_ai_guru_profile(
            applicant_id,
            db,
            latest_session_id=latest_session_id,
            scored_sessions=scored_sessions,
        )
    return generate_live_ai_guru_profile(applicant_id, db, latest_session_id=latest_session_id)


def _enrich_ai_guru_profile(
    profile: dict, scored_sessions: Sequence[ScoredSessionSummary | LiveSession]
) -> dict:
    """Attach deterministic practice_links, session_links, and rubric-backed
    per-skill trajectory entries without mutating the stored profile JSON or
    reshaping minimal test fixtures."""
    out = dict(profile)
    if out.get("weaknesses"):
        out["practice_links"] = build_practice_links(out["weaknesses"])
    if scored_sessions:
        out["session_links"] = build_session_links(scored_sessions)
        # Enrich even when the stored profile omitted technical_skills or left it
        # empty: persisted debrief rubrics still provide grounded skills.
        enriched_skills = enrich_technical_skills(out.get("technical_skills"), scored_sessions)
        if enriched_skills or "technical_skills" in out:
            out["technical_skills"] = enriched_skills
    return out


def _ai_guru_profile(db: DBSession, current_user):
    applicant = _get_applicant(current_user, db)
    scored_sessions = fetch_scored_session_summaries(db, applicant.id)
    latest = scored_sessions[-1] if scored_sessions else None
    profile = applicant.candidate_profile or {}

    # A stored profile is only trustworthy if it was built from the newest
    # graded session. The debrief finalize path regenerates it inline, but that
    # call is best-effort (provider hiccup, process restart); without this
    # backstop the page would show that older snapshot indefinitely. A seeded
    # profile with no provenance marker regenerates once, then carries one.
    fresh = bool(profile) and (
        latest is None or profile.get("generated_from_session_id") == latest.id
    )
    if fresh:
        return _enrich_ai_guru_profile(profile, scored_sessions)
    if latest is None:
        return {
            "status": "no_sessions",
            "message": "Complete at least one live interview session to unlock AI Guru.",
        }

    regenerated = _call_generate_live_ai_guru_profile(
        applicant.id,
        db,
        latest_session_id=latest.id,
        scored_sessions=scored_sessions,
    )
    if regenerated:
        return _enrich_ai_guru_profile(regenerated, scored_sessions)
    # Generation is best-effort: never hide an existing profile behind an error.
    if profile:
        return _enrich_ai_guru_profile(profile, scored_sessions)
    return {
        "status": "generation_failed",
        "sessions_count": len(scored_sessions),
        "message": "We couldn't generate your AI Guru insights right now. Please try refreshing.",
    }


def _refresh_ai_guru_profile(db: DBSession, current_user):
    applicant = _get_applicant(current_user, db)
    scored_sessions = fetch_scored_session_summaries(db, applicant.id)
    latest = scored_sessions[-1] if scored_sessions else None
    if latest is None:
        return {
            "status": "no_sessions",
            "message": "Complete at least one live interview session to unlock AI Guru.",
        }
    check_ai_guru_refresh_limits(applicant.id)
    regenerated = _call_generate_live_ai_guru_profile(
        applicant.id,
        db,
        latest_session_id=latest.id,
        scored_sessions=scored_sessions,
    )
    if not regenerated:
        raise HTTPException(
            status_code=503,
            detail="AI Guru could not refresh your insights right now. Please try again in a moment.",
        )
    return _enrich_ai_guru_profile(regenerated, scored_sessions)


AI_GURU_COACH_MESSAGES_LIMIT = 50


def _serialize_coach_message(msg: AiGuruCoachMessage) -> dict:
    return {
        "id": msg.id,
        "role": msg.role,
        "text": msg.text,
        "created_at": msg.created_at.isoformat() if msg.created_at else None,
    }


def _fetch_coach_messages(
    db: DBSession, applicant_id: int, limit: int = AI_GURU_COACH_MESSAGES_LIMIT
) -> list[dict]:
    rows = db.scalars(
        select(AiGuruCoachMessage)
        .where(AiGuruCoachMessage.applicant_id == applicant_id)
        .order_by(AiGuruCoachMessage.id.desc())
        .limit(limit)
    ).all()
    return [_serialize_coach_message(row) for row in reversed(rows)]


def _ai_guru_coach(body: AiGuruCoachRequest, db: DBSession, current_user):
    applicant = _get_applicant(current_user, db)
    question = body.question.strip()
    if not question:
        raise HTTPException(status_code=400, detail="Please enter a question for AI Guru.")
    check_ai_guru_coach_limits(applicant.id)
    persisted_rows = db.scalars(
        select(AiGuruCoachMessage)
        .where(AiGuruCoachMessage.applicant_id == applicant.id)
        .order_by(AiGuruCoachMessage.id.desc())
        .limit(AI_GURU_COACH_MAX_HISTORY)
    ).all()
    if persisted_rows:
        history = [{"role": row.role, "text": row.text} for row in reversed(persisted_rows)]
    else:
        history = [{"role": t.role, "text": t.text} for t in body.history]
    answer = answer_ai_guru_question(applicant.id, db, question, history=history)
    if not answer:
        raise HTTPException(
            status_code=503,
            detail="AI Guru coaching is temporarily unavailable. Please try again in a moment.",
        )
    now = utcnow()
    db.add_all(
        [
            AiGuruCoachMessage(
                applicant_id=applicant.id,
                role="user",
                text=question,
                created_at=now,
            ),
            AiGuruCoachMessage(
                applicant_id=applicant.id,
                role="assistant",
                text=answer,
                created_at=now,
            ),
        ]
    )
    db.commit()
    return {
        "answer": answer,
        "messages": _fetch_coach_messages(db, applicant.id),
    }


def _get_ai_guru_coach_messages(db: DBSession, current_user):
    applicant = _get_applicant(current_user, db)
    return {"messages": _fetch_coach_messages(db, applicant.id)}


def _delete_ai_guru_coach_messages(db: DBSession, current_user):
    applicant = _get_applicant(current_user, db)
    result = db.execute(
        delete(AiGuruCoachMessage).where(AiGuruCoachMessage.applicant_id == applicant.id)
    )
    db.commit()
    return {"deleted": int(result.rowcount or 0), "messages": []}


@router.get("/ai-guru")
def get_ai_guru(
    db: Annotated[DBSession, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
):
    """Stored cumulative profile (generated at debrief finalize), same
    contract as the legacy route."""
    return _ai_guru_profile(db, current_user)


@router.post("/ai-guru/refresh")
def refresh_ai_guru(
    db: Annotated[DBSession, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
):
    """Force-regenerate the caller's AI Guru profile on demand."""
    return _refresh_ai_guru_profile(db, current_user)


@router.post("/ai-guru/coach")
def coach_ai_guru(
    body: AiGuruCoachRequest,
    db: Annotated[DBSession, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
):
    """Answer a coaching question grounded in the caller's profile and resume."""
    return _ai_guru_coach(body, db, current_user)


@router.get("/ai-guru/coach/messages")
def list_ai_guru_coach_messages(
    db: Annotated[DBSession, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
):
    """List up to 50 chronological persisted AI Guru coaching messages for the caller."""
    return _get_ai_guru_coach_messages(db, current_user)


@router.delete("/ai-guru/coach/messages")
def clear_ai_guru_coach_messages(
    db: Annotated[DBSession, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
):
    """Clear all persisted AI Guru coaching messages for the caller."""
    return _delete_ai_guru_coach_messages(db, current_user)


@router.get("/{session_id}")
def get_session(
    session_id: str,
    db: Annotated[DBSession, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
):
    """Full UI hydration state for a specific applicant-owned session by ID."""
    applicant = _get_applicant(current_user, db)
    session = get_owned_live_session(session_id, applicant, db)
    assert session is not None
    return _session_hydration_payload(db, session)


# Legacy-path alias: the frontend's AI Guru page (and existing bookmarks)
# call /api/interview/ai-guru. A second decorated wrapper on its own
# prefixed router keeps both the runtime mount and the docs-guard's static
# route extraction correct.
legacy_ai_guru_router = APIRouter(prefix="/api/interview", tags=["Live Interview (legacy paths)"])


@legacy_ai_guru_router.get("/ai-guru")
def get_ai_guru_legacy(
    db: Annotated[DBSession, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
):
    """Legacy-path alias of GET /api/live-interview/ai-guru (same handler)."""
    return _ai_guru_profile(db, current_user)


@legacy_ai_guru_router.post("/ai-guru/refresh")
def refresh_ai_guru_legacy(
    db: Annotated[DBSession, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
):
    """Legacy-path alias of POST /api/live-interview/ai-guru/refresh (same handler)."""
    return _refresh_ai_guru_profile(db, current_user)


@legacy_ai_guru_router.post("/ai-guru/coach")
def coach_ai_guru_legacy(
    body: AiGuruCoachRequest,
    db: Annotated[DBSession, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
):
    """Legacy-path alias of POST /api/live-interview/ai-guru/coach (same handler)."""
    return _ai_guru_coach(body, db, current_user)


@legacy_ai_guru_router.get("/ai-guru/coach/messages")
def list_ai_guru_coach_messages_legacy(
    db: Annotated[DBSession, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
):
    """Legacy-path alias of GET /api/live-interview/ai-guru/coach/messages (same handler)."""
    return _get_ai_guru_coach_messages(db, current_user)


@legacy_ai_guru_router.delete("/ai-guru/coach/messages")
def clear_ai_guru_coach_messages_legacy(
    db: Annotated[DBSession, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
):
    """Legacy-path alias of DELETE /api/live-interview/ai-guru/coach/messages (same handler)."""
    return _delete_ai_guru_coach_messages(db, current_user)
