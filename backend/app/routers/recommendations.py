# pyright: reportGeneralTypeIssues=false, reportOptionalMemberAccess=false, reportAttributeAccessIssue=false
"""API routes split out of the former monolithic app module (paths/methods unchanged)."""

import asyncio
import datetime
import logging
import weakref
from types import SimpleNamespace

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import JSONResponse
from sqlalchemy import delete, desc, func, null, or_, select
from sqlalchemy import inspect as sa_inspect
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ..api_deps import get_db
from ..auth import get_current_user
from ..config import API_MESSAGES, CREDIT_CONFIG
from ..core.time import utcnow
from ..db import (
    Applicant,
    Employer,
    Job,
    JobApplication,
    JobRecommendation,
    LLMParsedRecord,
    SessionLocal,
    User,
    UserFeedback,
)
from ..db.helpers import active_job_criteria
from ..recommendation.presentation import (
    MAX_PERSISTED_RECOMMENDATIONS,
    MORE_MATCHES_DEFAULT_LIMIT,
    MORE_MATCHES_MAX_LIMIT,
    PRESENT_PURPOSES,
    present_match_details,
    present_top_n,
)
from ..resume import profile_view
from ..schemas import (
    RecommendationDismissRequest,
    RecommendationSaveRequest,
    RecommendationTriageResponse,
)
from .deps import authorize_applicant_access, resolve_applicant

logger = logging.getLogger(__name__)

# ── Per-applicant generation lock ───────────────────────────────────────────
# The cooldown is advisory, not a lock: two concurrent requests both read the same
# last_computed, both pass the check, both charge a bypass, and both run the
# delete-then-insert — which can persist the same job twice now that the rows carry no
# unique key. Serializing per applicant makes the cooldown check, the optional charge and
# the rewrite one critical section.
#
# This is an in-process lock, which matches the single-instance demo. A deployment that ran
# more than one instance would need the database-level guard instead (the unique index on
# (applicant_id, job_id) is the backstop); see docs/architecture/serverless-decisions.md.
# Weak values keep the map from pinning one lock per applicant forever: a lock stays alive
# while its holder/waiters reference it and is collected afterwards.
_GENERATION_LOCKS: "weakref.WeakValueDictionary[int, asyncio.Lock]" = weakref.WeakValueDictionary()


def _generation_lock(applicant_id: int) -> "asyncio.Lock":
    """Return the process-wide lock for one applicant's recommendation generation."""
    lock = _GENERATION_LOCKS.get(applicant_id)
    if lock is None:
        lock = asyncio.Lock()
        _GENERATION_LOCKS[applicant_id] = lock
    return lock


# The pipeline runs on its own session, never on the request's. A request session is a
# single-thread object; handing it to `asyncio.to_thread` means it is live on two threads
# at once (the worker, and the event loop if the request is cancelled and dependency
# teardown closes it). Tests substitute their private sessionmaker here.
_PIPELINE_SESSION_FACTORY = SessionLocal


def _open_worker_session(request_db: Session) -> Session:
    """Open a dedicated SQLAlchemy session for one worker-thread DB unit.

    Uses ``_PIPELINE_SESSION_FACTORY`` whenever it has been explicitly substituted
    or already targets the same engine as ``request_db``. When a test overrides only
    ``get_db`` with a private engine, bind a fresh session to ``request_db``'s
    engine so worker threads still see the test database without sharing ``request_db``.
    """
    if _PIPELINE_SESSION_FACTORY is not SessionLocal:
        return _PIPELINE_SESSION_FACTORY()
    get_bind = getattr(request_db, "get_bind", None)
    request_bind = get_bind() if callable(get_bind) else None
    factory_bind = (getattr(_PIPELINE_SESSION_FACTORY, "kw", None) or {}).get("bind")
    if request_bind is not None and request_bind is not factory_bind:
        return Session(bind=request_bind, autoflush=False)
    return _PIPELINE_SESSION_FACTORY()


