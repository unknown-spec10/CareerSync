# pyright: reportGeneralTypeIssues=false, reportOptionalMemberAccess=false, reportAttributeAccessIssue=false
"""API routes split out of the former monolithic app module (paths/methods unchanged)."""

import logging

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import or_, select, update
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
    Upload,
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
    job = db.scalars(select(Job).where(Job.id == job_id, *active_job_criteria(utcnow()))).first()
    if not job:
        raise HTTPException(status_code=404, detail="Job not found or not available")
    if getattr(job, "source_type", "internal") == "external":
        raise HTTPException(
            status_code=400,
            detail="This is an external job. Apply on the company site instead.",
        )

    # Get student's applicant profile
    applicant = latest_applicant_for_user(db, current_user.id)
    if not applicant:
        # The profile row does not exist yet; 404, matching the profile/credits routes,
        # rather than the old 400.
        raise HTTPException(status_code=404, detail="Please upload your resume first")

    # Check if already applied - bookmarks now share this table and are keyed by
    # user account, so lookup must cover both user_id and legacy applicant rows.
    existing = db.scalars(
        select(JobApplication)
        .where(
            JobApplication.job_id == job_id,
            or_(
                JobApplication.user_id == current_user.id,
                JobApplication.applicant_id == applicant.id,
            ),
        )
        .order_by(JobApplication.id.asc())
        .limit(1)
    ).first()
    promotable = existing is not None and existing.status in ("saved", "in_progress")
    if existing and existing.status != "withdrawn" and not promotable:
        # Duplicate application: a state conflict (409), not a malformed request.
        raise HTTPException(status_code=409, detail="You have already applied to this job")

    # Resolve which resume document to attach to this application.
    chosen_upload_id: int | None = None
    if application_data.upload_id is not None:
        selected_upload = db.scalars(
            select(Upload)
            .where(Upload.id == application_data.upload_id, Upload.file_type == "resume")
            .limit(1)
        ).first()
        if not selected_upload:
            raise HTTPException(status_code=404, detail="Selected resume not found")
        if selected_upload.applicant_id != applicant.id:
            raise HTTPException(
                status_code=403,
                detail="Access denied. You can only apply with your own resume.",
            )
        if selected_upload.archived_at is not None:
            raise HTTPException(
                status_code=400,
                detail="Selected resume has been archived. Please choose an active resume.",
            )
        chosen_upload_id = selected_upload.id
    else:
        primary_upload = db.scalars(
            select(Upload)
            .where(
                Upload.applicant_id == applicant.id,
                Upload.file_type == "resume",
                Upload.archived_at.is_(None),
            )
            .order_by(Upload.is_primary.desc(), Upload.created_at.desc(), Upload.id.desc())
            .limit(1)
        ).first()
        if primary_upload is not None:
            chosen_upload_id = primary_upload.id

    if existing:
        now = utcnow()
        new_upload_id = chosen_upload_id if chosen_upload_id is not None else existing.upload_id
        if promotable:
            # A bookmark/in-progress row from the unified tracker becomes the
            # submitted application in place: never insert a second row for
            # the same (user_id, job_id).
            promoted = db.execute(
                update(JobApplication)
                .where(
                    JobApplication.id == existing.id,
                    JobApplication.status.in_(("saved", "in_progress")),
                )
                .values(
                    user_id=current_user.id,
                    applicant_id=applicant.id,
                    status="applied",
                    cover_letter=application_data.cover_letter,
                    applied_at=now,
                    updated_at=now,
                    upload_id=new_upload_id,
                    employer_notes=None,
                )
                .execution_options(synchronize_session=False)
            )
            if promoted.rowcount != 1:
                db.rollback()
                raise HTTPException(status_code=409, detail="You have already applied to this job")
            action = "student_application_submit_from_saved"
            old_status = existing.status
        else:
            # Conditional update closes the concurrent-reapply race: only one request
            # can move the row out of withdrawn and write the reapply audit entry.
            reactivated = db.execute(
                update(JobApplication)
                .where(JobApplication.id == existing.id, JobApplication.status == "withdrawn")
                .values(
                    user_id=current_user.id,
                    applicant_id=applicant.id,
                    status="applied",
                    cover_letter=application_data.cover_letter,
                    applied_at=now,
                    updated_at=now,
                    upload_id=new_upload_id,
                    employer_notes=None,
                )
                .execution_options(synchronize_session=False)
            )
            if reactivated.rowcount != 1:
                db.rollback()
                raise HTTPException(status_code=409, detail="You have already applied to this job")
            action = "student_application_reapply"
            old_status = "withdrawn"
        application = existing
        db.add(
            AuditLog(
                action=action,
                target_type="JobApplication",
                target_id=existing.id,
                user_id=current_user.id,
                details={
                    "old_status": old_status,
                    "new_status": "applied",
                    "applicant_id": applicant.id,
                    "job_id": job_id,
                },
            )
        )
    else:
        # Create application
        application = JobApplication(
            user_id=current_user.id,
            applicant_id=applicant.id,
            job_id=job_id,
            upload_id=chosen_upload_id,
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
