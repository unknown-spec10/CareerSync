# pyright: reportGeneralTypeIssues=false, reportOptionalMemberAccess=false, reportAttributeAccessIssue=false
"""API routes split out of the former monolithic app module (paths/methods unchanged)."""

import logging

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import select, update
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

    Deliberately a synchronous handler: Starlette offloads a plain ``def`` to its
    threadpool so synchronous SQLAlchemy calls never block the async event loop.
    The request session stays on one sequential path (SQLAlchemy sessions must not
    be used concurrently).
    """

    # Public-visibility predicate, shared with the listings: approved *and* unexpired.
    # Filtering on status alone let a student apply to a job nobody could see.
    job = db.scalars(select(Job).where(Job.id == job_id, *active_job_criteria(utcnow()))).first()
    if not job:
        raise HTTPException(status_code=404, detail="Job not found or not available")

    # Get student's applicant profile
    applicant = latest_applicant_for_user(db, current_user.id)
    if not applicant:
        # The profile row does not exist yet; 404, matching the profile/credits routes,
        # rather than the old 400.
        raise HTTPException(status_code=404, detail="Please upload your resume first")

    # Check if already applied
    existing = db.scalars(
        select(JobApplication)
        .where(JobApplication.applicant_id == applicant.id, JobApplication.job_id == job_id)
        .limit(1)
    ).first()
    if existing and existing.status != "withdrawn":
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
        # Conditional update closes the concurrent-reapply race: only one request
        # can move the row out of withdrawn and write the reapply audit entry.
        reactivated = db.execute(
            update(JobApplication)
            .where(JobApplication.id == existing.id, JobApplication.status == "withdrawn")
            .values(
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
            upload_id=chosen_upload_id,
            cover_letter=application_data.cover_letter,
            status="applied",
        )
        db.add(application)

    # Personalization implicit feedback logging
    feedback = UserFeedback(applicant_id=applicant.id, job_id=job_id, action_type="apply")
    db.add(feedback)

    # Capture log fields before commit expires ORM instances.
    applicant_display_name = applicant.display_name
    job_title = job.title

    try:
        db.commit()
    except IntegrityError:
        # The pre-check above is not atomic: two concurrent applies can both pass it and
        # race the unique index (uq_applicant_job_application). The loser must answer the
        # same 409 as the common path instead of letting the IntegrityError escape as 500.
        db.rollback()
        raise HTTPException(status_code=409, detail="You have already applied to this job")
    db.refresh(application)

    logger.info(f"Student {applicant_display_name} applied to job {job_title}")
    return application