def _extract_actor_hint(current_user) -> tuple[int | None, str | None, bool]:
    """Read ``(user_id, role, needs_lookup)`` without triggering lazy SQL on the event loop."""
    if current_user is None:
        return None, None, False
    state = sa_inspect(current_user, raiseerr=False)
    if state is not None:
        loaded = state.dict
        identity = state.identity
        user_id = loaded.get("id") if "id" in loaded else (identity[0] if identity else None)
        if "role" in loaded and user_id is not None:
            return user_id, loaded["role"], False
        return user_id, loaded.get("role"), True
    return getattr(current_user, "id", None), getattr(current_user, "role", None), False


router = APIRouter()


def cooldown_state(
    applicant_id: int,
    db: Session,
) -> tuple[datetime.datetime | None, bool, datetime.datetime | None]:
    """Return ``(last_computed, in_cooldown, expires_at)`` for one applicant.

    The GET and POST routes each computed the same max(computed_at), window and
    expiry by hand. One owner keeps the two answers — and the refresh bypass they
    gate — in step; both callers may still read the cost from ``CREDIT_CONFIG``.
    """
    last_computed = db.scalar(
        select(func.max(JobRecommendation.computed_at)).where(
            JobRecommendation.applicant_id == applicant_id
        )
    )
    if not last_computed:
        return None, False, None

    cooldown_hours = CREDIT_CONFIG.get("RECOMMENDATION_REFRESH_COOLDOWN_HOURS", 24)
    elapsed_seconds = (utcnow() - last_computed).total_seconds()
    if elapsed_seconds < cooldown_hours * 3600:
        expires_at = last_computed + datetime.timedelta(hours=cooldown_hours)
        return last_computed, True, expires_at
    return last_computed, False, None


def _serialize_recommendation(
    rec, job, employer, app_status_map: dict, match_details: dict | None = None
) -> dict:
    """Shape one persisted (JobRecommendation, Job, Employer) row for the API."""
    details = match_details or {}
    return {
        "id": rec.id,
        "job": {
            "id": job.id,
            "title": job.title,
            "description": job.description,
            "company": employer.company_name,
            "location_city": job.location_city,
            "location_state": job.location_state,
            "work_type": job.work_type,
            "required_skills": job.required_skills,
            "min_experience_years": job.min_experience_years,
            "min_cgpa": job.min_cgpa if hasattr(job, "min_cgpa") else None,
            "min_salary": job.min_salary if hasattr(job, "min_salary") else None,
            "max_salary": job.max_salary if hasattr(job, "max_salary") else None,
            "created_at": job.created_at.isoformat() if job.created_at else None,
            "expires_at": job.expires_at.isoformat() if job.expires_at else None,
        },
        "match_score": float(rec.score) if rec.score else 0,
        "score": float(rec.score) if rec.score else 0,
        "match_factors": details.get("match_factors", []),
        "experience_met": details.get("experience_met"),
        "academic_met": details.get("academic_met"),
        "matched_skills": details.get("matched_skills", []),
        "partial_skills": details.get("partial_skills", []),
        "explanation": rec.explanation,
        "explain": rec.explain,
        "status": rec.status,
        "is_saved": bool(rec.is_saved),
        "application_status": app_status_map.get(job.id),
        "is_fallback": rec.is_fallback if rec.is_fallback is not None else False,
        "fallback_source": rec.fallback_source,
    }


def _not_dismissed_criterion():
    """Exclude dismissed recommendations while tolerating legacy NULL status rows."""
    return or_(JobRecommendation.status.is_(None), JobRecommendation.status != "dismissed")


def _active_saved_count(db: Session, applicant_id: int, now: datetime.datetime) -> int:
    """Count saved, non-dismissed, publicly active jobs for an applicant."""
    return (
        db.scalar(
            select(func.count(JobRecommendation.id))
            .join(Job, JobRecommendation.job_id == Job.id)
            .where(
                JobRecommendation.applicant_id == applicant_id,
                JobRecommendation.is_saved.is_(True),
                _not_dismissed_criterion(),
                *active_job_criteria(now),
            )
        )
        or 0
    )


