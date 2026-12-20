"""Shared job-search filter predicates and post-approval job alert dispatch.

Both ``GET /api/jobs`` and post-approval saved-search matching share
:func:`normalize_job_search_criteria` so :func:`build_job_filter_clauses`
(SQL) and :func:`job_matches_search_criteria` (in-memory) stay in exact parity.
"""

from __future__ import annotations

import json
import logging
from collections import defaultdict
from collections.abc import Callable, Iterable

from sqlalchemy import String, and_, cast, desc, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, joinedload

from ..core.time import utcnow
from ..db import (
    Employer,
    Job,
    JobAlertNotification,
    SavedSearch,
    SessionLocal,
    active_job_criteria,
)
from ..db.helpers import escape_like

logger = logging.getLogger(__name__)

MAX_SKILL_FILTERS = 10


def _parse_skill_tokens(q: str) -> list[str]:
    """Split a comma-separated query into deduplicated lowercase skill tokens, capped at MAX_SKILL_FILTERS."""
    tokens = list(dict.fromkeys(token.strip().lower() for token in q.split(",") if token.strip()))
    return tokens[:MAX_SKILL_FILTERS]


def normalize_job_search_criteria(
    *,
    q: str | None = None,
    location: str | None = None,
    work_type: str | None = None,
    experience_tiers: Iterable[str] | None = None,
    company_id: int | None = None,
) -> tuple[str, str, str, tuple[str, ...], int | None]:
    """Normalize saved-search / ``GET /api/jobs`` filter values."""
    tiers_clean = tuple(
        sorted(
            {str(tier).strip().lower() for tier in (experience_tiers or ()) if str(tier).strip()}
        )
    )
    company_id_clean = int(company_id) if company_id is not None else None
    return (
        (q or "").strip(),
        (location or "").strip(),
        (work_type or "").strip(),
        tiers_clean,
        company_id_clean,
    )


def build_job_filter_clauses(
    *,
    q: str | None = None,
    location: str | None = None,
    work_type: str | None = None,
    experience_tiers: Iterable[str] | None = None,
    company_id: int | None = None,
) -> list:
    """Build SQLAlchemy WHERE clauses matching ``GET /api/jobs`` semantics."""
    clauses: list = []
    q_clean, loc_clean, wt_clean, tiers_clean, company_id_clean = normalize_job_search_criteria(
        q=q,
        location=location,
        work_type=work_type,
        experience_tiers=experience_tiers,
        company_id=company_id,
    )

    if q_clean:
        search_pattern = f"%{escape_like(q_clean)}%"
        substring_clause = or_(
            Job.title.ilike(search_pattern, escape="\\"),
            Job.description.ilike(search_pattern, escape="\\"),
            Job.employer.has(Employer.company_name.ilike(search_pattern, escape="\\")),
            cast(Job.required_skills, String).ilike(search_pattern, escape="\\"),
        )
        skill_tokens = _parse_skill_tokens(q_clean) if "," in q_clean else []
        if skill_tokens:
            skills_clause = and_(
                *(
                    cast(Job.required_skills, String).ilike(f"%{escape_like(token)}%", escape="\\")
                    for token in skill_tokens
                )
            )
            clauses.append(or_(substring_clause, skills_clause))
        else:
            clauses.append(substring_clause)

    if loc_clean:
        loc_pattern = f"%{escape_like(loc_clean)}%"
        clauses.append(
            or_(
                Job.location_city.ilike(loc_pattern, escape="\\"),
                Job.location_state.ilike(loc_pattern, escape="\\"),
            )
        )

    if wt_clean:
        clauses.append(Job.work_type == wt_clean)

    if tiers_clean:
        clauses.append(Job.experience_tier.in_(tiers_clean))

    if company_id_clean is not None:
        clauses.append(Job.employer_id == company_id_clean)

    return clauses


def job_matches_search_criteria(
    job: Job,
    *,
    q: str | None = None,
    location: str | None = None,
    work_type: str | None = None,
    experience_tiers: Iterable[str] | None = None,
    company_id: int | None = None,
) -> bool:
    """Evaluate a loaded ``Job`` (with ``employer``) against ``GET /api/jobs`` criteria in memory.

    Preserves exact parity with :func:`build_job_filter_clauses`:
    - ``q``: case-insensitive literal substring match on ``Job.title``, ``Job.description``,
      ``Employer.company_name``, or JSON-serialized ``Job.required_skills``; a
      comma-separated query also matches when every parsed skill token appears in the
      serialized required-skills text.
    - ``location``: case-insensitive literal substring match on ``Job.location_city`` or
      ``Job.location_state``.
    - ``work_type``: exact equality match on ``Job.work_type``.
    - ``experience_tiers``: exact membership match on ``Job.experience_tier``.
    - ``company_id``: exact equality match on ``Job.employer_id``.
    """
    q_clean, loc_clean, wt_clean, tiers_clean, company_id_clean = normalize_job_search_criteria(
        q=q,
        location=location,
        work_type=work_type,
        experience_tiers=experience_tiers,
        company_id=company_id,
    )

    if wt_clean and job.work_type != wt_clean:
        return False

    if company_id_clean is not None and job.employer_id != company_id_clean:
        return False

    if tiers_clean:
        job_tier = (getattr(job, "experience_tier", None) or "").strip().lower()
        if job_tier not in tiers_clean:
            return False

    if loc_clean:
        loc_lower = loc_clean.lower()
        city_match = job.location_city is not None and loc_lower in job.location_city.lower()
        state_match = job.location_state is not None and loc_lower in job.location_state.lower()
        if not (city_match or state_match):
            return False

    if q_clean:
        q_lower = q_clean.lower()
        company_name = job.employer.company_name if job.employer is not None else None
        skills_text = (
            json.dumps(job.required_skills, default=str)
            if job.required_skills is not None
            else None
        )
        candidates = (job.title, job.description, company_name, skills_text)
        substring_match = any(text is not None and q_lower in text.lower() for text in candidates)
        if not substring_match:
            skill_tokens = _parse_skill_tokens(q_clean) if "," in q_clean else []
            if not (
                skill_tokens
                and skills_text is not None
                and all(token in skills_text.lower() for token in skill_tokens)
            ):
                return False

    return True


