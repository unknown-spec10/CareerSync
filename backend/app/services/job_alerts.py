"""Shared job-search filter predicates and post-approval job alert dispatch.

Both ``GET /api/jobs`` and post-approval saved-search matching call
:func:`build_job_filter_clauses` so alert matches stay in exact parity with
job-board search results.
"""

from __future__ import annotations

import logging
from collections import defaultdict
from collections.abc import Callable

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


def build_job_filter_clauses(
    *,
    q: str | None = None,
    location: str | None = None,
    work_type: str | None = None,
) -> list:
    """Build SQLAlchemy WHERE clauses matching ``GET /api/jobs`` semantics."""
    clauses: list = []

    q_clean = (q or "").strip()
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

    loc_clean = (location or "").strip()
    if loc_clean:
        loc_pattern = f"%{escape_like(loc_clean)}%"
        clauses.append(
            or_(
                Job.location_city.ilike(loc_pattern, escape="\\"),
                Job.location_state.ilike(loc_pattern, escape="\\"),
            )
        )

    wt_clean = (work_type or "").strip()
    if wt_clean:
        clauses.append(Job.work_type == wt_clean)

    return clauses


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
) -> int:
    """Create persisted in-app alerts for subscribed students whose saved searches match ``job_id``.

    Runs in a fresh session after job approval commits. Any error is logged and
    contained so notification failures never break or roll back job approval.
    """
    make_session = session_factory or SessionLocal
    db = make_session()
    try:
        now = utcnow()
        job = db.scalars(
            select(Job)
            .options(joinedload(Job.employer))
            .where(Job.id == job_id, *active_job_criteria(now))
        ).first()
        if job is None:
            return 0

        active_searches = db.scalars(
            select(SavedSearch)
            .where(SavedSearch.alerts_enabled.is_(True))
            .order_by(desc(SavedSearch.updated_at), desc(SavedSearch.id))
        ).all()
        if not active_searches:
            return 0

        # Group by distinct (q, location, work_type) so identical criteria across
        # students evaluate once against SQLAlchemy's exact GET /api/jobs predicates.
        by_criteria: dict[tuple[str, str, str], list[SavedSearch]] = defaultdict(list)
        for search in active_searches:
            key = (
                (search.q or "").strip(),
                (search.location or "").strip(),
                (search.work_type or "").strip(),
            )
            by_criteria[key].append(search)

        matched_by_user: dict[int, SavedSearch] = {}
        for (q, location, work_type), searches in by_criteria.items():
            clauses = build_job_filter_clauses(q=q, location=location, work_type=work_type)
            matched_id = db.scalar(
                select(Job.id).where(Job.id == job_id, *active_job_criteria(now), *clauses)
            )
            if matched_id is None:
                continue
            for search in searches:
                if search.user_id not in matched_by_user:
                    matched_by_user[search.user_id] = search

        if not matched_by_user:
            return 0

        existing_user_ids = set(
            db.scalars(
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
            db.add(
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
            db.commit()
        except IntegrityError:
            db.rollback()
            # Concurrent dispatch raced on (user_id, job_id); fall back to per-row insert.
            created = 0
            for user_id, search in matched_by_user.items():
                title, body = _format_alert_copy(job, company_name, search.name)
                try:
                    db.add(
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
                    db.commit()
                    created += 1
                except IntegrityError:
                    db.rollback()
        return created
    except Exception:
        db.rollback()
        logger.exception("Failed dispatching job alerts for job_id=%s", job_id)
        return 0
    finally:
        db.close()