def _sync_feedback(
    db: Session, applicant_id: int, job_id: int, action_type: str, active: bool
) -> None:
    """Ensure at most one UserFeedback row exists when active, or none when inactive."""
    criteria = (
        UserFeedback.applicant_id == applicant_id,
        UserFeedback.job_id == job_id,
        UserFeedback.action_type == action_type,
    )
    if active:
        if db.scalars(select(UserFeedback).where(*criteria)).first() is None:
            db.add(
                UserFeedback(
                    applicant_id=applicant_id,
                    job_id=job_id,
                    action_type=action_type,
                )
            )
    else:
        db.execute(
            delete(UserFeedback).where(*criteria).execution_options(synchronize_session=False)
        )


def _resolve_triage_target(
    db: Session,
    current_user,
    applicant_id: str,
    job_id: int,
    now: datetime.datetime,
) -> tuple[Applicant, Job]:
    """Authorize applicant ownership (student/admin only) and verify the job is active."""
    applicant = resolve_applicant(db, applicant_id)
    if not applicant:
        raise HTTPException(status_code=404, detail="Applicant not found")
    authorize_applicant_access(db, current_user, applicant, employer_scoped=False)

    job = db.scalars(select(Job).where(Job.id == job_id, *active_job_criteria(now))).first()
    if not job:
        raise HTTPException(status_code=404, detail=API_MESSAGES["JOB_NOT_FOUND"])
    return applicant, job


