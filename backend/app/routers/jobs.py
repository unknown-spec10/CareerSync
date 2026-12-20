# pyright: reportGeneralTypeIssues=false, reportOptionalMemberAccess=false, reportAttributeAccessIssue=false
"""API routes split out of the former monolithic app module (paths/methods unchanged)."""

import logging
import re
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy import String, and_, cast, desc, func, or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, joinedload

from ..api_deps import get_db
from ..auth import get_current_user_optional, require_role
from ..config import (
    API_MESSAGES,
)
from ..core.time import utcnow
from ..db import (
    Applicant,
    Employer,
    ExternalJobSource,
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
from ..services.job_alerts import MAX_SKILL_FILTERS, build_job_filter_clauses
from .deps import serialize_tracked_job_application

logger = logging.getLogger(__name__)

router = APIRouter()

DESCRIPTION_PREVIEW_MAX_CHARS = 300
DESCRIPTION_SQL_PREFIX_LEN = 450
MAX_SAVED_SEARCHES_PER_USER = 10
VALID_EXPERIENCE_TIERS = ("intern", "fresher", "early_career", "experienced", "unknown")


class _SavedSearchFieldsMixin:
    """Shared field validators for saved search create and update schemas."""

    @field_validator("name")
    @classmethod
    def _clean_name(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("Saved search name cannot be blank")
        return cleaned

    @field_validator("q", "location", "work_type", mode="before")
    @classmethod
    def _clean_optional_text(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = str(value).strip()
        return cleaned or None

    @field_validator("experience_tiers")
    @classmethod
    def _clean_experience_tiers(cls, value: list[str] | None) -> list[str] | None:
        if value is None:
            return None
        cleaned: list[str] = []
        for raw in value:
            tier = str(raw).strip().lower()
            if not tier:
                continue
            if tier not in VALID_EXPERIENCE_TIERS:
                raise ValueError(
                    f"Invalid experience tier '{tier}'. Must be one of: "
                    f"{', '.join(VALID_EXPERIENCE_TIERS)}"
                )
            if tier not in cleaned:
                cleaned.append(tier)
        return cleaned or None

    @field_validator("company_id", mode="before")
    @classmethod
    def _clean_company_id(cls, value: Any) -> Any:
        if value is None:
            return None
        if isinstance(value, str) and not value.strip():
            return None
        return value


class SavedSearchCreate(_SavedSearchFieldsMixin, BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str = Field(min_length=1, max_length=100)
    q: str | None = Field(default=None, max_length=200)
    location: str | None = Field(default=None, max_length=120)
    work_type: Literal["", "remote", "on-site", "hybrid"] | None = None
    experience_tiers: list[str] | None = None
    company_id: int | None = Field(default=None, ge=1)
    sort: Literal["relevance", "recent", "title"] | None = "recent"
    alerts_enabled: bool = True


class SavedSearchUpdate(_SavedSearchFieldsMixin, BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str | None = Field(default=None, min_length=1, max_length=100)
    q: str | None = Field(default=None, max_length=200)
    location: str | None = Field(default=None, max_length=120)
    work_type: Literal["", "remote", "on-site", "hybrid"] | None = None
    experience_tiers: list[str] | None = None
    company_id: int | None = Field(default=None, ge=1)
    sort: Literal["relevance", "recent", "title"] | None = None
    alerts_enabled: bool | None = None


def _serialize_saved_search(item: SavedSearch, *, company_name: str | None = None) -> dict:
    resolved_company_name = (
        company_name
        if company_name is not None
        else (item.company.company_name if item.company is not None else None)
    )
    return {
        "id": item.id,
        "name": item.name,
        "q": item.q or "",
        "location": item.location or "",
        "work_type": item.work_type or "",
        "experience_tiers": list(item.experience_tiers or []),
        "company_id": item.company_id,
        "company_name": resolved_company_name,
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


def _job_card_dict(
    row: Any,
    user_status: str | None,
    application_id: int | None,
    match_score: float | None = None,
    is_saved: bool | None = None,
) -> dict:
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
    if match_score is not None:
        card["match_score"] = float(match_score)
    if is_saved is not None:
        card["is_saved"] = bool(is_saved)
    return card


# ============================================================
# PUBLIC / STUDENT JOB LISTINGS
# ============================================================


@router.get("/api/jobs")
def get_jobs(
    db: Annotated[Session, Depends(get_db)],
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
    max_experience: float | None = None,
    max_cgpa: float | None = None,
    hide_applied: bool = False,
    sort: str | None = "recent",
    saved_only: Annotated[bool, Query()] = False,
    include_facets: Annotated[bool, Query()] = True,
    include_tier_facets: Annotated[bool, Query()] = True,
    current_user: Annotated[User | None, Depends(get_current_user_optional)] = None,
):
    """Unified active jobs board (internal and external) with server-side filters.

    ``skip``/``limit`` remain supported for older clients; ``page``/``page_size``
    drive the unified board. Every response is shaped once with optional student
    application status and lightweight company/tier facets.
    """
    now = utcnow()
    q = (q or "").strip() or None
    location = (location or "").strip() or None
    work_type = (work_type or "").strip() or None

    scope_filters: list[Any] = []
    if q:
        search_pattern = f"%{escape_like(q)}%"
        scope_filters.append(
            or_(
                *build_job_filter_clauses(q=q),
                cast(ExternalJobSource.locations, String).ilike(search_pattern, escape="\\"),
            )
        )

    if location:
        loc_pattern = f"%{escape_like(location)}%"
        scope_filters.append(
            or_(
                *build_job_filter_clauses(location=location),
                cast(ExternalJobSource.locations, String).ilike(loc_pattern, escape="\\"),
            )
        )

    normalized_workplace = _normalize_workplace_filter(workplace)
    if work_type:
        scope_filters.extend(build_job_filter_clauses(work_type=work_type))
    if normalized_workplace:
        scope_filters.append(Job.work_type == normalized_workplace)

    shared_filters = list(scope_filters)

    tier_values = _parse_tier_filters(tier)
    if tier_values or company_id is not None:
        shared_filters.extend(
            build_job_filter_clauses(experience_tiers=tier_values, company_id=company_id)
        )

    if skills:
        skill_list = list(dict.fromkeys(s.strip().lower() for s in skills.split(",") if s.strip()))
        if len(skill_list) > MAX_SKILL_FILTERS:
            raise HTTPException(
                status_code=400,
                detail=f"At most {MAX_SKILL_FILTERS} skill filters are allowed",
            )
        for s in skill_list:
            shared_filters.append(
                cast(Job.required_skills, String).ilike(f"%{escape_like(s)}%", escape="\\")
            )

    # 5. Eligibility filters (max experience & max CGPA)
    if max_experience is not None:
        shared_filters.append(
            or_(
                Job.min_experience_years.is_(None),
                Job.min_experience_years <= max_experience,
            )
        )

    if max_cgpa is not None:
        shared_filters.append(
            or_(
                Job.min_cgpa.is_(None),
                Job.min_cgpa <= max_cgpa,
            )
        )

    is_student = current_user is not None and getattr(current_user, "role", None) == "student"
    user_id = getattr(current_user, "id", None) if is_student else None
    applicant = latest_applicant_for_user(db, user_id) if user_id is not None else None

    # 6. Hide jobs the authenticated student has already applied to.
    # Applicant is always derived from the verified session user, never a query param.
    if hide_applied and is_student:
        owner_filters = []
        if user_id is not None:
            owner_filters.append(JobApplication.user_id == user_id)
        if applicant is not None:
            owner_filters.append(JobApplication.applicant_id == applicant.id)
        if owner_filters:
            applied_job_ids = select(JobApplication.job_id).where(
                or_(*owner_filters),
                ~JobApplication.status.in_(("saved", "in_progress", "withdrawn")),
            )
            shared_filters.append(~Job.id.in_(applied_job_ids))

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

    if saved_only and applicant is None:
        empty_response: dict[str, Any] = {
            "jobs": [],
            "total": 0,
            "next_cursor": None,
            "page": effective_page,
            "page_size": effective_page_size,
        }
        if include_facets and (page is not None or page_size is not None):
            empty_response["facets"] = {"companies": [], "experience_tiers": {}}
        return empty_response

    rec_join_cond = (
        and_(
            JobRecommendation.job_id == Job.id,
            JobRecommendation.applicant_id == applicant.id,
        )
        if applicant is not None
        else None
    )
    not_dismissed_clause = or_(
        JobRecommendation.id.is_(None),
        JobRecommendation.status.is_(None),
        JobRecommendation.status != "dismissed",
    )
    rec_filters: list[Any] = []
    if applicant is not None:
        rec_filters.append(not_dismissed_clause)
        if saved_only:
            rec_filters.append(JobRecommendation.is_saved.is_(True))

    if sort == "relevance" and applicant is not None:
        order_clauses = [
            JobRecommendation.score.is_(None).asc(),
            desc(JobRecommendation.score),
            desc(Job.created_at),
            desc(Job.id),
        ]
    elif sort == "title":
        order_clauses = [Job.title.asc(), desc(Job.id)]
    else:
        order_clauses = [desc(Job.created_at), desc(Job.id)]

    needs_search_joins = bool(q or location)
    count_filters = [
        *active_job_criteria(now, external_joined=needs_search_joins),
        *shared_filters,
        *rec_filters,
    ]
    count_stmt = select(func.count()).select_from(Job)
    if needs_search_joins:
        count_stmt = count_stmt.outerjoin(Employer, Job.employer_id == Employer.id).outerjoin(
            ExternalJobSource, ExternalJobSource.job_id == Job.id
        )
    if rec_join_cond is not None:
        count_stmt = count_stmt.outerjoin(JobRecommendation, rec_join_cond)
    total_count = db.scalar(count_stmt.where(*count_filters)) or 0

    select_columns = [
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
    ]
    if rec_join_cond is not None:
        select_columns.extend(
            [
                JobRecommendation.score.label("match_score"),
                JobRecommendation.is_saved.label("rec_is_saved"),
            ]
        )

    rows_stmt = (
        select(*select_columns)
        .outerjoin(Employer, Job.employer_id == Employer.id)
        .outerjoin(ExternalJobSource, ExternalJobSource.job_id == Job.id)
    )
    if rec_join_cond is not None:
        rows_stmt = rows_stmt.outerjoin(JobRecommendation, rec_join_cond)
    row_filters = [
        *active_job_criteria(now, external_joined=True),
        *shared_filters,
        *rec_filters,
    ]
    rows = db.execute(
        rows_stmt.where(*row_filters).order_by(*order_clauses).offset(offset).limit(effective_limit)
    ).all()

    app_by_job: dict[int, tuple[str | None, int | None]] = {}
    if is_student and rows:
        job_ids = [row.id for row in rows]
        owner_filters = [JobApplication.user_id == current_user.id]
        if applicant is not None:
            owner_filters.append(JobApplication.applicant_id == applicant.id)
        app_rows = db.execute(
            select(JobApplication.job_id, JobApplication.status, JobApplication.id).where(
                or_(*owner_filters),
                JobApplication.job_id.in_(job_ids),
            )
        ).all()
        app_by_job = {job_id: (status, app_id) for job_id, status, app_id in app_rows}

    jobs_list = [
        _job_card_dict(
            row,
            *app_by_job.get(row.id, (None, None)),
            match_score=getattr(row, "match_score", None) if applicant is not None else None,
            is_saved=bool(getattr(row, "rec_is_saved", False)) if applicant is not None else None,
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
    if not include_facets or (page is None and page_size is None):
        return response

    # Lightweight facets over the same search/location/work_type/workplace scope
    # (not narrowed by the company/tier facets themselves). Returned for the
    # unified page-based contract; legacy skip/limit callers and
    # include_facets=false requests skip facet GROUP BY queries and omit facets.
    facet_filters = [
        *active_job_criteria(now, external_joined=True),
        *scope_filters,
        *rec_filters,
    ]

    company_stmt = (
        select(Job.employer_id, Employer.company_name, func.count(Job.id))
        .select_from(Job)
        .outerjoin(Employer, Job.employer_id == Employer.id)
        .outerjoin(ExternalJobSource, ExternalJobSource.job_id == Job.id)
    )
    if rec_join_cond is not None:
        company_stmt = company_stmt.outerjoin(JobRecommendation, rec_join_cond)
    company_rows = db.execute(
        company_stmt.where(*facet_filters)
        .group_by(Job.employer_id, Employer.company_name)
        .order_by(desc(func.count(Job.id)), Employer.company_name.asc())
        .limit(50)
    ).all()

    experience_tiers: dict[str, int] = {}
    if include_tier_facets:
        tier_stmt = (
            select(Job.experience_tier, func.count(Job.id))
            .select_from(Job)
            .outerjoin(ExternalJobSource, ExternalJobSource.job_id == Job.id)
        )
        if needs_search_joins:
            tier_stmt = tier_stmt.outerjoin(Employer, Job.employer_id == Employer.id)
        if rec_join_cond is not None:
            tier_stmt = tier_stmt.outerjoin(JobRecommendation, rec_join_cond)
        tier_rows = db.execute(tier_stmt.where(*facet_filters).group_by(Job.experience_tier)).all()
        experience_tiers = {tier_name: count for tier_name, count in tier_rows}

    response["facets"] = {
        "companies": [
            {"id": employer_id, "name": name or "Unknown", "count": count}
            for employer_id, name, count in company_rows
        ],
        "experience_tiers": experience_tiers,
    }
    return response


def _get_job_detail_payload(job_id: int, db: Session, current_user) -> dict:
    now = utcnow()
    job_row = db.execute(
        select(Job, Employer, JobMetadata, ExternalJobSource)
        .outerjoin(Employer, Job.employer_id == Employer.id)
        .outerjoin(JobMetadata, JobMetadata.job_id == Job.id)
        .outerjoin(ExternalJobSource, ExternalJobSource.job_id == Job.id)
        .where(Job.id == job_id)
    ).first()
    if job_row is None:
        raise HTTPException(status_code=404, detail=API_MESSAGES["JOB_NOT_FOUND"])
    job, employer, metadata, external = job_row

    is_external = getattr(job, "source_type", "internal") == "external"
    is_active = _job_active_now(job, external, now)
    is_student = current_user is not None and getattr(current_user, "role", None) == "student"

    # Public detail stays active-only, and inactive internal jobs are never
    # accessible via detail even for students. Fail fast before student reads.
    if not is_active and (not is_student or not is_external):
        raise HTTPException(status_code=404, detail=API_MESSAGES["JOB_NOT_FOUND"])

    application = None
    recommendation_state = None
    if is_student:
        latest_applicant_sq = (
            select(Applicant.id)
            .where(Applicant.user_id == current_user.id)
            .order_by(Applicant.id.desc())
            .limit(1)
            .scalar_subquery()
        )
        latest_applicant_cte = select(latest_applicant_sq.label("applicant_id")).cte(
            "latest_applicant"
        )
        matching_application_id_sq = (
            select(JobApplication.id)
            .where(
                JobApplication.job_id == job_id,
                or_(
                    JobApplication.user_id == current_user.id,
                    JobApplication.applicant_id == latest_applicant_cte.c.applicant_id,
                ),
            )
            .order_by(JobApplication.id.asc())
            .limit(1)
            .correlate(latest_applicant_cte)
            .scalar_subquery()
        )
        student_ctx = (
            select(
                latest_applicant_cte.c.applicant_id,
                matching_application_id_sq.label("application_id"),
            )
            .select_from(latest_applicant_cte)
            .subquery("student_ctx")
        )
        student_row = db.execute(
            select(student_ctx.c.applicant_id, JobApplication, JobRecommendation)
            .select_from(student_ctx)
            .outerjoin(JobApplication, JobApplication.id == student_ctx.c.application_id)
            .outerjoin(
                JobRecommendation,
                and_(
                    JobRecommendation.applicant_id == student_ctx.c.applicant_id,
                    JobRecommendation.job_id == job_id,
                ),
            )
        ).first()
        applicant_id = None
        rec = None
        if student_row is not None:
            applicant_id, application, rec = student_row

        # A student may still open an external listing they have tracked after
        # it closes so their history remains useful.
        if not is_active and application is None:
            raise HTTPException(status_code=404, detail=API_MESSAGES["JOB_NOT_FOUND"])

        if applicant_id is not None:
            recommendation_state = {
                "is_saved": bool(rec.is_saved) if rec else False,
                "is_dismissed": (rec.status == "dismissed") if rec else False,
                "status": rec.status if rec else None,
            }

    app_payload = (
        serialize_tracked_job_application(application) if application is not None else None
    )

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
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User | None, Depends(get_current_user_optional)],
):
    """Get detailed job information (legacy singular path, kept for the SPA)."""
    return _get_job_detail_payload(job_id, db, current_user)


@router.get("/api/jobs/{job_id}")
def get_unified_job_details(
    job_id: int,
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User | None, Depends(get_current_user_optional)],
):
    """Unified job detail, including source, apply URL, active flag, and tracking."""
    return _get_job_detail_payload(job_id, db, current_user)


@router.post("/api/jobs/{job_id}/click")
def track_external_job_click(
    job_id: int,
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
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
        "application": serialize_tracked_job_application(application),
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
        .options(joinedload(SavedSearch.company))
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

    company_name: str | None = None
    if payload.company_id is not None:
        employer = db.scalars(select(Employer).where(Employer.id == payload.company_id)).first()
        if employer is None:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Selected company does not exist.",
            )
        company_name = employer.company_name

    now = utcnow()
    row = SavedSearch(
        user_id=current_user.id,
        name=payload.name,
        q=payload.q,
        location=payload.location,
        work_type=payload.work_type,
        experience_tiers=payload.experience_tiers,
        company_id=payload.company_id,
        sort=payload.sort or "recent",
        alerts_enabled=payload.alerts_enabled,
        created_at=now,
        updated_at=now,
    )
    db.add(row)
    db.commit()
    db.refresh(row)
    return {"saved_search": _serialize_saved_search(row, company_name=company_name)}


@router.patch("/api/student/saved-searches/{search_id}")
def update_saved_search(
    search_id: int,
    payload: SavedSearchUpdate,
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
):
    """Update a saved search's name, criteria, or alert subscription."""
    row = db.scalars(
        select(SavedSearch)
        .options(joinedload(SavedSearch.company))
        .where(SavedSearch.id == search_id)
    ).first()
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
    if "experience_tiers" in fields_set:
        row.experience_tiers = payload.experience_tiers
    if "company_id" in fields_set:
        if payload.company_id is not None:
            employer = db.scalars(select(Employer).where(Employer.id == payload.company_id)).first()
            if employer is None:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Selected company does not exist.",
                )
            row.company_id = payload.company_id
            row.company = employer
        else:
            row.company_id = None
            row.company = None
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
