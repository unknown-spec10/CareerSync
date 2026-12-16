"""Learning-path lifecycle: soft-delete bookkeeping and the retention purge.

Soft delete is two columns on ``learning_paths`` (``is_deleted``, ``deleted_at``). It
used to live inside ``learning_paths.skill_gaps`` JSON, which is the skill -> level map
the API and the list page render; every reader stripped the keys and ``restore`` rewrote
the JSON and called ``flag_modified``. This module is the one owner of the contract:

* :func:`is_deleted` / :func:`soft_delete` / :func:`restore` are the only writers;
* :func:`normalize_legacy_bookkeeping` moves rows written by the JSON-era code into the
  columns (called once from the startup lifespan, after ``ensure_schema_shims``);
* :func:`purge_expired` hard-deletes rows once the 30-day trash window has elapsed.

``skill_gaps`` is now the pure skill -> level map. The generator used to hide a
``session_id`` idempotency key in it; idempotency reads ``source_session_id``.
"""

from __future__ import annotations

import datetime
import logging
from collections.abc import Iterable, Sequence
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.orm import Session as DBSession
from sqlalchemy.orm.attributes import flag_modified

from ..core.time import utcnow
from ..db import LearningPath

logger = logging.getLogger(__name__)

SOFT_DELETE_RETENTION_DAYS = 30

# Keys the JSON-era code wrote into ``skill_gaps``. Stripped by the normaliser.
_LEGACY_BOOKKEEPING_KEYS = ("is_deleted", "deleted_at", "session_id")
_LEGACY_BOOKKEEPING_SET = frozenset(_LEGACY_BOOKKEEPING_KEYS)

MAX_TITLE_LENGTH = 160


def _truncate_label(text: str, max_len: int = 48) -> str:
    """Trim a skill label cleanly without breaking words when possible."""
    cleaned = " ".join(text.split()).strip()
    if len(cleaned) <= max_len:
        return cleaned
    cut = cleaned[:max_len].rsplit(" ", 1)[0].strip()
    return (cut or cleaned[:max_len].strip()).rstrip(",;:-")


def build_default_title(
    priority_skills: Sequence[Any] | None = None,
    skill_gaps: dict[str, Any] | None = None,
    *,
    path_id: int | None = None,
) -> str:
    """Build a concise, human-readable title from top priority skills.

    Falls back to non-bookkeeping ``skill_gaps`` keys when ``priority_skills``
    is absent (legacy rows), and finally to ``Learning Path #{path_id}`` or
    ``Personalized Learning Path``.
    """
    candidates: list[str] = []
    if isinstance(priority_skills, (list, tuple)):
        for raw in priority_skills:
            if not isinstance(raw, str):
                continue
            label = _truncate_label(raw)
            if label and label not in candidates:
                candidates.append(label)
            if len(candidates) >= 2:
                break

    if not candidates and isinstance(skill_gaps, dict):
        for raw_key in skill_gaps:
            if not isinstance(raw_key, str) or raw_key in _LEGACY_BOOKKEEPING_SET:
                continue
            cleaned = " ".join(raw_key.replace("_", " ").split()).strip()
            if not cleaned:
                continue
            # Preserve acronyms/mixed-case (e.g. "SQL", "DBMS"), title-case lowercase keys.
            label = cleaned.title() if cleaned.islower() else cleaned
            label = _truncate_label(label)
            if label and label not in candidates:
                candidates.append(label)
            if len(candidates) >= 2:
                break

    if candidates:
        base = " & ".join(candidates[:2])
        suffix = " Learning Path"
        if len(base) + len(suffix) <= MAX_TITLE_LENGTH:
            return f"{base}{suffix}"
        return base[:MAX_TITLE_LENGTH].rstrip()

    if path_id is not None:
        return f"Learning Path #{path_id}"
    return "Personalized Learning Path"


def _is_roadmap_stage(entry: Any) -> bool:
    if not isinstance(entry, dict):
        return False
    return bool(
        entry.get("week")
        or entry.get("skill_focus")
        or entry.get("action")
        or entry.get("why_recommended")
    )