@router.get("/api/recommendations/{applicant_id}")
def get_applicant_recommendations(
    applicant_id: str,
    purpose: str = "jobs",
    more_offset: int = 0,
    more_limit: int = MORE_MATCHES_DEFAULT_LIMIT,
    include_recommended: bool = True,
    saved_only: bool = False,
    db: Session = Depends(get_db),
    current_user=Depends(get_current_user),
):
    """Get job recommendations for an applicant.

    Accepts either DB numeric id or external applicant_id string and resolves to DB id.
    `purpose` selects the `recommended` top-slice size (`browse` = 20 for
    JobsPage, otherwise the default top 10); `more_offset`/`more_limit` page
    the `more_matches` remainder; `include_recommended=false` omits the top
    slice when paging further matches. The ranked list is served once, split
    between those two keys, and never repeated in full.
    """
    if purpose not in PRESENT_PURPOSES:
        raise HTTPException(status_code=400, detail=f"Unknown recommendation purpose: {purpose!r}")
    # Resolve applicant identifier (digits or `app_<hex>`) through the shared helper.
    applicant = resolve_applicant(db, applicant_id)
    if not applicant:
        raise HTTPException(status_code=404, detail="Applicant not found")

    # Ownership/scope validation (BOLA/IDOR):
    # - student: only their own profile;
    # - employer: only applicants who applied to one of their jobs;
    # - admin: any applicant.
    authorize_applicant_access(db, current_user, applicant)

    resolved_id = applicant.id
    now = utcnow()
    # H6b: a persisted row is not a public job. Rejected/expired listings must
    # never resurface through this read, including in `more_matches`.
    not_dismissed = _not_dismissed_criterion()
    saved_count = _active_saved_count(db, resolved_id, now)
    active_filters = (
        JobRecommendation.applicant_id == resolved_id,
        not_dismissed,
        *active_job_criteria(now),
    )
    if saved_only:
        active_filters = (*active_filters, JobRecommendation.is_saved.is_(True))

    # Bounded total of active recommendations, capped at MAX_PERSISTED_RECOMMENDATIONS
    # so a row set written by an older build cannot inflate the payload.
    raw_total = (
        db.scalar(
            select(func.count(JobRecommendation.id))
            .join(Job, JobRecommendation.job_id == Job.id)
            .join(Employer, Job.employer_id == Employer.id)
            .where(*active_filters)
        )
        or 0
    )
    bounded_total = min(raw_total, MAX_PERSISTED_RECOMMENDATIONS)

    top_n = present_top_n(purpose)
    more_total = max(0, bounded_total - top_n)

    try:
        offset = max(0, int(more_offset or 0))
    except (TypeError, ValueError):
        offset = 0
    try:
        limit = int(more_limit if more_limit is not None else MORE_MATCHES_DEFAULT_LIMIT)
    except (TypeError, ValueError):
        limit = MORE_MATCHES_DEFAULT_LIMIT
    limit = max(0, min(limit, MORE_MATCHES_MAX_LIMIT))

    rec_limit = min(top_n, bounded_total) if include_recommended else 0
    effective_more_limit = min(limit, max(0, more_total - offset))

    base_row_stmt = (
        select(JobRecommendation, Job, Employer)
        .join(Job, JobRecommendation.job_id == Job.id)
        .join(Employer, Job.employer_id == Employer.id)
        .where(*active_filters)
        .order_by(
            desc(JobRecommendation.score),
            JobRecommendation.id.asc(),
        )
    )

    rec_rows = []
    more_rows = []
    if rec_limit > 0 and effective_more_limit > 0 and offset == 0:
        combined_limit = min(top_n + effective_more_limit, MAX_PERSISTED_RECOMMENDATIONS)
        combined_rows = db.execute(base_row_stmt.limit(combined_limit)).all()
        rec_rows = combined_rows[:top_n]
        more_rows = combined_rows[top_n:]
    else:
        if rec_limit > 0:
            rec_rows = db.execute(base_row_stmt.limit(rec_limit)).all()
        if effective_more_limit > 0:
            more_rows = db.execute(
                base_row_stmt.offset(top_n + offset).limit(effective_more_limit)
            ).all()

    # Cooldown Check
    last_computed, in_cooldown, cooldown_expires_at = cooldown_state(resolved_id, db)

    cooldown_hours = CREDIT_CONFIG.get("RECOMMENDATION_REFRESH_COOLDOWN_HOURS", 24)
    cost = CREDIT_CONFIG.get("RECOMMENDATION_REFRESH_COST", 5)

    # Fetch job application statuses only for the fetched jobs. An employer's read
    # scope covers only applicants who applied to *their* jobs: exposing a competitor's
    # application status through `application_status` leaks that employer's
    # pipeline. Students/admins keep the full map (they may see every application).
    fetched_job_ids = {job.id for _, job, _ in (*rec_rows, *more_rows)}
    app_status_map = {}
    if fetched_job_ids:
        target_job_ids = fetched_job_ids
        if getattr(current_user, "role", None) == "employer":
            employer_id = db.scalar(select(Employer.id).where(Employer.user_id == current_user.id))
            if employer_id is not None:
                target_job_ids = set(
                    db.scalars(
                        select(Job.id).where(
                            Job.employer_id == employer_id,
                            Job.id.in_(fetched_job_ids),
                        )
                    ).all()
                )
        if target_job_ids:
            app_rows = db.execute(
                select(JobApplication.job_id, JobApplication.status).where(
                    JobApplication.applicant_id == resolved_id,
                    JobApplication.job_id.in_(target_job_ids),
                )
            ).all()
            app_status_map = {job_id: status for job_id, status in app_rows}

    parsed_record = db.scalars(
        select(LLMParsedRecord).where(LLMParsedRecord.applicant_id == resolved_id)
    ).first()
    candidate_skills = (
        profile_view.skill_names(profile_view.skill_entries(parsed_record))
        if parsed_record is not None
        else None
    )

    recommended = [
        _serialize_recommendation(
            rec,
            job,
            employer,
            app_status_map,
            present_match_details(rec.score_breakdown, job=job, candidate_skills=candidate_skills),
        )
        for rec, job, employer in rec_rows
    ]
    more_matches = [
        _serialize_recommendation(
            rec,
            job,
            employer,
            app_status_map,
            present_match_details(rec.score_breakdown, job=job, candidate_skills=candidate_skills),
        )
        for rec, job, employer in more_rows
    ]

    return {
        "recommended": recommended,
        "more_matches": more_matches,
        "total": bounded_total,
        "recommended_count": len(recommended),
        "more_total": more_total,
        "more_offset": offset,
        "more_limit": limit,
        "saved_count": saved_count,
        "purpose": purpose,
        "last_computed_at": last_computed.isoformat() if last_computed else None,
        "cooldown_active": in_cooldown,
        "cooldown_expires_at": cooldown_expires_at.isoformat() if cooldown_expires_at else None,
        "cooldown_hours": cooldown_hours,
        "bypass_cost": cost,
    }


