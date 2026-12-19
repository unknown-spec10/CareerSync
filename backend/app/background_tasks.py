"""Background task processing using FastAPI BackgroundTasks.

This module provides utilities for running long-running tasks asynchronously
without blocking the API response.
"""

import logging
from collections.abc import Callable
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from .config import settings
from .core.time import utcnow
from .db import SessionLocal

logger = logging.getLogger(__name__)


class BackgroundTaskRunner:
    """Handles background task execution with error handling and logging."""

    @staticmethod
    def log_task_start(task_name: str, details: dict[str, Any] | None = None):
        """Log the start of a background task."""
        logger.info(f"Background task started: {task_name}", extra={"details": details or {}})

    @staticmethod
    def log_task_complete(task_name: str, details: dict[str, Any] | None = None):
        """Log successful completion of a background task."""
        logger.info(f"Background task completed: {task_name}", extra={"details": details or {}})

    @staticmethod
    def log_task_error(task_name: str, error: Exception, details: dict[str, Any] | None = None):
        """Log background task error."""
        logger.error(
            f"Background task failed: {task_name} - {error}", extra={"details": details or {}}
        )


def _sync_new_skills_to_db(added: dict[str, dict]) -> int:
    """
    Persist newly discovered skills (from append_new_skills) directly to canonical_skills.
    Skips skills already present (by display_name) and returns the count inserted.
    """
    from .db import CanonicalSkill

    if not added:
        return 0

    demand_to_score = {
        "very_high": 1.0,
        "high": 0.8,
        "medium": 0.6,
        "low": 0.3,
        "very_low": 0.1,
        "unknown": 0.0,
    }

    db = SessionLocal()
    inserted = 0
    try:
        for skill_key, meta in added.items():
            display_name = meta.get("display_name", skill_key)
            demand_level = str(meta.get("market_demand", "unknown")).lower()

            existing = db.scalars(
                select(CanonicalSkill).where(CanonicalSkill.name == display_name)
            ).first()

            if not existing:
                db.add(
                    CanonicalSkill(
                        name=display_name,
                        category=meta.get("category", "other"),
                        aliases=[skill_key] if skill_key.lower() != display_name.lower() else [],
                        demand_level=demand_level,
                        market_score=demand_to_score.get(demand_level, 0.0),
                    )
                )
                inserted += 1

        db.commit()
        logger.info("_sync_new_skills_to_db: inserted %d new canonical skills", inserted)
    except Exception as e:
        logger.error("_sync_new_skills_to_db failed: %s", e)
        db.rollback()
    finally:
        db.close()

    return inserted


def expand_unrecognized_skills(unrecognized: list[str]) -> None:
    """
    For skills that failed both fuzzy (Pass 1) and semantic (Pass 2) normalization,
    this function:
      1. Calls SkillTaxonomyBuilder.append_new_skills() to search Google for market
         relevance and classify each new skill.
      2. Writes the results to the taxonomy JSON files (for persistence).
      3. Syncs the newly discovered skills into the canonical_skills DB table so
         future resumes can match against them immediately.

    Called synchronously by the offline curation job
    ``backend/scripts/expand_unrecognized_skills.py`` — never from a request or a
    daemon thread: Cloud Run throttles CPU to ~0 once the response is sent, so
    post-response work is frozen mid-flight (D3 in docs/architecture/serverless-decisions.md).
    Safe to skip if Google API keys are not configured — skills are still persisted
    to the JSON taxonomy with zero relevance score (better than nothing).
    """
    if not unrecognized:
        return

    BackgroundTaskRunner.log_task_start(
        "expand_unrecognized_skills",
        {"count": len(unrecognized), "skills": unrecognized[:10]},
    )

    try:
        from .tasks.skill_taxonomy import SkillTaxonomyBuilder

        builder = SkillTaxonomyBuilder()

        if not builder.api_key or not builder.search_engine_id:
            logger.warning(
                "expand_unrecognized_skills: GOOGLE_API_KEY or GOOGLE_SEARCH_ENGINE_ID "
                "not configured — skills will be added to taxonomy with zero relevance score."
            )

        added = builder.append_new_skills(
            new_skills=unrecognized,
            mapping_path=settings.SKILL_TAXONOMY_PATH,
            metadata_path=settings.SKILL_TAXONOMY_METADATA_PATH,
        )

        if added:
            inserted = _sync_new_skills_to_db(added)
            BackgroundTaskRunner.log_task_complete(
                "expand_unrecognized_skills",
                {"taxonomy_added": len(added), "db_inserted": inserted},
            )
        else:
            logger.info(
                "expand_unrecognized_skills: all %d skills already in taxonomy",
                len(unrecognized),
            )

    except Exception as e:
        BackgroundTaskRunner.log_task_error("expand_unrecognized_skills", e)