def collect_item_keys(path: LearningPath) -> list[str]:
    """Return the ordered list of stable item keys for a learning path.

    Mirrors ``LearningPathPage.jsx`` item construction so backend progress
    math and frontend checkboxes share one contract:

    * ``milestone:{idx}`` for generated roadmap stages in ``topics_outline``
    * ``topic:{idx}`` for legacy topic-tree entries (or fallback ``skill_gaps``)
    * ``course:{idx}`` for ``recommended_courses``
    * ``project:{idx}`` for ``recommended_projects``
    * ``practice:{idx}`` for ``practice_problems``
    """
    keys: list[str] = []
    milestone_idx = 0
    topic_idx = 0

    outline = path.topics_outline if isinstance(path.topics_outline, list) else []
    for entry in outline:
        if not entry or not isinstance(entry, dict):
            continue
        if _is_roadmap_stage(entry):
            keys.append(f"milestone:{milestone_idx}")
            milestone_idx += 1
        else:
            if entry.get("topic"):
                keys.append(f"topic:{topic_idx}")
                topic_idx += 1
            subtopics = entry.get("subtopics")
            if isinstance(subtopics, list):
                for subtopic in subtopics:
                    if isinstance(subtopic, dict) and subtopic.get("title"):
                        keys.append(f"topic:{topic_idx}")
                        topic_idx += 1

    courses = path.recommended_courses if isinstance(path.recommended_courses, list) else []
    for idx in range(len(courses)):
        keys.append(f"course:{idx}")

    projects = path.recommended_projects if isinstance(path.recommended_projects, list) else []
    for idx in range(len(projects)):
        keys.append(f"project:{idx}")

    problems = path.practice_problems if isinstance(path.practice_problems, list) else []
    for idx in range(len(problems)):
        keys.append(f"practice:{idx}")

    if not keys and isinstance(path.skill_gaps, dict):
        gap_keys = [
            key
            for key in path.skill_gaps
            if isinstance(key, str) and key not in _LEGACY_BOOKKEEPING_SET
        ]
        for idx in range(min(6, len(gap_keys))):
            keys.append(f"topic:{idx}")

    return keys


def compute_progress(
    completed_items: Iterable[str] | None,
    valid_keys: Sequence[str],
) -> tuple[list[str], float, str]:
    """Normalize completed item keys and compute ``(completed, percentage, status)``."""
    valid_set = set(valid_keys)
    seen: set[str] = set()
    normalized: list[str] = []
    for key in completed_items or []:
        if isinstance(key, str) and key in valid_set and key not in seen:
            seen.add(key)
            normalized.append(key)

    total = len(valid_keys)
    done = len(normalized)
    if total == 0 or done == 0:
        return normalized, 0.0, "active"
    if done >= total:
        return normalized, 100.0, "completed"
    return normalized, round((done / total) * 100.0, 1), "in_progress"


def is_deleted(path: LearningPath) -> bool:
    """Whether this path is in the trash."""
    return bool(path.is_deleted)


def soft_delete(path: LearningPath, now: datetime.datetime | None = None) -> None:
    """Move a path to the trash. The caller owns the transaction."""
    path.is_deleted = True
    path.deleted_at = now or utcnow()


def restore(path: LearningPath) -> bool:
    """Take a path out of the trash; return whether anything changed.

    The caller owns the transaction boundary (and the "only a deleted row may be
    restored" guard, which belongs to the route).
    """
    if not path.is_deleted and path.deleted_at is None:
        return False
    path.is_deleted = False
    path.deleted_at = None
    return True