@router.patch(
    "/api/recommendations/{applicant_id}/jobs/{job_id}/save",
    response_model=RecommendationTriageResponse,
)
def toggle_saved_recommendation(
    applicant_id: str,
    job_id: int,
    payload: RecommendationSaveRequest,
    db: Session = Depends(get_db),
    current_user=Depends(get_current_user),
):
    """Save or unsave an active job for an applicant and sync PersonalizationScorer feedback."""
    now = utcnow()
    applicant, job = _resolve_triage_target(db, current_user, applicant_id, job_id, now)
    resolved_id = applicant.id

    def _apply() -> JobRecommendation | None:
        rec = db.scalars(
            select(JobRecommendation).where(
                JobRecommendation.applicant_id == resolved_id,
                JobRecommendation.job_id == job.id,
            )
        ).first()
        if payload.is_saved:
            if rec is None:
                rec = JobRecommendation(
                    applicant_id=resolved_id,
                    job_id=job.id,
                    score=0.0,
                    status="recommended",
                    computed_at=null(),
                    engine_version="v2",
                    is_saved=True,
                    is_fallback=False,
                )
                db.add(rec)
            else:
                rec.is_saved = True
                if rec.status == "dismissed":
                    rec.status = "recommended"
            _sync_feedback(db, resolved_id, job.id, "save", active=True)
            _sync_feedback(db, resolved_id, job.id, "dismiss", active=False)
        else:
            if rec is not None:
                rec.is_saved = False
            _sync_feedback(db, resolved_id, job.id, "save", active=False)
        return rec

    rec = _apply()
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        rec = _apply()
        db.commit()

    saved_count = _active_saved_count(db, resolved_id, now)
    return RecommendationTriageResponse(
        job_id=job.id,
        is_saved=bool(rec.is_saved) if rec else False,
        status=rec.status if rec else None,
        is_dismissed=(rec.status == "dismissed") if rec else False,
        saved_count=saved_count,
    )


@router.patch(
    "/api/recommendations/{applicant_id}/jobs/{job_id}/dismiss",
    response_model=RecommendationTriageResponse,
)
def toggle_dismissed_recommendation(
    applicant_id: str,
    job_id: int,
    payload: RecommendationDismissRequest,
    db: Session = Depends(get_db),
    current_user=Depends(get_current_user),
):
    """Dismiss or restore an active job recommendation and sync PersonalizationScorer feedback."""
    now = utcnow()
    applicant, job = _resolve_triage_target(db, current_user, applicant_id, job_id, now)
    resolved_id = applicant.id

    def _apply() -> JobRecommendation | None:
        rec = db.scalars(
            select(JobRecommendation).where(
                JobRecommendation.applicant_id == resolved_id,
                JobRecommendation.job_id == job.id,
            )
        ).first()
        if payload.dismissed:
            if rec is None:
                rec = JobRecommendation(
                    applicant_id=resolved_id,
                    job_id=job.id,
                    score=0.0,
                    status="dismissed",
                    computed_at=null(),
                    engine_version="v2",
                    is_saved=False,
                    is_fallback=False,
                )
                db.add(rec)
            else:
                rec.status = "dismissed"
                rec.is_saved = False
            _sync_feedback(db, resolved_id, job.id, "dismiss", active=True)
            _sync_feedback(db, resolved_id, job.id, "save", active=False)
        else:
            if rec is not None and rec.status == "dismissed":
                rec.status = "recommended"
            _sync_feedback(db, resolved_id, job.id, "dismiss", active=False)
        return rec

    rec = _apply()
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        rec = _apply()
        db.commit()

    saved_count = _active_saved_count(db, resolved_id, now)
    return RecommendationTriageResponse(
        job_id=job.id,
        is_saved=bool(rec.is_saved) if rec else False,
        status=rec.status if rec else None,
        is_dismissed=(rec.status == "dismissed") if rec else False,
        saved_count=saved_count,
    )