def _run_db_maintenance_task(
    task_name: str,
    count_key: str,
    work: Callable[[Session], int],
) -> int:
    """Run a best-effort DB maintenance task with standard logging and session lifecycle."""
    BackgroundTaskRunner.log_task_start(task_name)

    db = SessionLocal()
    try:
        count = work(db)
        BackgroundTaskRunner.log_task_complete(task_name, {count_key: count})
        return count
    except Exception as e:
        BackgroundTaskRunner.log_task_error(task_name, e)
        db.rollback()
        return 0
    finally:
        db.close()


def cleanup_expired_jobs_async() -> int:
    """
    Mark approved jobs whose expires_at has passed as 'expired'.

    Public listings already filter on ``expires_at > now``, so this sweep is a
    consistency measure: it transitions jobs out of the active set explicitly.
    Safe to run repeatedly (idempotent). The application lifespan calls this
    once at startup from ``backend/app/main.py``; there is no admin sweep route.
    """
    from sqlalchemy import update

    from .db import Job

    def _expire(db: Session) -> int:
        now = utcnow()
        result = db.execute(
            update(Job)
            .where(
                Job.status == "approved",
                Job.expires_at.isnot(None),
                Job.expires_at <= now,
            )
            .values(status="expired")
        )
        db.commit()
        return result.rowcount or 0

    return _run_db_maintenance_task("cleanup_expired_jobs", "expired_count", _expire)


def normalize_learning_path_bookkeeping() -> int:
    """Move JSON-era soft-delete bookkeeping onto the ``learning_paths`` columns.

    ``is_deleted``/``deleted_at`` used to live inside ``skill_gaps``; the model and the
    API now read the columns. The rewrite is idempotent and runs before the retention
    purge, which can only compute a trash window from ``deleted_at``. Best effort: a
    failure is logged and returns 0 rather than failing startup.
    """
    from .learning.paths import normalize_legacy_bookkeeping

    return _run_db_maintenance_task(
        "normalize_learning_path_bookkeeping",
        "normalized_count",
        normalize_legacy_bookkeeping,
    )


def purge_expired_learning_paths_async() -> int:
    """Hard-delete learning paths whose 30-day soft-delete window has elapsed.

    Reads no longer perform this write, so the startup lifespan owns it. Best effort:
    a failure is logged and returns 0 rather than failing startup.
    """
    from .learning.paths import purge_expired

    return _run_db_maintenance_task(
        "purge_expired_learning_paths",
        "purged_count",
        purge_expired,
    )


def purge_due_scheduled_deletions_async() -> int:
    """Permanently purge accounts whose scheduled deletion grace period has elapsed.

    Logins no longer run this sweep synchronously, so the startup lifespan owns
    a best-effort pass alongside ``POST /api/admin/users/purge-deleted`` and
    ``backend/scripts/purge_deleted_accounts.py``. Best effort: a failure is
    logged and returns 0 rather than failing startup.
    """
    from .account_lifecycle import purge_due_scheduled_deletions

    return _run_db_maintenance_task(
        "purge_due_scheduled_deletions",
        "purged_count",
        lambda db: len(purge_due_scheduled_deletions(db)),
    )