def _parse_deleted_at(raw) -> datetime.datetime | None:
    """Parse a legacy ``deleted_at`` value, or ``None`` when it is unreadable."""
    if raw is None:
        return None
    if isinstance(raw, datetime.datetime):
        deleted_at = raw
    else:
        try:
            deleted_at = datetime.datetime.fromisoformat(str(raw))
        except (TypeError, ValueError):
            return None

    if deleted_at.tzinfo is not None:
        # The database stores naive UTC (see core.time); normalise an aware value so
        # a comparison cannot raise.
        deleted_at = deleted_at.astimezone(datetime.timezone.utc).replace(tzinfo=None)
    return deleted_at


def normalize_legacy_bookkeeping(db: DBSession) -> int:
    """Move JSON-era soft-delete keys onto the columns, once per boot.

    Returns the number of rows rewritten. Idempotent: a row whose ``skill_gaps``
    carries none of the legacy keys is untouched, so the steady-state cost is one
    scan that changes nothing.

    * ``is_deleted``          -> ``is_deleted``
    * ``deleted_at`` (ISO)    -> ``deleted_at``; unreadable values stay NULL and the
      row is kept by :func:`purge_expired` (same rule as before the move)
    * ``session_id``          -> dropped; idempotency reads ``source_session_id``
    """
    rewritten = 0
    for path in db.scalars(select(LearningPath)).all():
        skill_gaps = path.skill_gaps
        if not isinstance(skill_gaps, dict):
            continue
        if not any(key in skill_gaps for key in _LEGACY_BOOKKEEPING_KEYS):
            continue

        cleaned = {
            key: value for key, value in skill_gaps.items() if key not in _LEGACY_BOOKKEEPING_KEYS
        }

        raw_deleted_at = skill_gaps.get("deleted_at")
        deleted_at = _parse_deleted_at(raw_deleted_at)
        if raw_deleted_at is not None and deleted_at is None:
            logger.warning(
                "Learning path %s: unreadable legacy deleted_at %r; keeping the row "
                "and storing NULL.",
                path.id,
                raw_deleted_at,
            )

        path.skill_gaps = cleaned
        # JSON in place is not change-tracked by SQLAlchemy; the assignment above is a
        # new dict, but flagging is what keeps a same-object rewrite safe.
        flag_modified(path, "skill_gaps")
        # Only values the legacy JSON actually carried may overwrite the columns; a row
        # that already used the columns must not be reset by the normaliser.
        if "is_deleted" in skill_gaps:
            path.is_deleted = bool(skill_gaps.get("is_deleted"))
        if "deleted_at" in skill_gaps:
            path.deleted_at = deleted_at
        rewritten += 1

    if rewritten:
        db.commit()
        logger.info(
            "Normalised soft-delete bookkeeping for %d learning path(s).",
            rewritten,
        )
    return rewritten


def purge_expired(db: DBSession, now: datetime.datetime | None = None) -> int:
    """Hard-delete soft-deleted paths whose retention window has elapsed.

    Returns the number of rows deleted and commits once. Rows whose ``deleted_at``
    is NULL (legacy bookkeeping that could not be read) are logged and kept. Called
    from the startup lifespan via
    :func:`app.background_tasks.purge_expired_learning_paths_async`; read endpoints
    never delete.
    """
    cutoff = (now or utcnow()) - datetime.timedelta(days=SOFT_DELETE_RETENTION_DAYS)

    expired = db.scalars(
        select(LearningPath).where(
            LearningPath.is_deleted.is_(True),
            LearningPath.deleted_at.isnot(None),
            LearningPath.deleted_at <= cutoff,
        )
    ).all()

    undated = (
        db.scalar(
            select(func.count())
            .select_from(LearningPath)
            .where(
                LearningPath.is_deleted.is_(True),
                LearningPath.deleted_at.is_(None),
            )
        )
        or 0
    )
    if undated:
        logger.warning(
            "Keeping %d trash learning path(s) with no deleted_at: the retention "
            "window cannot be computed.",
            undated,
        )

    for path in expired:
        db.delete(path)

    if expired:
        db.commit()
        logger.info(
            "Purged %d learning path(s) soft-deleted more than %d days ago.",
            len(expired),
            SOFT_DELETE_RETENTION_DAYS,
        )
    return len(expired)
