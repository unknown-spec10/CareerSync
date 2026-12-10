"""Background task processing using FastAPI BackgroundTasks.

This module provides utilities for running long-running tasks asynchronously
without blocking the API response.
"""

import logging
from typing import Optional, Dict, Any, List
from .config import settings
from .db import SessionLocal, AuditLog
from .core.time import utcnow

logger = logging.getLogger(__name__)


class BackgroundTaskRunner:
    """Handles background task execution with error handling and logging."""
    
    @staticmethod
    def log_task_start(task_name: str, details: Optional[Dict[str, Any]] = None):
        """Log the start of a background task."""
        logger.info(f"Background task started: {task_name}", extra={"details": details or {}})
    
    @staticmethod
    def log_task_complete(task_name: str, details: Optional[Dict[str, Any]] = None):
        """Log successful completion of a background task."""
        logger.info(f"Background task completed: {task_name}", extra={"details": details or {}})
    
    @staticmethod
    def log_task_error(task_name: str, error: Exception, details: Optional[Dict[str, Any]] = None):
        """Log background task error."""
        logger.error(f"Background task failed: {task_name} - {error}", extra={"details": details or {}})
    
    @staticmethod
    def audit_log(action: str, target_type: str, target_id: int, user_id: Optional[int], details: Dict[str, Any]):
        """Create an audit log entry in the background."""
        db = SessionLocal()
        try:
            audit = AuditLog(
                action=action,
                target_type=target_type,
                target_id=target_id,
                user_id=user_id,
                details=details,
                created_at=utcnow()
            )
            db.add(audit)
            db.commit()
            logger.info(f"Audit log created: {action} on {target_type}#{target_id}")
        except Exception as e:
            logger.error(f"Failed to create audit log: {e}")
            db.rollback()
        finally:
            db.close()


def _sync_new_skills_to_db(added: Dict[str, Dict]) -> int:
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

            existing = db.query(CanonicalSkill).filter(
                CanonicalSkill.name == display_name
            ).first()

            if not existing:
                db.add(CanonicalSkill(
                    name=display_name,
                    category=meta.get("category", "other"),
                    aliases=[skill_key] if skill_key.lower() != display_name.lower() else [],
                    demand_level=demand_level,
                    market_score=demand_to_score.get(demand_level, 0.0),
                ))
                inserted += 1

        db.commit()
        logger.info("_sync_new_skills_to_db: inserted %d new canonical skills", inserted)
    except Exception as e:
        logger.error("_sync_new_skills_to_db failed: %s", e)
        db.rollback()
    finally:
        db.close()

    return inserted


def expand_unrecognized_skills(unrecognized: List[str]) -> None:
    """
    For skills that failed both fuzzy (Pass 1) and semantic (Pass 2) normalization,
    this function:
      1. Calls SkillTaxonomyBuilder.append_new_skills() to search Google for market
         relevance and classify each new skill.
      2. Writes the results to the taxonomy JSON files (for persistence).
      3. Syncs the newly discovered skills into the canonical_skills DB table so
         future resumes can match against them immediately.

    Designed to be called in a daemon thread after parse_resume_task() completes.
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
        from .resume.skill_taxonomy_builder import SkillTaxonomyBuilder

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


def cleanup_expired_jobs_async():
    """
    Mark approved jobs whose expires_at has passed as 'expired'.

    Public listings already filter on ``expires_at > now``, so this sweep is a
    consistency measure: it transitions jobs out of the active set explicitly.
    Safe to run repeatedly (idempotent). Triggered at app startup and via the
    admin endpoint POST /api/admin/jobs/expire-sweep.
    """
    from .db import Job
    from sqlalchemy import update

    BackgroundTaskRunner.log_task_start("cleanup_expired_jobs")

    db = SessionLocal()
    try:
        now = utcnow()
        result = db.execute(
            update(Job)


def normalize_learning_path_bookkeeping() -> int:
    """Move JSON-era soft-delete bookkeeping onto the ``learning_paths`` columns.

    ``is_deleted``/``deleted_at`` used to live inside ``skill_gaps``; the model and the
    API now read the columns. The rewrite is idempotent and runs before the retention
    purge, which can only compute a trash window from ``deleted_at``. Best effort: a
    failure is logged and returns 0 rather than failing startup.
    """
    from .learning.paths import normalize_legacy_bookkeeping

    BackgroundTaskRunner.log_task_start("normalize_learning_path_bookkeeping")

    db = SessionLocal()
    try:
        normalized_count = normalize_legacy_bookkeeping(db)
        BackgroundTaskRunner.log_task_complete(
            "normalize_learning_path_bookkeeping", {"normalized_count": normalized_count}
        )
        return normalized_count

    except Exception as e:
        BackgroundTaskRunner.log_task_error("normalize_learning_path_bookkeeping", e)
        db.rollback()
        return 0
    finally:
        db.close()


def purge_expired_learning_paths_async() -> int:
    """Hard-delete learning paths whose 30-day soft-delete window has elapsed.

    Reads no longer perform this write, so the startup lifespan owns it. Best effort:
    a failure is logged and returns 0 rather than failing startup.
    """
    from .learning.paths import purge_expired

    BackgroundTaskRunner.log_task_start("purge_expired_learning_paths")

    db = SessionLocal()
    try:
        purged_count = purge_expired(db)
        BackgroundTaskRunner.log_task_complete(
            "purge_expired_learning_paths", {"purged_count": purged_count}
        )
        return purged_count

    except Exception as e:
        BackgroundTaskRunner.log_task_error("purge_expired_learning_paths", e)
        db.rollback()
        return 0
    finally:
        db.close()
            .where(
                Job.status == 'approved',
                Job.expires_at.isnot(None),
                Job.expires_at <= now,
            )
            .values(status='expired')
        )
        db.commit()
        expired_count = result.rowcount or 0

        BackgroundTaskRunner.log_task_complete("cleanup_expired_jobs", {"expired_count": expired_count})
        return expired_count

    except Exception as e:
        BackgroundTaskRunner.log_task_error("cleanup_expired_jobs", e)
        db.rollback()
        return 0
    finally:
        db.close()