def _format_alert_copy(job: Job, company_name: str, search_name: str) -> tuple[str, str]:
    job_title = (job.title or "New role").strip()
    title = f"New match: {job_title}"[:255]
    parts = [company_name]
    loc = ", ".join(p for p in (job.location_city, job.location_state) if p)
    if loc:
        parts.append(loc)
    if job.work_type:
        parts.append(job.work_type)
    summary = " · ".join(parts)
    body = f'{summary} — matches "{search_name}"'
    return title, body


def dispatch_job_alerts_for_approved_job(
    job_id: int,
    session_factory: Callable[[], Session] | None = None,
    *,
    db: Session | None = None,
) -> int:
    """Create persisted in-app alerts for subscribed students whose saved searches match ``job_id``.

    When ``db`` is provided, reuses the caller's session (after approval has committed)
    without checking out a second pooled connection. Otherwise opens and closes a session
    from ``session_factory`` (or :data:`SessionLocal`). Any error is logged, rolled back,
    and contained so notification failures never break or roll back job approval.
    """
    owns_session = db is None
    session = (session_factory or SessionLocal)() if owns_session else db
    assert session is not None
    try:
        now = utcnow()
        job = session.scalars(
            select(Job)
            .options(joinedload(Job.employer))
            .where(Job.id == job_id, *active_job_criteria(now))
        ).first()
        if job is None:
            return 0

        active_searches = session.scalars(
            select(SavedSearch)
            .where(SavedSearch.alerts_enabled.is_(True))
            .order_by(desc(SavedSearch.updated_at), desc(SavedSearch.id))
        ).all()
        if not active_searches:
            return 0

        # Group by distinct normalized (q, location, work_type, experience_tiers, company_id)
        # so identical criteria across students evaluate once in memory against the loaded Job.
        by_criteria: dict[tuple[str, str, str, tuple[str, ...], int | None], list[SavedSearch]] = (
            defaultdict(list)
        )
        for search in active_searches:
            key = normalize_job_search_criteria(
                q=search.q,
                location=search.location,
                work_type=search.work_type,
                experience_tiers=search.experience_tiers,
                company_id=search.company_id,
            )
            by_criteria[key].append(search)

        matched_by_user: dict[int, SavedSearch] = {}
        for (q, location, work_type, experience_tiers, company_id), searches in by_criteria.items():
            if not job_matches_search_criteria(
                job,
                q=q,
                location=location,
                work_type=work_type,
                experience_tiers=experience_tiers,
                company_id=company_id,
            ):
                continue
            for search in searches:
                if search.user_id not in matched_by_user:
                    matched_by_user[search.user_id] = search

        if not matched_by_user:
            return 0

        existing_user_ids = set(
            session.scalars(
                select(JobAlertNotification.user_id).where(
                    JobAlertNotification.job_id == job_id,
                    JobAlertNotification.user_id.in_(list(matched_by_user.keys())),
                )
            ).all()
        )

        company_name = (job.employer.company_name if job.employer else None) or "Unknown"
        created = 0
        for user_id, search in matched_by_user.items():
            if user_id in existing_user_ids:
                continue
            title, body = _format_alert_copy(job, company_name, search.name)
            session.add(
                JobAlertNotification(
                    user_id=user_id,
                    job_id=job_id,
                    saved_search_id=search.id,
                    title=title,
                    body=body,
                    is_read=False,
                    created_at=now,
                )
            )
            created += 1

        if created == 0:
            return 0

        try:
            session.commit()
        except IntegrityError:
            session.rollback()
            # Concurrent dispatch raced on (user_id, job_id); fall back to per-row insert.
            created = 0
            for user_id, search in matched_by_user.items():
                title, body = _format_alert_copy(job, company_name, search.name)
                try:
                    session.add(
                        JobAlertNotification(
                            user_id=user_id,
                            job_id=job_id,
                            saved_search_id=search.id,
                            title=title,
                            body=body,
                            is_read=False,
                            created_at=now,
                        )
                    )
                    session.commit()
                    created += 1
                except IntegrityError:
                    session.rollback()
        return created
    except Exception:
        session.rollback()
        logger.exception("Failed dispatching job alerts for job_id=%s", job_id)
        return 0
    finally:
        if owns_session:
            session.close()
