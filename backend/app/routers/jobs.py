# pyright: reportGeneralTypeIssues=false, reportOptionalMemberAccess=false, reportAttributeAccessIssue=false
"""API routes split out of the former monolithic app module (paths/methods unchanged)."""

import logging

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import desc
from sqlalchemy.orm import Session

from ..api_deps import get_db
from ..auth import get_current_user_optional
from ..config import (
    API_MESSAGES,
)
from ..core.time import utcnow
from ..db import (
    Employer,
    Job,
    JobApplication,
    JobMetadata,
    JobRecommendation,
    active_job_criteria,
)
from ..db.helpers import latest_applicant_for_user

logger = logging.getLogger(__name__)

router = APIRouter()


# ============================================================
# EMPLOYER JOB POSTING ENDPOINTS
# ============================================================

# ============================================================
# ADMIN APPROVAL ENDPOINTS
# ============================================================


@router.get("/api/jobs")
def get_jobs(
    skip: int = Query(0, ge=0),
    limit: int = Query(20, ge=1, le=100),
    location: str | None = None,
    q: str | None = None,
    work_type: str | None = None,
    skills: str | None = None,
    max_experience: float | None = None,
    max_cgpa: float | None = None,
    hide_applied: bool = False,
    sort: str | None = "recent",
    db: Session = Depends(get_db),
    current_user=Depends(get_current_user_optional),
):
    """Get all active jobs with advanced search, filtering, and sorting support.

    Plain ``def`` on purpose: the body is synchronous SQLAlchemy work. Starlette
    runs it in the threadpool, so a pool checkout can never freeze the event loop
    (the 20-request deadlock: 15 held connections, five 30 s checkouts on the loop).

    ``sort`` is one of ``recent`` (the documented default), ``relevance`` or
    ``title``. The former ``popular`` option is gone: it ordered by
    ``job_metadata.popularity``, and nothing in ``app/`` or ``scripts/`` ever
    wrote a ``job_metadata`` row, so the control silently did nothing. Any
    unknown value falls back to ``recent``.
    """
    from sqlalchemy import String, cast, or_
    from sqlalchemy.orm import joinedload

    from ..db import Employer, Job

    now = utcnow()
    # joinedload: the response reads job.employer for every row, and lazy loading
    # costs one round trip per job (~130 ms each on a remote DB → ~2.7 s for 20).
    base_query = db.query(Job).options(joinedload(Job.employer)).filter(*active_job_criteria(now))

    # 1. Full-text search. The merged frontend keyword covers the former
    # `q` field (title/description/company) AND the former `skills` field
    # (required_skills) with UNION semantics: a keyword matches when EITHER
    # the old title/desc/company check OR the old skills check would have
    # matched, so required_skills is part of this OR clause and the frontend
    # sends only `q` (no separate `skills` param).
    if q:
        search_pattern = f"%{q}%"
        base_query = base_query.filter(
            or_(
                Job.title.ilike(search_pattern),
                Job.description.ilike(search_pattern),
                Job.employer.has(Employer.company_name.ilike(search_pattern)),
                cast(Job.required_skills, String).ilike(search_pattern),
            )
        )

    # 2. Location filter
    if location:
        loc_pattern = f"%{location}%"
        base_query = base_query.filter(
            or_(Job.location_city.ilike(loc_pattern), Job.location_state.ilike(loc_pattern))
        )

    # 3. Work Type filter
    if work_type:
        base_query = base_query.filter(Job.work_type == work_type)

    # 4. Skills filter
    if skills:
        skill_list = [s.strip().lower() for s in skills.split(",") if s.strip()]
        for s in skill_list:
            base_query = base_query.filter(cast(Job.required_skills, String).ilike(f"%{s}%"))

    # 5. Eligibility filters (max experience & max CGPA)
    if max_experience is not None:
        base_query = base_query.filter(
            or_(
                Job.min_experience_years.is_(None),
                Job.min_experience_years <= max_experience,
            )
        )

    if max_cgpa is not None:
        base_query = base_query.filter(
            or_(
                Job.min_cgpa.is_(None),
                Job.min_cgpa <= max_cgpa,
            )
        )

    # 6. Hide jobs the authenticated student has already applied to.
    # Applicant is always derived from the verified session user, never a query param.
    if (
        hide_applied
        and current_user is not None
        and getattr(current_user, "role", None) == "student"
    ):
        user_id = getattr(current_user, "id", None)
        applicant = latest_applicant_for_user(db, user_id)
        if applicant is not None:
            applied_job_ids = db.query(JobApplication.job_id).filter(
                JobApplication.applicant_id == applicant.id
            )
            base_query = base_query.filter(~Job.id.in_(applied_job_ids))

    # 7. Sorting. `relevance` keeps the applied ranking order: the public list has no
    # persisted relevance score, so it and `recent` both order newest-first. An unknown
    # value (including the retired `popular`) is the documented default, `recent`.
    sort_orders = {
        "recent": desc(Job.created_at),
        "relevance": desc(Job.created_at),
        "title": Job.title.asc(),
    }
    base_query = base_query.order_by(sort_orders.get(sort or "", sort_orders["recent"]))

    total_count = base_query.order_by(None).count()
    results = base_query.offset(skip).limit(limit).all()

    jobs_list = []
    for job in results:
        jobs_list.append(
            {
                "id": job.id,
                "title": job.title,
                "company": job.employer.company_name if job.employer else "Unknown",
                "location_city": job.location_city,
                "location_state": job.location_state,
                "work_type": job.work_type,
                "min_experience_years": job.min_experience_years,
                "min_cgpa": job.min_cgpa,
                "min_salary": None,
                "max_salary": None,
                "description": job.description,
                "required_skills": job.required_skills,
                "created_at": job.created_at.isoformat() if job.created_at else None,
                "expires_at": job.expires_at.isoformat() if job.expires_at else None,
            }
        )

    return {"jobs": jobs_list, "total": total_count, "next_cursor": None}


