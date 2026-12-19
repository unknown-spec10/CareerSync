# pyright: reportGeneralTypeIssues=false, reportOptionalMemberAccess=false, reportAttributeAccessIssue=false
"""API routes split out of the former monolithic app module (paths/methods unchanged)."""

import logging
import re
from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import String, cast, desc, func, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ..api_deps import get_db
from ..auth import get_current_user_optional, require_role
from ..config import (
    API_MESSAGES,
)
from ..core.time import utcnow
from ..db import (
    Employer,
    ExternalJobSource,
    Job,
    JobApplication,
    JobMetadata,
    JobRecommendation,
    active_job_criteria,
)
from ..db.helpers import escape_like, latest_applicant_for_user

logger = logging.getLogger(__name__)

router = APIRouter()

DESCRIPTION_PREVIEW_MAX_CHARS = 300
DESCRIPTION_SQL_PREFIX_LEN = 450
MAX_SKILL_FILTERS = 10
VALID_EXPERIENCE_TIERS = ("intern", "fresher", "early_career", "experienced", "unknown")

_LEADING_HEADING_RE = re.compile(r"^(#{1,3}\s+[^\n]+)")
_INCOMPLETE_LINK_URL_RE = re.compile(r"\[([^\]]*)\]\([^)]*$")
_INCOMPLETE_LINK_LABEL_RE = re.compile(r"\[([^\]]*)$")
_TRAILING_BARE_MARKERS_RE = re.compile(r"(?:\n\s*(?:#{1,3}|[-*>]))+\s*$")


def _clean_truncated_markdown(text: str) -> str:
    """Repair incomplete inline/block markdown tokens left by a prefix cut."""
    cleaned = text
    if cleaned.count("```") % 2 == 1:
        cleaned = cleaned.rsplit("```", 1)[0]

    cleaned = _INCOMPLETE_LINK_URL_RE.sub(r"\1", cleaned)
    cleaned = _INCOMPLETE_LINK_LABEL_RE.sub(r"\1", cleaned)

    if cleaned.count("**") % 2 == 1:
        cleaned = "".join(cleaned.rsplit("**", 1))
    if cleaned.count("`") % 2 == 1:
        cleaned = "".join(cleaned.rsplit("`", 1))

    cleaned = _TRAILING_BARE_MARKERS_RE.sub("", cleaned)
    cleaned = cleaned.rstrip(" \t\n\r#*`[(-,;:_")
    return cleaned


def _trim_at_word_boundary(text: str, max_len: int, *, append_ellipsis: bool = True) -> str:
    """Trim text to <= max_len at a word boundary without broken markdown tokens."""
    if max_len <= 0:
        return ""
    if len(text) <= max_len:
        return _clean_truncated_markdown(text)

    ellipsis = "..." if append_ellipsis and max_len > 3 else ""
    budget = max_len - len(ellipsis)

    window = text[: budget + 1]
    match = re.search(r"\s+\S*$", window)
    if match and match.start() > 0:
        candidate = window[: match.start()]
    else:
        candidate = text[:budget]

    candidate = _clean_truncated_markdown(candidate)
    if not candidate:
        return text[:max_len].rstrip()

    if ellipsis and candidate[-1] not in ".!?…":
        return f"{candidate}{ellipsis}"
    return candidate