@router.post("/api/applicant/{applicant_id}/generate-recommendations")
async def generate_recommendations_for_applicant(
    applicant_id: int,
    bypass_cooldown: bool = False,
    db: Session = Depends(get_db),
    current_user=Depends(get_current_user),
):
    """Generate or refresh job recommendations for an applicant with a 24-hour hybrid cooldown.

    If recommendations were computed recently, the user must set bypass_cooldown=True
    and spend 5 credits to force recalculation. Otherwise, refreshes are free.

    Authorization: the owning student (or an admin) only. An employer's read scope
    (applicants who applied to their jobs) does **not** extend to this route — it spends
    the applicant's credits and rewrites their rows.
    """
    from ..core.credit_service import CreditService, InsufficientCreditsError, commit_credits

    # Snapshot plain scalar attributes on the event loop without triggering any
    # lazy SQL load on the request session if `current_user` is expired.
    actor_user_id, actor_role, actor_needs_lookup = _extract_actor_hint(current_user)
    cost = CREDIT_CONFIG.get("RECOMMENDATION_REFRESH_COST", 5)

    # Release any read transaction opened by request dependencies (e.g. `get_current_user`)
    # before worker sessions write, running off the event loop so it never blocks.
    if callable(getattr(db, "in_transaction", None)) and db.in_transaction():
        await asyncio.to_thread(db.rollback)

    def _preflight_and_snapshot() -> datetime.datetime | None:
        worker_db = _open_worker_session(db)
        try:
            actor = (
                worker_db.get(User, actor_user_id)
                if actor_needs_lookup and actor_user_id is not None
                else SimpleNamespace(id=actor_user_id, role=actor_role)
            )
            # Validate applicant and parsed data
            applicant = worker_db.scalars(
                select(Applicant).where(Applicant.id == applicant_id)
            ).first()
            if not applicant:
                raise HTTPException(status_code=404, detail=API_MESSAGES["APPLICANT_NOT_FOUND"])

            # Owner-only: `authorize_applicant_access` decides admins and the student's own
            # `applicant.user_id == current_user.id`; `employer_scoped=False` keeps an employer
            # who received this applicant's application from spending their credits. The check
            # runs before any charge or write.
            authorize_applicant_access(worker_db, actor, applicant, employer_scoped=False)

            llm_record = worker_db.scalars(
                select(LLMParsedRecord).where(LLMParsedRecord.applicant_id == applicant_id)
            ).first()
            if not llm_record:
                raise HTTPException(status_code=400, detail=API_MESSAGES["NO_PARSED_DATA"])

            # Capture the cooldown BEFORE taking the lock. Two bypass requests arriving
            # together both read the same stale timestamp here; the one that waits for the
            # lock must notice that the winner advanced it and return the winner's rows
            # instead of charging and regenerating a second time (H4 double-spend).
            initial_last_computed, _init_in_cooldown, _init_expires = cooldown_state(
                applicant_id, worker_db
            )
            return initial_last_computed
        finally:
            worker_db.close()

    initial_last_computed = await asyncio.to_thread(_preflight_and_snapshot)

    # Serialize the whole read-check-charge-rewrite sequence for this applicant.
    lock = _generation_lock(applicant_id)
    async with lock:

        def _prepare_generation() -> tuple[dict | JSONResponse | None, int | None, int]:
            worker_db = _open_worker_session(db)
            try:
                # Cooldown Check — re-read under the lock so it reflects any generation
                # that completed while this request was queued.
                last_computed, in_cooldown, cooldown_expires_at = cooldown_state(
                    applicant_id, worker_db
                )

                if last_computed is not None and (
                    initial_last_computed is None or last_computed > initial_last_computed
                ):
                    # The waiting request's stale view is obsolete. Hand back the result
                    # already produced by the lock holder: no charge, no second rewrite.
                    summary_service = CreditService(worker_db)
                    summary = summary_service.get_account_summary(applicant_id)
                    commit_credits(
                        worker_db,
                        context=f"concurrent recommendation summary for applicant {applicant_id}",
                    )
                    count = (
                        worker_db.scalar(
                            select(func.count(JobRecommendation.id)).where(
                                JobRecommendation.applicant_id == applicant_id
                            )
                        )
                        or 0
                    )
                    logger.info(
                        "✓ Concurrent refresh for applicant %s reused the generation that "
                        "completed while waiting for the lock",
                        applicant_id,
                    )
                    return (
                        {
                            "status": "success",
                            "message": "Recommendations already refreshed by a concurrent request",
                            "job_recommendations_count": count,
                            "credits_spent": 0,
                            "credits_left": summary.get("current_credits", 0),
                            "cooldown_active": in_cooldown,
                            "cooldown_expires_at": (
                                cooldown_expires_at.isoformat() if cooldown_expires_at else None
                            ),
                        },
                        None,
                        0,
                    )

                if in_cooldown and not bypass_cooldown:
                    return (
                        JSONResponse(
                            status_code=400,
                            content={
                                "status": "cooldown",
                                "last_computed_at": last_computed.isoformat(),
                                "cooldown_expires_at": cooldown_expires_at.isoformat(),
                                "bypass_cost": cost,
                                "detail": (
                                    "Recommendations were refreshed recently. "
                                    f"You can wait or spend {cost} credits to bypass."
                                ),
                            },
                        ),
                        None,
                        0,
                    )

                if not in_cooldown:
                    return None, None, 0

                # Charge before the work: the recommendation rows are persisted inside this
                # request, so charging after generation would hand out paid data unpaid.
                # `reserve_attempt` / `settle_attempt` / `release_attempt` own the spend and
                # the compensating refund.
                credit_service = CreditService(worker_db)
                eligible, msg, _context = credit_service.check_eligibility(
                    applicant_id, "recommendation_refresh", custom_cost=cost
                )
                # Eligibility may have staged writes (account/stats creation, a due
                # refill, counter resets); the service only flushes, so the route commits
                # — before the 402 return too, preserving the old service-side commit.
                commit_credits(
                    worker_db, context=f"recommendation eligibility for applicant {applicant_id}"
                )
                if not eligible:
                    raise HTTPException(status_code=402, detail=msg)

                try:
                    _transaction, spend_id = credit_service.reserve_attempt(
                        applicant_id,
                        "recommendation_refresh",
                        cost,
                        description=f"Bypassed recommendations cooldown (charged {cost} credits)",
                        reference_id=applicant_id,
                        reference_type="recommendation_refresh",
                    )
                except InsufficientCreditsError:
                    # Race: the balance dropped between the eligibility check and the
                    # atomic spend — answer with the proper 402, not a 500.
                    raise HTTPException(
                        status_code=402,
                        detail=f"Insufficient credits. Need {cost} credits to bypass the cooldown.",
                    )
                return None, spend_id, cost
            finally:
                worker_db.close()

        def _run_pipeline() -> dict:
            """Open the worker's own session and run the blocking pipeline on it.

            Imported from the real facade module at call time so
            ``app.recommendation.service.RecommendationService`` stays patchable.
            The session is closed here; the request session is never touched by the
            worker thread.
            """
            from ..recommendation.service import RecommendationService

            worker_db = _open_worker_session(db)
            try:
                service = RecommendationService(worker_db)
                return service.get_recommendations(applicant_id)
            finally:
                worker_db.close()

        def _release_charge(spend_id: int, exc: BaseException) -> None:
            worker_db = _open_worker_session(db)
            try:
                CreditService(worker_db).release_attempt(
                    spend_id,
                    applicant_id=applicant_id,
                    activity_type="recommendation_refresh",
                    cost=cost,
                    exc=exc,
                    reference_id=applicant_id,
                    reference_type="recommendation_refresh",
                )
            finally:
                worker_db.close()

        def _finalize_generation(
            spend_id: int | None,
        ) -> tuple[int, bool, datetime.datetime | None]:
            worker_db = _open_worker_session(db)
            try:
                credit_service = CreditService(worker_db)
                if spend_id is not None:
                    credit_service.settle_attempt(
                        spend_id,
                        applicant_id=applicant_id,
                        activity_type="recommendation_refresh",
                    )
                # Get updated credits summary
                summary = credit_service.get_account_summary(applicant_id)
                # The summary may stage a due refill or counter resets; commit it as the old
                # service-side commit did.
                commit_credits(
                    worker_db,
                    context=f"recommendation credit summary for applicant {applicant_id}",
                )
                credits_left = summary.get("current_credits", 0)
                # Report the cooldown the run just started, not the one it bypassed.
                _last, cooldown_now, expires_now = cooldown_state(applicant_id, worker_db)
                return credits_left, cooldown_now, expires_now
            finally:
                worker_db.close()

        async def _generate_and_persist() -> dict:
            """Regenerate through the shared staged facade, which owns the row rewrite.

            The facade calls ``persist_recommendations``, which replaces the applicant's
            rows delete-then-insert in one committed transaction *after* generation
            succeeds. The route must not clear them itself: a committed pre-delete
            leaves a provider/service failure with an empty list that the compensating
            refund cannot restore (credits are not data). A legitimate no-candidate
            result persists nothing and therefore keeps the previous rows too.

            The work stays inside the request. On failure it answers 500; any charge
            reserved above is refunded before the error propagates.
            """
            try:
                return await asyncio.to_thread(_run_pipeline)
            except Exception as e:
                logger.error(
                    "Failed to generate recommendations via service for applicant %s: %s",
                    applicant_id,
                    e,
                    exc_info=True,
                )
                raise HTTPException(status_code=500, detail="Failed to generate recommendations")

        early_response, spend_id, credits_spent = await asyncio.to_thread(_prepare_generation)
        if early_response is not None:
            return early_response

        if spend_id is None:
            result = await _generate_and_persist()
        else:
            try:
                result = await _generate_and_persist()
            except BaseException as exc:
                await asyncio.shield(asyncio.to_thread(_release_charge, spend_id, exc))
                raise

        # The facade's `total` is the number of rows this run generated (capped at
        # MAX_PERSISTED_RECOMMENDATIONS); the response carries the count, not the list.
        job_count = result.get("total", 0)

        logger.info(f"✓ Generated {job_count} job recommendations for applicant {applicant_id}")

        credits_left, cooldown_now, expires_now = await asyncio.to_thread(
            _finalize_generation, spend_id
        )

        # Return success with metadata and updated balance
        return {
            "status": "success",
            "message": "Recommendations generated successfully",
            "job_recommendations_count": job_count,
            "credits_spent": credits_spent,
            "credits_left": credits_left,
            "cooldown_active": cooldown_now,
            "cooldown_expires_at": expires_now.isoformat() if expires_now else None,
        }
