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
)

from ..config import API_MESSAGES, CREDIT_CONFIG
from ..auth import get_current_user
from ..recommendation.service import (
    MORE_MATCHES_DEFAULT_LIMIT,
    PRESENT_PURPOSES,
    split_present,
)
from .deps import authorize_applicant_access, resolve_applicant
from ..core.time import utcnow
import asyncio
import logging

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
_GENERATION_LOCKS: "dict[int, asyncio.Lock]" = {}


def _generation_lock(applicant_id: int) -> "asyncio.Lock":
    """Return the process-wide lock for one applicant's recommendation generation."""
    lock = _GENERATION_LOCKS.get(applicant_id)
    if lock is None:
        lock = asyncio.Lock()
        _GENERATION_LOCKS[applicant_id] = lock
    return lock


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
    the `more_matches` remainder. `job_recommendations` keeps the full list
    so existing callers keep working.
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

    # Job recommendations
    job_recs = db.query(JobRecommendation, Job, Employer).join(
        Job, JobRecommendation.job_id == Job.id
    ).join(
        Employer, Job.employer_id == Employer.id
    ).filter(JobRecommendation.applicant_id == resolved_id).order_by(
        desc(JobRecommendation.score)
    ).all()
    
    # Cooldown Check
    last_computed, in_cooldown, cooldown_expires_at = cooldown_state(resolved_id, db)

    cooldown_hours = CREDIT_CONFIG.get('RECOMMENDATION_REFRESH_COOLDOWN_HOURS', 24)
    cost = CREDIT_CONFIG.get('RECOMMENDATION_REFRESH_COST', 5)

    # Fetch job applications to determine status tracker
    job_apps = db.query(JobApplication).filter(JobApplication.applicant_id == resolved_id).all()
    app_status_map = {app.job_id: app.status for app in job_apps}

    full_recommendations = [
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
                "scoring_breakdown": rec.score_breakdown,
                "explanation": rec.explanation,
                "explain": rec.explain,
                "status": rec.status,
                # `is_saved` was serialised here but no code path ever wrote the
                # column, so the field was permanently false and misled the client.
                # It is removed until a real saved-jobs write path exists.
                "application_status": app_status_map.get(job.id),
                "is_fallback": rec.is_fallback if rec.is_fallback is not None else False,
                "fallback_source": rec.fallback_source,
            } for rec, job, employer in job_recs
        ]

    # Presentation cut: top slice as `recommended`, the rest paged as
    # `more_matches`. `job_recommendations` keeps the full list unchanged.
    split = split_present(full_recommendations, purpose, more_offset, more_limit)

    return {
        "job_recommendations": full_recommendations,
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
    """
    from ..core.credit_service import CreditService, InsufficientCreditsError, commit_credits

    # Validate applicant and parsed data
    applicant = db.query(Applicant).filter(Applicant.id == applicant_id).first()
    if not applicant:
        raise HTTPException(status_code=404, detail=API_MESSAGES['APPLICANT_NOT_FOUND'])

    # BOLA / IDOR ownership validation (same scope policy as the GET route:
    # students own, employers only see applicants tied to their jobs, admins any).
    authorize_applicant_access(db, current_user, applicant)

    llm_record = db.query(LLMParsedRecord).filter(LLMParsedRecord.applicant_id == applicant_id).first()
    if not llm_record:
        raise HTTPException(status_code=400, detail=API_MESSAGES['NO_PARSED_DATA'])

    # Serialize the whole read-check-charge-rewrite sequence for this applicant.
    lock = _generation_lock(applicant_id)
    async with lock:
        # Cooldown Check
        last_computed, in_cooldown, cooldown_expires_at = cooldown_state(applicant_id, db)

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
            )
            credits_spent = cost

        async def _generate_and_persist() -> dict:
            """Clear stale rows, then regenerate through the shared staged facade.

            The facade persists the new rows internally, so this work must stay inside
            the request. On failure it answers 500; the charge taken above is refunded
            on the way out of the `charge_for_attempt` context.
            """
            db.query(JobRecommendation).filter(
                JobRecommendation.applicant_id == applicant_id
            ).delete()
            db.commit()

            try:
                # Imported from the real facade module (not the re-export shim) at call
                # time so `app.recommendation.service.RecommendationService` stays patchable.
                from ..recommendation.service import RecommendationService
                service = RecommendationService(db)
                return await asyncio.to_thread(service.get_recommendations, applicant_id)
            except Exception as e:
                logger.error(
                    "Failed to generate recommendations via service for applicant %s: %s",
                    applicant_id,
                    e,
                    exc_info=True,
                )
                raise HTTPException(status_code=500, detail="Failed to generate recommendations")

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

        job_count = len(result.get('job_recommendations', []))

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

        # Return success with metadata and updated balance
        return {
            "status": "success",
            "message": "Recommendations generated successfully",
            "job_recommendations_count": job_count,
            "credits_spent": credits_spent,
            "credits_left": credits_left,
            "cooldown_active": in_cooldown,
            "cooldown_expires_at": cooldown_expires_at.isoformat() if cooldown_expires_at else None
        }
