# pyright: reportGeneralTypeIssues=false, reportOptionalMemberAccess=false, reportAttributeAccessIssue=false
"""API routes split out of the former monolithic app module (paths/methods unchanged)."""

import logging
import re
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy import String, cast, desc, func, or_, select, update
from sqlalchemy.orm import Session

from ..api_deps import get_db
from ..auth import get_current_user_optional, require_role
from ..config import (
    API_MESSAGES,
)
from ..core.time import utcnow
from ..db import (
    Employer,
    Job,
    JobAlertNotification,
    JobApplication,
    JobMetadata,
    JobRecommendation,
    SavedSearch,
    User,
    active_job_criteria,
)
from ..db.helpers import escape_like, latest_applicant_for_user
from ..services.job_alerts import build_job_filter_clauses

logger = logging.getLogger(__name__)

router = APIRouter()

DESCRIPTION_PREVIEW_MAX_CHARS = 300
DESCRIPTION_SQL_PREFIX_LEN = 450
MAX_SKILL_FILTERS = 10
MAX_SAVED_SEARCHES_PER_USER = 10


class SavedSearchCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str = Field(min_length=1, max_length=100)
    q: str | None = Field(default=None, max_length=200)
    location: str | None = Field(default=None, max_length=120)
    work_type: Literal["", "remote", "on-site", "hybrid"] | None = None
    sort: Literal["relevance", "recent", "title"] | None = "recent"
    alerts_enabled: bool = True

    @field_validator("name")
    @classmethod
    def _clean_name(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("Saved search name cannot be blank")
        return cleaned

    @field_validator("q", "location", mode="before")
    @classmethod
    def _clean_optional_text(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = str(value).strip()
        return cleaned or None

    @field_validator("work_type", mode="before")
    @classmethod
    def _clean_work_type(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = str(value).strip()
        return cleaned or None


class SavedSearchUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str | None = Field(default=None, min_length=1, max_length=100)
    q: str | None = Field(default=None, max_length=200)
    location: str | None = Field(default=None, max_length=120)
    work_type: Literal["", "remote", "on-site", "hybrid"] | None = None
    sort: Literal["relevance", "recent", "title"] | None = None
    alerts_enabled: bool | None = None

    @field_validator("name")
    @classmethod
    def _clean_name(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("Saved search name cannot be blank")
        return cleaned

    @field_validator("q", "location", mode="before")
    @classmethod
    def _clean_optional_text(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = str(value).strip()
        return cleaned or None

    @field_validator("work_type", mode="before")
    @classmethod
    def _clean_work_type(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = str(value).strip()
        return cleaned or None


def _serialize_saved_search(item: SavedSearch) -> dict:
    return {
        "id": item.id,
        "name": item.name,
        "q": item.q or "",
        "location": item.location or "",
        "work_type": item.work_type or "",
        "sort": item.sort or "recent",
        "alerts_enabled": bool(item.alerts_enabled),
        "created_at": item.created_at.isoformat() if item.created_at else None,
        "updated_at": item.updated_at.isoformat() if item.updated_at else None,
    }


def _serialize_job_alert(item: JobAlertNotification) -> dict:
    return {
        "id": item.id,
        "job_id": item.job_id,
        "saved_search_id": item.saved_search_id,
        "title": item.title,
        "body": item.body,
        "is_read": bool(item.is_read),
        "created_at": item.created_at.isoformat() if item.created_at else None,
        "read_at": item.read_at.isoformat() if item.read_at else None,
    }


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


# ============================================================
# EMPLOYER JOB POSTING ENDPOINTS
# ============================================================

# ============================================================
# ADMIN APPROVAL ENDPOINTS
# ============================================================


@router.get("/api/jobs")
def get_jobs(
    db: Annotated[Session, Depends(get_db)],
    skip: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=100)] = 20,
    location: Annotated[str | None, Query(max_length=120)] = None,
    q: Annotated[str | None, Query(max_length=200)] = None,
    work_type: Annotated[str | None, Query(max_length=50)] = None,
    skills: Annotated[str | None, Query(max_length=500)] = None,
    max_experience: float | None = None,
    max_cgpa: float | None = None,
    hide_applied: bool = False,
    sort: str | None = "recent",
    current_user: Annotated[User | None, Depends(get_current_user_optional)] = None,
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
    now = utcnow()
    filters = list(active_job_criteria(now))

    # 1-3. Shared keyword, location, and work-type filters (also used by
    # post-approval saved-search alert matching for exact parity).
    filters.extend(build_job_filter_clauses(q=q, location=location, work_type=work_type))

    # 4. Skills filter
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

    # 5. Eligibility filters (max experience & max CGPA)
    if max_experience is not None:
        filters.append(
            or_(
                Job.min_experience_years.is_(None),
                Job.min_experience_years <= max_experience,
            )
        )

    if max_cgpa is not None:
        filters.append(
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
            applied_job_ids = select(JobApplication.job_id).where(
                JobApplication.applicant_id == applicant.id
            )
            filters.append(~Job.id.in_(applied_job_ids))

    # 7. Sorting. `relevance` keeps the applied ranking order: the public list has no
    # persisted relevance score, so it and `recent` both order newest-first. An unknown
    # value (including the retired `popular`) is the documented default, `recent`.
    sort_orders = {
        "recent": desc(Job.created_at),
        "relevance": desc(Job.created_at),
        "title": Job.title.asc(),
    }
    order_clause = sort_orders.get(sort or "", sort_orders["recent"])

    # Decoupled COUNT(*) avoids joining `employers` when `q` is absent and
    # strips any ORDER BY so the count never sorts.
    total_count = db.scalar(select(func.count()).select_from(Job).where(*filters)) or 0

    # Explicit column projection: select only the fields rendered by JobCard,
    # Employer.company_name via outer join, and a bounded SQL prefix of description.
    results = db.execute(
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
        )
        .outerjoin(Employer, Job.employer_id == Employer.id)
        .where(*filters)
        .order_by(order_clause)
        .offset(skip)
        .limit(limit)
    ).all()

    jobs_list = []
    for row in results:
        jobs_list.append(
            {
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
            }
        )

    return {"jobs": jobs_list, "total": total_count, "next_cursor": None}


@router.get("/api/job/{job_id}")
def get_job_details(
    job_id: int,
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User | None, Depends(get_current_user_optional)],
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
    job = db.scalars(select(Job).where(Job.id == job_id, *active_job_criteria(utcnow()))).first()
    if not job:
        raise HTTPException(status_code=404, detail=API_MESSAGES["JOB_NOT_FOUND"])

    employer = db.scalars(select(Employer).where(Employer.id == job.employer_id)).first()
    metadata = db.scalars(select(JobMetadata).where(JobMetadata.job_id == job_id)).first()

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


# ============================================================
# STUDENT SAVED SEARCHES & JOB ALERTS
# ============================================================


@router.get("/api/student/saved-searches")
def list_saved_searches(
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
):
    """List the authenticated student's saved job searches."""
    rows = db.scalars(
        select(SavedSearch)
        .where(SavedSearch.user_id == current_user.id)
        .order_by(desc(SavedSearch.updated_at), desc(SavedSearch.id))
    ).all()
    return {
        "saved_searches": [_serialize_saved_search(row) for row in rows],
        "limit": MAX_SAVED_SEARCHES_PER_USER,
    }


@router.post("/api/student/saved-searches", status_code=status.HTTP_201_CREATED)
def create_saved_search(
    payload: SavedSearchCreate,
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
):
    """Create a named saved job search for the authenticated student."""
    existing_count = (
        db.scalar(
            select(func.count())
            .select_from(SavedSearch)
            .where(SavedSearch.user_id == current_user.id)
        )
        or 0
    )
    if existing_count >= MAX_SAVED_SEARCHES_PER_USER:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=(
                f"You can save at most {MAX_SAVED_SEARCHES_PER_USER} searches. "
                "Delete an existing search to add a new one."
            ),
        )

    now = utcnow()
    row = SavedSearch(
        user_id=current_user.id,
        name=payload.name,
        q=payload.q,
        location=payload.location,
        work_type=payload.work_type,
        sort=payload.sort or "recent",
        alerts_enabled=payload.alerts_enabled,
        created_at=now,
        updated_at=now,
    )
    db.add(row)
    db.commit()
    db.refresh(row)
    return {"saved_search": _serialize_saved_search(row)}


@router.patch("/api/student/saved-searches/{search_id}")
def update_saved_search(
    search_id: int,
    payload: SavedSearchUpdate,
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
):
    """Update a saved search's name, criteria, or alert subscription."""
    row = db.scalars(select(SavedSearch).where(SavedSearch.id == search_id)).first()
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Saved search not found")
    if row.user_id != current_user.id:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Forbidden")

    fields_set = payload.model_fields_set
    if "name" in fields_set and payload.name is not None:
        row.name = payload.name
    if "q" in fields_set:
        row.q = payload.q
    if "location" in fields_set:
        row.location = payload.location
    if "work_type" in fields_set:
        row.work_type = payload.work_type
    if "sort" in fields_set and payload.sort is not None:
        row.sort = payload.sort
    if "alerts_enabled" in fields_set and payload.alerts_enabled is not None:
        row.alerts_enabled = payload.alerts_enabled
    row.updated_at = utcnow()

    db.commit()
    db.refresh(row)
    return {"saved_search": _serialize_saved_search(row)}


@router.delete("/api/student/saved-searches/{search_id}")
def delete_saved_search(
    search_id: int,
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
):
    """Delete a student's saved search."""
    row = db.scalars(select(SavedSearch).where(SavedSearch.id == search_id)).first()
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Saved search not found")
    if row.user_id != current_user.id:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Forbidden")

    db.delete(row)
    db.commit()
    return {"deleted": True, "id": search_id}


@router.get("/api/student/notifications")
def list_student_notifications(
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
    limit: Annotated[int, Query(ge=1, le=50)] = 20,
    unread_only: Annotated[bool, Query()] = False,
):
    """Return persisted in-app job alert notifications for the authenticated student."""
    filters = [JobAlertNotification.user_id == current_user.id]
    if unread_only:
        filters.append(JobAlertNotification.is_read.is_(False))

    rows = db.scalars(
        select(JobAlertNotification)
        .where(*filters)
        .order_by(desc(JobAlertNotification.created_at), desc(JobAlertNotification.id))
        .limit(limit)
    ).all()

    unread_count = (
        db.scalar(
            select(func.count())
            .select_from(JobAlertNotification)
            .where(
                JobAlertNotification.user_id == current_user.id,
                JobAlertNotification.is_read.is_(False),
            )
        )
        or 0
    )

    return {
        "notifications": [_serialize_job_alert(row) for row in rows],
        "unread_count": unread_count,
    }


@router.post("/api/student/notifications/{notification_id}/read")
def mark_student_notification_read(
    notification_id: int,
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
):
    """Mark a single student job alert notification as read."""
    row = db.scalars(
        select(JobAlertNotification).where(JobAlertNotification.id == notification_id)
    ).first()
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Notification not found")
    if row.user_id != current_user.id:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Forbidden")

    if not row.is_read:
        row.is_read = True
        row.read_at = utcnow()
        db.commit()
        db.refresh(row)

    return _serialize_job_alert(row)


@router.post("/api/student/notifications/read-all")
def mark_all_student_notifications_read(
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
):
    """Mark all unread job alert notifications for the authenticated student as read."""
    now = utcnow()
    result = db.execute(
        update(JobAlertNotification)
        .where(
            JobAlertNotification.user_id == current_user.id,
            JobAlertNotification.is_read.is_(False),
        )
        .values(is_read=True, read_at=now)
    )
    db.commit()
    return {"updated": int(result.rowcount or 0)}
