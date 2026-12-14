# pyright: reportGeneralTypeIssues=false, reportOptionalMemberAccess=false, reportAttributeAccessIssue=false
"""API routes split out of the former monolithic app module (paths/methods unchanged)."""
import datetime
from typing import Optional, Tuple

from fastapi import APIRouter, HTTPException, Depends
from fastapi.responses import JSONResponse
from sqlalchemy.orm import Session
from sqlalchemy import desc, func
from ..api_deps import get_db
from ..db import (
    Applicant,
    Employer,
    Job,
    JobApplication,
    JobRecommendation,
    LLMParsedRecord,
    SessionLocal,
)
from ..db.helpers import active_job_criteria

from ..config import API_MESSAGES, CREDIT_CONFIG
from ..auth import get_current_user
from ..recommendation.presentation import (
    MAX_PERSISTED_RECOMMENDATIONS,
    MORE_MATCHES_DEFAULT_LIMIT,
    PRESENT_PURPOSES,
    present_match_details,
    split_present,
)
from ..resume import profile_view
from .deps import authorize_applicant_access, resolve_applicant
from ..core.time import utcnow
import asyncio
import logging
import weakref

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


router = APIRouter()


def cooldown_state(
    applicant_id: int,
    db: Session,
) -> Tuple[Optional[datetime.datetime], bool, Optional[datetime.datetime]]:
    """Return ``(last_computed, in_cooldown, expires_at)`` for one applicant.

    The GET and POST routes each computed the same max(computed_at), window and
    expiry by hand. One owner keeps the two answers — and the refresh bypass they
    gate — in step; both callers may still read the cost from ``CREDIT_CONFIG``.
    """
    last_computed = db.query(func.max(JobRecommendation.computed_at)).filter(
        JobRecommendation.applicant_id == applicant_id
    ).scalar()
    if not last_computed:
        return None, False, None

    cooldown_hours = CREDIT_CONFIG.get('RECOMMENDATION_REFRESH_COOLDOWN_HOURS', 24)
    elapsed_seconds = (utcnow() - last_computed).total_seconds()
    if elapsed_seconds < cooldown_hours * 3600:
        expires_at = last_computed + datetime.timedelta(hours=cooldown_hours)
        return last_computed, True, expires_at
    return last_computed, False, None


