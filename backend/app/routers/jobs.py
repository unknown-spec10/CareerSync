# pyright: reportGeneralTypeIssues=false, reportOptionalMemberAccess=false, reportAttributeAccessIssue=false
"""API routes split out of the former monolithic app module (paths/methods unchanged)."""

import logging
import re
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import String, cast, desc, func, or_, select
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
from ..db.helpers import escape_like, latest_applicant_for_user

logger = logging.getLogger(__name__)

router = APIRouter()

DESCRIPTION_PREVIEW_MAX_CHARS = 300
DESCRIPTION_SQL_PREFIX_LEN = 450
MAX_SKILL_FILTERS = 10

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
    skip: int = Query(0, ge=0),
    limit: int = Query(20, ge=1, le=100),
    location: Annotated[str | None, Query(max_length=120)] = None,
    q: Annotated[str | None, Query(max_length=200)] = None,
    work_type: Annotated[str | None, Query(max_length=50)] = None,
    skills: Annotated[str | None, Query(max_length=500)] = None,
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
    now = utcnow()
    filters = list(active_job_criteria(now))

    # 1. Full-text search. The merged frontend keyword covers the former
    # `q` field (title/description/company) AND the former `skills` field
    # (required_skills) with UNION semantics: a keyword matches when EITHER
    # the old title/desc/company check OR the old skills check would have
    # matched, so required_skills is part of this OR clause and the frontend
    # sends only `q` (no separate `skills` param).
    if q:
        search_pattern = f"%{escape_like(q)}%"
        filters.append(
            or_(
                Job.title.ilike(search_pattern, escape="\\"),
                Job.description.ilike(search_pattern, escape="\\"),
                Job.employer.has(Employer.company_name.ilike(search_pattern, escape="\\")),
                cast(Job.required_skills, String).ilike(search_pattern, escape="\\"),
            )
        )

    # 2. Location filter
    if location:
        loc_pattern = f"%{escape_like(location)}%"
        filters.append(
            or_(
                Job.location_city.ilike(loc_pattern, escape="\\"),
                Job.location_state.ilike(loc_pattern, escape="\\"),
            )
        )

    # 3. Work Type filter
    if work_type:
        filters.append(Job.work_type == work_type)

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
