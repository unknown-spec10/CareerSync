# pyright: reportGeneralTypeIssues=false, reportOptionalMemberAccess=false, reportAttributeAccessIssue=false
"""API routes split out of the former monolithic app module (paths/methods unchanged)."""

import logging

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ..api_deps import get_db
from ..auth import (
    require_role,
)
from ..core.time import utcnow
from ..db import (
    AuditLog,
    Job,
    JobApplication,
    UserFeedback,
    active_job_criteria,
)
from ..db.helpers import latest_applicant_for_user
from ..schemas import (
    JobApplicationCreate,
    JobApplicationResponse,
)

logger = logging.getLogger(__name__)

router = APIRouter()


# ============================================================
# STUDENT APPLICATION ENDPOINTS
# ============================================================


@router.post("/api/jobs/{job_id}/apply", response_model=JobApplicationResponse)
def apply_to_job(
    job_id: int,
    application_data: JobApplicationCreate,
    current_user=Depends(require_role("student")),
    db: Session = Depends(get_db),
):
    """Student applies to a job.

    Deliberately a synchronous handler: the recommendation pre-compute below can call
    the explanation provider (two 6s-timeout calls), and an ``async def`` with no
    ``await`` would run that work on the event loop, blocking every concurrent
    request. Starlette offloads a plain ``def`` to its threadpool. The request
    session stays on one sequential path, so it is not passed to
    ``asyncio.to_thread`` (SQLAlchemy sessions must not be used concurrently).
    """

    # Public-visibility predicate, shared with the listings: approved *and* unexpired.
    # Filtering on status alone let a student apply to a job nobody could see.
    job = db.query(Job).filter(Job.id == job_id, *active_job_criteria(utcnow())).first()
    if not job:
        raise HTTPException(status_code=404, detail="Job not found or not available")

    # Get student's applicant profile
    applicant = latest_applicant_for_user(db, current_user.id)
    if not applicant:
        # The profile row does not exist yet; 404, matching the profile/credits routes,
        # rather than the old 400.
        raise HTTPException(status_code=404, detail="Please upload your resume first")

    # Check if already applied
    existing = (
        db.query(JobApplication)
        .filter(JobApplication.applicant_id == applicant.id, JobApplication.job_id == job_id)
        .first()
    )
    if existing and existing.status != "withdrawn":
        # Duplicate application: a state conflict (409), not a malformed request.
        raise HTTPException(status_code=409, detail="You have already applied to this job")

    if existing:
        now = utcnow()
        existing.status = "applied"
        existing.cover_letter = application_data.cover_letter
        existing.applied_at = now
        existing.updated_at = now
        application = existing
        db.add(
            AuditLog(
                action="student_application_reapply",
                target_type="JobApplication",
                target_id=existing.id,
                user_id=current_user.id,
                details={
                    "old_status": "withdrawn",
                    "new_status": "applied",
                    "applicant_id": applicant.id,
                    "job_id": job_id,
                },
            )
        )
    else:
        # Create application
        application = JobApplication(
            applicant_id=applicant.id,
            job_id=job_id,
            cover_letter=application_data.cover_letter,
            status="applied",
        )
        db.add(application)

    # Personalization implicit feedback logging
    feedback = UserFeedback(applicant_id=applicant.id, job_id=job_id, action_type="apply")
    db.add(feedback)

    try:
        db.commit()
    except IntegrityError:
        # The pre-check above is not atomic: two concurrent applies can both pass it and
        # race the unique index (uq_applicant_job_application). The loser must answer the
        # same 409 as the common path instead of letting the IntegrityError escape as 500.
        db.rollback()
        raise HTTPException(status_code=409, detail="You have already applied to this job")
    db.refresh(application)

    # Pre-compute recommendation for immediate employer dashboard visibility.
    # Best-effort: the application is already committed, so a failure here must not
    # fail the request — but it is logged with its traceback so a scoring defect does
    # not hide behind the routine "recommendation will be computed on demand" path.
    try:
        from ..recommendation.ranking import ensure_applicant_job_recommendation

        ensure_applicant_job_recommendation(applicant.id, job_id, db)
    except Exception:
        logger.error(
            "Pre-compute recommendation failed for applicant_id=%s job_id=%s; the "
            "application is committed and the recommendation will be computed on demand.",
            applicant.id,
            job_id,
            exc_info=True,
        )

    logger.info(f"Student {applicant.display_name} applied to job {job.title}")
    return application