def _format_description_preview(
    text: str | None,
    max_len: int = DESCRIPTION_PREVIEW_MAX_CHARS,
    *,
    sql_prefix_len: int = DESCRIPTION_SQL_PREFIX_LEN,
) -> str | None:
    """Format a bounded job description preview (<= max_len chars) for list cards.

    Preserves any leading markdown heading so JobDescription renders the same
    truncated <h4> heading + clamped body as the full description.
    """
    if text is None:
        return None

    was_sql_truncated = len(text) >= sql_prefix_len
    normalized = text.replace("\r\n", "\n").replace("\r", "\n").strip()
    if not normalized:
        return ""

    if len(normalized) <= max_len and not was_sql_truncated:
        return normalized

    heading_match = _LEADING_HEADING_RE.match(normalized)
    if heading_match:
        heading = heading_match.group(1).strip()
        rest = normalized[heading_match.end() :].lstrip("\n").strip()

        if len(heading) >= max_len:
            return _trim_at_word_boundary(heading, max_len)

        if not rest:
            return _clean_truncated_markdown(heading)

        remaining_budget = max_len - len(heading) - 1  # reserve 1 char for '\n'
        if remaining_budget < 12:
            return _clean_truncated_markdown(heading)

        body_preview = _trim_at_word_boundary(rest, remaining_budget)
        if not body_preview:
            return _clean_truncated_markdown(heading)
        return f"{heading}\n{body_preview}"

    return _trim_at_word_boundary(normalized, max_len)


def _normalize_workplace_filter(value: str | None) -> str | None:
    if not value:
        return None
    raw = value.strip().lower()
    mapping = {
        "remote": "remote",
        "hybrid": "hybrid",
        "onsite": "on-site",
        "on-site": "on-site",
        "on_site": "on-site",
    }
    if raw not in mapping:
        raise HTTPException(
            status_code=400,
            detail="Invalid workplace filter. Must be one of: remote, hybrid, onsite",
        )
    return mapping[raw]


def _parse_tier_filters(raw_values: list[str] | None) -> list[str]:
    parsed: list[str] = []
    for raw in raw_values or []:
        for part in str(raw).split(","):
            tier = part.strip().lower()
            if not tier:
                continue
            if tier not in VALID_EXPERIENCE_TIERS:
                raise HTTPException(
                    status_code=400,
                    detail="Invalid experience tier filter.",
                )
            if tier not in parsed:
                parsed.append(tier)
    return parsed


def _job_active_now(job: Job, external: ExternalJobSource | None, now) -> bool:
    active = bool(job.status == "approved" and (job.expires_at is None or job.expires_at > now))
    if getattr(job, "source_type", "internal") == "external":
        active = bool(
            active and external is not None and external.is_active and external.is_india_eligible
        )
    return active


def _job_card_dict(row: Any, user_status: str | None, application_id: int | None) -> dict:
    source_type = getattr(row, "source_type", "internal") or "internal"
    is_external = source_type == "external"
    card: dict[str, Any] = {
        "id": row.id,
        "title": row.title,
        "company": row.company_name or "Unknown",
        "location_city": row.location_city,
        "location_state": row.location_state,
        "work_type": row.work_type,
        "min_experience_years": row.min_experience_years,
        "min_cgpa": row.min_cgpa,
        "min_salary": None,
        "max_salary": None,
        "description": _format_description_preview(row.description_prefix),
        "required_skills": row.required_skills,
        "created_at": row.created_at.isoformat() if row.created_at else None,
        "expires_at": row.expires_at.isoformat() if row.expires_at else None,
        "source_type": source_type,
        "experience_tier": getattr(row, "experience_tier", None) or "unknown",
        "is_active": True,
    }
    if is_external:
        card["locations"] = list(row.locations or [])
        card["workplace_type"] = row.workplace_type
        card["apply_url"] = row.apply_url
        card["first_seen_at"] = row.first_seen_at.isoformat() if row.first_seen_at else None
    if user_status is not None:
        card["user_status"] = user_status
    if application_id is not None:
        card["application_id"] = application_id
    return card


# ============================================================
# PUBLIC / STUDENT JOB LISTINGS
# ============================================================