@router.get("/api/recommendations/{applicant_id}")
async def get_applicant_recommendations(
    applicant_id: str,
    purpose: str = "jobs",
    more_offset: int = 0,
    more_limit: int = MORE_MATCHES_DEFAULT_LIMIT,
    db: Session = Depends(get_db),
    current_user = Depends(get_current_user)
):
    """Get job recommendations for an applicant.

    Accepts either DB numeric id or external applicant_id string and resolves to DB id.
    `purpose` selects the `recommended` top-slice size (`browse` = 20 for
    JobsPage, otherwise the default top 10); `more_offset`/`more_limit` page
    the `more_matches` remainder. The ranked list is served once, split between
    those two keys, and never repeated in full.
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

    # Job recommendations. Bounded by the same cap the facade persists, so a row
    # set written by an older build cannot inflate the payload.
    job_recs = db.query(JobRecommendation, Job, Employer).join(
        Job, JobRecommendation.job_id == Job.id
    ).join(
        Employer, Job.employer_id == Employer.id
    ).filter(
        JobRecommendation.applicant_id == resolved_id,
        # H6b: a persisted row is not a public job. Rejected/expired listings must
        # never resurface through this read, including in `more_matches`.
        *active_job_criteria(utcnow()),
    ).order_by(
        desc(JobRecommendation.score)
    ).limit(MAX_PERSISTED_RECOMMENDATIONS).all()
    
    # Cooldown Check
    last_computed, in_cooldown, cooldown_expires_at = cooldown_state(resolved_id, db)

    cooldown_hours = CREDIT_CONFIG.get('RECOMMENDATION_REFRESH_COOLDOWN_HOURS', 24)
    cost = CREDIT_CONFIG.get('RECOMMENDATION_REFRESH_COST', 5)

    # Fetch job applications to determine status tracker. An employer's read scope
    # covers only applicants who applied to *their* jobs: exposing a competitor's
    # application status through `application_status` leaks that employer's
    # pipeline. Students/admins keep the full map (they may see every application).
    job_apps = db.query(JobApplication).filter(JobApplication.applicant_id == resolved_id).all()
    employer_id = None
    if getattr(current_user, "role", None) == "employer":
        employer_id = db.query(Employer.id).filter(
            Employer.user_id == current_user.id
        ).scalar()
    if employer_id is not None:
        own_job_ids = {
            row[0] for row in db.query(Job.id).filter(Job.employer_id == employer_id).all()
        }
        app_status_map = {
            app.job_id: app.status for app in job_apps if app.job_id in own_job_ids
        }
    else:
        app_status_map = {app.job_id: app.status for app in job_apps}

    parsed_record = db.query(LLMParsedRecord).filter(
        LLMParsedRecord.applicant_id == resolved_id
    ).first()
    candidate_skills = (
        profile_view.skill_names(profile_view.skill_entries(parsed_record))
        if parsed_record is not None
        else None
    )

    full_recommendations = []
    for rec, job, employer in job_recs:
        match_details = present_match_details(
            rec.score_breakdown,
            job=job,
            candidate_skills=candidate_skills,
        )
        full_recommendations.append(
            {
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
                    "min_cgpa": job.min_cgpa if hasattr(job, 'min_cgpa') else None,
                    "min_salary": job.min_salary if hasattr(job, 'min_salary') else None,
                    "max_salary": job.max_salary if hasattr(job, 'max_salary') else None,
                },
                "match_score": float(rec.score) if rec.score else 0,
                "score": float(rec.score) if rec.score else 0,
                "match_factors": match_details["match_factors"],
                "experience_met": match_details["experience_met"],
                "academic_met": match_details["academic_met"],
                "matched_skills": match_details["matched_skills"],
                "partial_skills": match_details["partial_skills"],
                "explanation": rec.explanation,
                "explain": rec.explain,
                "status": rec.status,
                # `is_saved` was serialised here but no code path ever wrote the
                # column, so the field was permanently false and misled the client.
                # It is removed until a real saved-jobs write path exists.
                "application_status": app_status_map.get(job.id),
                "is_fallback": rec.is_fallback if rec.is_fallback is not None else False,
                "fallback_source": rec.fallback_source,
            }
        )

    # Presentation cut: top slice as `recommended`, the rest paged as
    # `more_matches`. The ranked list is served once — a second full copy made
    # the response half duplicate bytes.
    split = split_present(full_recommendations, purpose, more_offset, more_limit)

    return {
        "recommended": split["recommended"],
        "more_matches": split["more_matches"],
        "total": split["total"],
        "recommended_count": split["recommended_count"],
        "more_total": split["more_total"],
        "more_offset": split["more_offset"],
        "more_limit": split["more_limit"],
        "purpose": purpose,
        "last_computed_at": last_computed.isoformat() if last_computed else None,
        "cooldown_active": in_cooldown,
        "cooldown_expires_at": cooldown_expires_at.isoformat() if cooldown_expires_at else None,
        "cooldown_hours": cooldown_hours,
        "bypass_cost": cost
    }


@router.post("/api/applicant/{applicant_id}/generate-recommendations")
async def generate_recommendations_for_applicant(
    applicant_id: int,
    bypass_cooldown: bool = False,
    db: Session = Depends(get_db),
    current_user = Depends(get_current_user)
):
    """Generate or refresh job recommendations for an applicant with a 24-hour hybrid cooldown.

    If recommendations were computed recently, the user must set bypass_cooldown=True
    and spend 5 credits to force recalculation. Otherwise, refreshes are free.

    Authorization: the owning student (or an admin) only. An employer's read scope
    (applicants who applied to their jobs) does **not** extend to this route — it spends
    the applicant's credits and rewrites their rows.
    """
    from ..core.credit_service import CreditService, InsufficientCreditsError, commit_credits

    # Validate applicant and parsed data
    applicant = db.query(Applicant).filter(Applicant.id == applicant_id).first()
    if not applicant:
        raise HTTPException(status_code=404, detail=API_MESSAGES['APPLICANT_NOT_FOUND'])

    # Owner-only: `authorize_applicant_access` decides admins and the student's own
    # `applicant.user_id == current_user.id`; `employer_scoped=False` keeps an employer
    # who received this applicant's application from spending their credits. The check
    # runs before any charge or write.
    authorize_applicant_access(db, current_user, applicant, employer_scoped=False)

    llm_record = db.query(LLMParsedRecord).filter(LLMParsedRecord.applicant_id == applicant_id).first()
    if not llm_record:
        raise HTTPException(status_code=400, detail=API_MESSAGES['NO_PARSED_DATA'])

    # Capture the cooldown BEFORE taking the lock. Two bypass requests arriving
    # together both read the same stale timestamp here; the one that waits for the
    # lock must notice that the winner advanced it and return the winner's rows
    # instead of charging and regenerating a second time (H4 double-spend).
    initial_last_computed, _init_in_cooldown, _init_expires = cooldown_state(
        applicant_id, db
    )

    # Serialize the whole read-check-charge-rewrite sequence for this applicant.
    lock = _generation_lock(applicant_id)
    async with lock:
        # Cooldown Check — re-read under the lock so it reflects any generation
        # that completed while this request was queued.
        last_computed, in_cooldown, cooldown_expires_at = cooldown_state(applicant_id, db)

        if last_computed is not None and (
            initial_last_computed is None or last_computed > initial_last_computed
        ):
            # The waiting request's stale view is obsolete. Hand back the result
            # already produced by the lock holder: no charge, no second rewrite.
            summary_service = CreditService(db)
            summary = summary_service.get_account_summary(applicant_id)
            commit_credits(
                db, context=f"concurrent recommendation summary for applicant {applicant_id}"
            )
            count = db.query(func.count(JobRecommendation.id)).filter(
                JobRecommendation.applicant_id == applicant_id
            ).scalar() or 0
            logger.info(
                "✓ Concurrent refresh for applicant %s reused the generation that "
                "completed while waiting for the lock",
                applicant_id,
            )
            return {
                "status": "success",
                "message": "Recommendations already refreshed by a concurrent request",
                "job_recommendations_count": count,
                "credits_spent": 0,
                "credits_left": summary.get('current_credits', 0),
                "cooldown_active": in_cooldown,
                "cooldown_expires_at": (
                    cooldown_expires_at.isoformat() if cooldown_expires_at else None
                ),
            }

        cooldown_hours = CREDIT_CONFIG.get('RECOMMENDATION_REFRESH_COOLDOWN_HOURS', 24)
        cost = CREDIT_CONFIG.get('RECOMMENDATION_REFRESH_COST', 5)

        credits_spent = 0
        charge = None

        if in_cooldown and not bypass_cooldown:
            return JSONResponse(
                status_code=400,
                content={
                    "status": "cooldown",
                    "last_computed_at": last_computed.isoformat(),
                    "cooldown_expires_at": cooldown_expires_at.isoformat(),
                    "bypass_cost": cost,
                    "detail": f"Recommendations were refreshed recently. You can wait or spend {cost} credits to bypass."
                }
            )

        if in_cooldown:
            # Charge before the work: the recommendation rows are persisted inside this
            # request, so charging after generation would hand out paid data unpaid.
            # `charge_for_attempt` owns the spend and the compensating refund.
            credit_service = CreditService(db)
            eligible, msg, _context = credit_service.check_eligibility(
                applicant_id,
                'recommendation_refresh',
                custom_cost=cost
            )
            # Eligibility may have staged writes (account/stats creation, a due
            # refill, counter resets); the service only flushes, so the route commits
            # — before the 402 return too, preserving the old service-side commit.
            commit_credits(
                db, context=f"recommendation eligibility for applicant {applicant_id}"
            )
            if not eligible:
                raise HTTPException(status_code=402, detail=msg)

            charge = credit_service.charge_for_attempt(
                applicant_id,
                'recommendation_refresh',
                cost,
                description=f"Bypassed recommendations cooldown (charged {cost} credits)",
                reference_id=applicant_id,
                reference_type="recommendation_refresh",
            )
            credits_spent = cost

        def _run_pipeline() -> dict:
            """Open the worker's own session and run the blocking pipeline on it.

            Imported from the real facade module at call time so
            ``app.recommendation.service.RecommendationService`` stays patchable.
            The session is closed here; the request session is never touched by the
            worker thread.
            """
            from ..recommendation.service import RecommendationService

            worker_db = _PIPELINE_SESSION_FACTORY()
            try:
                service = RecommendationService(worker_db)
                return service.get_recommendations(applicant_id)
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

            The work stays inside the request. On failure it answers 500; the charge
            taken above is refunded on the way out of the `charge_for_attempt` context.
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

        # End the request's read transaction before the worker session writes. The only
        # writes staged so far (eligibility/refill) were already committed, and the
        # bypass is spent on entry just below; this keeps two sessions off one SQLite
        # connection and makes the hand-off explicit.
        db.rollback()

        if charge is None:
            result = await _generate_and_persist()
        else:
            try:
                with charge:
                    result = await _generate_and_persist()
            except InsufficientCreditsError:
                # Race: the balance dropped between the eligibility check and the
                # atomic spend — answer with the proper 402, not a 500.
                raise HTTPException(
                    status_code=402,
                    detail=f"Insufficient credits. Need {cost} credits to bypass the cooldown."
                )

        # The facade's `total` is the number of rows this run generated (capped at
        # MAX_PERSISTED_RECOMMENDATIONS); the response carries the count, not the list.
        job_count = result.get('total', 0)

        logger.info(f"✓ Generated {job_count} job recommendations for applicant {applicant_id}")

        # Get updated credits summary
        credit_service = CreditService(db)
        summary = credit_service.get_account_summary(applicant_id)
        # The summary may stage a due refill or counter resets; commit it as the old
        # service-side commit did.
        commit_credits(
            db, context=f"recommendation credit summary for applicant {applicant_id}"
        )
        credits_left = summary.get('current_credits', 0)

        # Report the cooldown the run just started, not the one it bypassed.
        _last, cooldown_now, expires_now = cooldown_state(applicant_id, db)

        # Return success with metadata and updated balance
        return {
            "status": "success",
            "message": "Recommendations generated successfully",
            "job_recommendations_count": job_count,
            "credits_spent": credits_spent,
            "credits_left": credits_left,
            "cooldown_active": cooldown_now,
            "cooldown_expires_at": expires_now.isoformat() if expires_now else None
        }