@router.get("/api/job/{job_id}")
def get_job_details(
    job_id: int,
    db: Session = Depends(get_db),
    current_user=Depends(get_current_user_optional),
):
    """Get detailed job information.

    Plain ``def`` for the same reason as :func:`get_jobs`: the body is sync SQLAlchemy
    and belongs in the threadpool, not on the event loop.

    Public-only visibility enforced via :func:`active_job_criteria` (approved and
    unexpired jobs only). Unapproved or expired listings return HTTP 404.
    Admins inspect pending, rejected, and expired jobs via ``GET /api/admin/jobs/{job_id}``.
    """
    # One predicate for public visibility: approved *and* unexpired. Re-writing it here
    # dropped the expiry half, so an expired job stayed readable through this endpoint
    # while `/api/jobs` correctly hid it (see `active_job_criteria` in app/db/helpers.py).
    job = db.query(Job).filter(Job.id == job_id, *active_job_criteria(utcnow())).first()
    if not job:
        raise HTTPException(status_code=404, detail=API_MESSAGES["JOB_NOT_FOUND"])

    employer = db.query(Employer).filter(Employer.id == job.employer_id).first()
    metadata = db.query(JobMetadata).filter(JobMetadata.job_id == job_id).first()

    recommendation_state = None
    if current_user is not None and getattr(current_user, "role", None) == "student":
        applicant = latest_applicant_for_user(db, current_user.id)
        if applicant is not None:
            rec = (
                db.query(JobRecommendation)
                .filter(
                    JobRecommendation.applicant_id == applicant.id,
                    JobRecommendation.job_id == job_id,
                )
                .first()
            )
            recommendation_state = {
                "is_saved": bool(rec.is_saved) if rec else False,
                "is_dismissed": (rec.status == "dismissed") if rec else False,
                "status": rec.status if rec else None,
            }

    return {
        "job": {
            "id": job.id,
            "title": job.title,
            "company": employer.company_name if employer else "Unknown",
            "description": job.description,
            "location_city": job.location_city,
            "location_state": job.location_state,
            "work_type": job.work_type,
            "min_experience_years": float(job.min_experience_years)
            if job.min_experience_years is not None
            else 0.0,  # type: ignore
            "min_cgpa": float(job.min_cgpa) if job.min_cgpa is not None else None,  # type: ignore
            "required_skills": job.required_skills,
            "optional_skills": job.optional_skills,
            "expires_at": job.expires_at.isoformat() if job.expires_at is not None else None,
        },
        "employer": {
            "company_name": employer.company_name if employer else "Unknown",
            "website": employer.website if employer else None,
            "location_city": employer.location_city if employer else None,
        }
        if employer
        else None,
        "metadata": {
            # `popularity` is no longer served: nothing writes `job_metadata`, so the value was
            # always 0.0 and the "popular" sort built on it did nothing (see the retired sort).
            "tags": metadata.tags if metadata else []
        }
        if metadata
        else None,
        "recommendation_state": recommendation_state,
    }