@router.get("/api/jobs")
def get_jobs(
    skip: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=100)] = 20,
    page: Annotated[int | None, Query(ge=1)] = None,
    page_size: Annotated[int | None, Query(ge=1, le=50)] = None,
    location: Annotated[str | None, Query(max_length=120)] = None,
    q: Annotated[str | None, Query(max_length=200)] = None,
    work_type: Annotated[str | None, Query(max_length=50)] = None,
    workplace: Annotated[str | None, Query(max_length=20)] = None,
    tier: Annotated[list[str] | None, Query()] = None,
    company_id: Annotated[int | None, Query(ge=1)] = None,
    skills: Annotated[str | None, Query(max_length=500)] = None,
    sort: str | None = "recent",
    db: Session = Depends(get_db),
    current_user=Depends(get_current_user_optional),
):
    """Unified active jobs board (internal and external) with server-side filters.

    ``skip``/``limit`` remain supported for older clients; ``page``/``page_size``
    drive the unified board. Every response is shaped once with optional student
    application status and lightweight company/tier facets.
    """
    now = utcnow()
    filters = list(active_job_criteria(now))

    if q:
        search_pattern = f"%{escape_like(q)}%"
        filters.append(
            or_(
                Job.title.ilike(search_pattern, escape="\\"),
                Job.description.ilike(search_pattern, escape="\\"),
                Employer.company_name.ilike(search_pattern, escape="\\"),
                cast(Job.required_skills, String).ilike(search_pattern, escape="\\"),
                cast(ExternalJobSource.locations, String).ilike(search_pattern, escape="\\"),
                Job.location_city.ilike(search_pattern, escape="\\"),
                Job.location_state.ilike(search_pattern, escape="\\"),
            )
        )

    if location:
        loc_pattern = f"%{escape_like(location)}%"
        filters.append(
            or_(
                Job.location_city.ilike(loc_pattern, escape="\\"),
                Job.location_state.ilike(loc_pattern, escape="\\"),
                cast(ExternalJobSource.locations, String).ilike(loc_pattern, escape="\\"),
            )
        )

    normalized_workplace = _normalize_workplace_filter(workplace)
    if work_type:
        filters.append(Job.work_type == work_type)
    if normalized_workplace:
        filters.append(Job.work_type == normalized_workplace)

    tier_values = _parse_tier_filters(tier)
    if tier_values:
        filters.append(Job.experience_tier.in_(tier_values))

    if company_id is not None:
        filters.append(Job.employer_id == company_id)

    if skills:
        skill_list = list(dict.fromkeys(s.strip().lower() for s in skills.split(",") if s.strip()))
        if len(skill_list) > MAX_SKILL_FILTERS:
            raise HTTPException(
                status_code=400,
                detail=f"At most {MAX_SKILL_FILTERS} skill filters are allowed",
            )
        for s in skill_list:
            filters.append(
                cast(Job.required_skills, String).ilike(f"%{escape_like(s)}%", escape="\\")
            )

    if page is not None or page_size is not None:
        effective_page = max(1, page or 1)
        effective_page_size = min(50, max(1, page_size or 20))
        offset = (effective_page - 1) * effective_page_size
        effective_limit = effective_page_size
    else:
        effective_limit = limit
        offset = skip
        effective_page = (skip // limit) + 1 if limit else 1
        effective_page_size = limit

    sort_orders = {
        "recent": desc(Job.created_at),
        "relevance": desc(Job.created_at),
        "title": Job.title.asc(),
    }
    order_clause = sort_orders.get(sort or "", sort_orders["recent"])

    needs_search_joins = bool(q or location)
    count_stmt = select(func.count()).select_from(Job)
    if needs_search_joins:
        count_stmt = count_stmt.outerjoin(Employer, Job.employer_id == Employer.id).outerjoin(
            ExternalJobSource, ExternalJobSource.job_id == Job.id
        )
    total_count = db.scalar(count_stmt.where(*filters)) or 0

    rows = db.execute(
        select(
            Job.id,
            Job.title,
            Employer.company_name.label("company_name"),
            Job.location_city,
            Job.location_state,
            Job.work_type,
            Job.min_experience_years,
            Job.min_cgpa,
            func.substr(Job.description, 1, DESCRIPTION_SQL_PREFIX_LEN).label("description_prefix"),
            Job.required_skills,
            Job.created_at,
            Job.expires_at,
            Job.source_type,
            Job.experience_tier,
            ExternalJobSource.apply_url,
            ExternalJobSource.locations,
            ExternalJobSource.workplace_type,
            ExternalJobSource.first_seen_at,
        )
        .outerjoin(Employer, Job.employer_id == Employer.id)
        .outerjoin(ExternalJobSource, ExternalJobSource.job_id == Job.id)
        .where(*filters)
        .order_by(order_clause, desc(Job.id))
        .offset(offset)
        .limit(effective_limit)
    ).all()

    app_by_job: dict[int, tuple[str | None, int | None]] = {}
    if current_user is not None and getattr(current_user, "role", None) == "student" and rows:
        job_ids = [row.id for row in rows]
        app_rows = db.execute(
            select(JobApplication.job_id, JobApplication.status, JobApplication.id).where(
                JobApplication.user_id == current_user.id,
                JobApplication.job_id.in_(job_ids),
            )
        ).all()
        app_by_job = {job_id: (status, app_id) for job_id, status, app_id in app_rows}

    jobs_list = [
        _job_card_dict(
            row,
            *app_by_job.get(row.id, (None, None)),
        )
        for row in rows
    ]

    response: dict[str, Any] = {
        "jobs": jobs_list,
        "total": total_count,
        "next_cursor": None,
        "page": effective_page,
        "page_size": effective_page_size,
    }
    if page is None and page_size is None:
        return response

    # Lightweight facets over the same search/location/workplace scope (not
    # narrowed by the company/tier facets themselves). Returned for the unified
    # page-based contract; legacy skip/limit callers keep the compact payload.
    facet_filters = list(active_job_criteria(now))
    if q:
        search_pattern = f"%{escape_like(q)}%"
        facet_filters.append(
            or_(
                Job.title.ilike(search_pattern, escape="\\"),
                Job.description.ilike(search_pattern, escape="\\"),
                Employer.company_name.ilike(search_pattern, escape="\\"),
                cast(Job.required_skills, String).ilike(search_pattern, escape="\\"),
                cast(ExternalJobSource.locations, String).ilike(search_pattern, escape="\\"),
            )
        )
    if location:
        loc_pattern = f"%{escape_like(location)}%"
        facet_filters.append(
            or_(
                Job.location_city.ilike(loc_pattern, escape="\\"),
                Job.location_state.ilike(loc_pattern, escape="\\"),
                cast(ExternalJobSource.locations, String).ilike(loc_pattern, escape="\\"),
            )
        )
    if work_type:
        facet_filters.append(Job.work_type == work_type)
    if normalized_workplace:
        facet_filters.append(Job.work_type == normalized_workplace)

    company_rows = db.execute(
        select(Job.employer_id, Employer.company_name, func.count(Job.id))
        .select_from(Job)
        .outerjoin(Employer, Job.employer_id == Employer.id)
        .outerjoin(ExternalJobSource, ExternalJobSource.job_id == Job.id)
        .where(*facet_filters)
        .group_by(Job.employer_id, Employer.company_name)
        .order_by(desc(func.count(Job.id)), Employer.company_name.asc())
        .limit(50)
    ).all()
    tier_rows = db.execute(
        select(Job.experience_tier, func.count(Job.id))
        .select_from(Job)
        .outerjoin(Employer, Job.employer_id == Employer.id)
        .outerjoin(ExternalJobSource, ExternalJobSource.job_id == Job.id)
        .where(*facet_filters)
        .group_by(Job.experience_tier)
    ).all()
    response["facets"] = {
        "companies": [
            {"id": employer_id, "name": name or "Unknown", "count": count}
            for employer_id, name, count in company_rows
        ],
        "experience_tiers": {tier_name: count for tier_name, count in tier_rows},
    }
    return response


def _get_job_detail_payload(job_id: int, db: Session, current_user) -> dict:
    now = utcnow()
    job = db.scalars(select(Job).where(Job.id == job_id)).first()
    if not job:
        raise HTTPException(status_code=404, detail=API_MESSAGES["JOB_NOT_FOUND"])
    employer = db.scalars(select(Employer).where(Employer.id == job.employer_id)).first()
    metadata = db.scalars(select(JobMetadata).where(JobMetadata.job_id == job_id)).first()
    external = db.scalars(
        select(ExternalJobSource).where(ExternalJobSource.job_id == job_id)
    ).first()
    is_external = getattr(job, "source_type", "internal") == "external"
    is_active = _job_active_now(job, external, now)

    application = None
    if current_user is not None and getattr(current_user, "role", None) == "student":
        applicant = latest_applicant_for_user(db, current_user.id)
        owner_filters = [JobApplication.user_id == current_user.id]
        if applicant is not None:
            owner_filters.append(JobApplication.applicant_id == applicant.id)
        application = db.scalars(
            select(JobApplication)
            .where(
                JobApplication.job_id == job_id,
                or_(*owner_filters),
            )
            .order_by(JobApplication.id.asc())
            .limit(1)
        ).first()

    # Public detail stays active-only. A student may still open an external
    # listing they have tracked after it closes so their history remains useful.
    if not is_active and not (is_external and application is not None):
        raise HTTPException(status_code=404, detail=API_MESSAGES["JOB_NOT_FOUND"])

    recommendation_state = None
    if current_user is not None and getattr(current_user, "role", None) == "student":
        applicant = latest_applicant_for_user(db, current_user.id)
        if applicant is not None:
            rec = db.scalars(
                select(JobRecommendation).where(
                    JobRecommendation.applicant_id == applicant.id,
                    JobRecommendation.job_id == job_id,
                )
            ).first()
            recommendation_state = {
                "is_saved": bool(rec.is_saved) if rec else False,
                "is_dismissed": (rec.status == "dismissed") if rec else False,
                "status": rec.status if rec else None,
            }

    app_payload = None
    if application is not None:
        app_payload = {
            "id": application.id,
            "application_id": application.id,
            "job_id": application.job_id,
            "status": application.status,
            "notes": application.notes,
            "clicked_at": application.clicked_at.isoformat() if application.clicked_at else None,
            "applied_at": application.applied_at.isoformat() if application.applied_at else None,
            "updated_at": application.updated_at.isoformat() if application.updated_at else None,
        }

    locations = (
        list(external.locations or [])
        if is_external and external is not None
        else [loc for loc in (job.location_city, job.location_state) if loc]
    )
    return {
        "job": {
            "id": job.id,
            "title": job.title,
            "company": employer.company_name if employer else "Unknown",
            "company_id": job.employer_id,
            "description": job.description,
            "description_html": external.description_html if is_external and external else None,
            "location_city": job.location_city,
            "location_state": job.location_state,
            "locations": locations,
            "work_type": job.work_type,
            "workplace_type": (
                external.workplace_type if is_external and external else job.work_type
            ),
            "min_experience_years": float(job.min_experience_years)
            if job.min_experience_years is not None
            else 0.0,  # type: ignore
            "min_cgpa": float(job.min_cgpa) if job.min_cgpa is not None else None,  # type: ignore
            "required_skills": job.required_skills,
            "optional_skills": job.optional_skills,
            "expires_at": job.expires_at.isoformat() if job.expires_at is not None else None,
            "source_type": getattr(job, "source_type", "internal") or "internal",
            "experience_tier": getattr(job, "experience_tier", None) or "unknown",
            "apply_url": external.apply_url if is_external and external else None,
            "department": external.department if is_external and external else None,
            "compensation_text": external.compensation_text if is_external and external else None,
            "first_seen_at": (
                external.first_seen_at.isoformat()
                if is_external and external and external.first_seen_at
                else (job.created_at.isoformat() if job.created_at else None)
            ),
            "posted_at": (
                external.posted_at.isoformat()
                if is_external and external and external.posted_at
                else None
            ),
            "is_active": is_active,
        },
        "employer": {
            "id": employer.id,
            "company_name": employer.company_name if employer else "Unknown",
            "website": employer.website if employer else None,
            "location_city": employer.location_city if employer else None,
            "location_state": employer.location_state if employer else None,
        }
        if employer
        else None,
        "metadata": {"tags": metadata.tags if metadata else []} if metadata else None,
        "recommendation_state": recommendation_state,
        "application": app_payload,
        "current_application": app_payload,
    }


@router.get("/api/job/{job_id}")
def get_job_details(
    job_id: int,
    db: Session = Depends(get_db),
    current_user=Depends(get_current_user_optional),
):
    """Get detailed job information (legacy singular path, kept for the SPA)."""
    return _get_job_detail_payload(job_id, db, current_user)


@router.get("/api/jobs/{job_id}")
def get_unified_job_details(
    job_id: int,
    db: Session = Depends(get_db),
    current_user=Depends(get_current_user_optional),
):
    """Unified job detail, including source, apply URL, active flag, and tracking."""
    return _get_job_detail_payload(job_id, db, current_user)


@router.post("/api/jobs/{job_id}/click")
def track_external_job_click(
    job_id: int,
    db: Session = Depends(get_db),
    current_user=Depends(require_role("student")),
):
    """Record an external apply click without downgrading an advanced status."""
    job = db.scalars(select(Job).where(Job.id == job_id)).first()
    if not job:
        raise HTTPException(status_code=404, detail=API_MESSAGES["JOB_NOT_FOUND"])
    if getattr(job, "source_type", "internal") != "external":
        raise HTTPException(status_code=400, detail="Click tracking is only for external jobs")
    external = db.scalars(
        select(ExternalJobSource).where(ExternalJobSource.job_id == job_id)
    ).first()
    if external is None or not _job_active_now(job, external, utcnow()):
        raise HTTPException(status_code=404, detail=API_MESSAGES["JOB_NOT_FOUND"])

    now = utcnow()
    application = db.scalars(
        select(JobApplication).where(
            JobApplication.user_id == current_user.id,
            JobApplication.job_id == job_id,
        )
    ).first()
    if application is None:
        applicant = latest_applicant_for_user(db, current_user.id)
        application = JobApplication(
            user_id=current_user.id,
            applicant_id=applicant.id if applicant is not None else None,
            job_id=job_id,
            status="in_progress",
            clicked_at=now,
            applied_at=None,
        )
        db.add(application)
        try:
            db.commit()
        except IntegrityError:
            # A concurrent click created the same account-scoped row; apply the
            # same non-downgrading update to the winner.
            db.rollback()
            application = db.scalars(
                select(JobApplication).where(
                    JobApplication.user_id == current_user.id,
                    JobApplication.job_id == job_id,
                )
            ).first()
            if application is None:
                raise
            if application.status in (None, "saved", "in_progress"):
                application.status = "in_progress"
            application.clicked_at = now
            application.updated_at = now
            db.commit()
    else:
        if application.status in (None, "saved", "in_progress"):
            application.status = "in_progress"
        # Applied/interviewing/offered/rejected/terminal statuses never downgrade.
        application.clicked_at = now
        application.updated_at = now
        db.commit()
    db.refresh(application)
    return {
        "apply_url": external.apply_url,
        "application": {
            "id": application.id,
            "application_id": application.id,
            "job_id": application.job_id,
            "status": application.status,
            "notes": application.notes,
            "clicked_at": application.clicked_at.isoformat() if application.clicked_at else None,
            "applied_at": application.applied_at.isoformat() if application.applied_at else None,
            "updated_at": application.updated_at.isoformat() if application.updated_at else None,
        },
    }
