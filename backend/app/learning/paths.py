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
from typing import Optional

from sqlalchemy.orm import Session as DBSession
from sqlalchemy.orm.attributes import flag_modified

from ..core.time import utcnow
from ..db import LearningPath

logger = logging.getLogger(__name__)

SOFT_DELETE_RETENTION_DAYS = 30

# Keys the JSON-era code wrote into ``skill_gaps``. Stripped by the normaliser.
_LEGACY_BOOKKEEPING_KEYS = ("is_deleted", "deleted_at", "session_id")


def is_deleted(path: LearningPath) -> bool:
    """Whether this path is in the trash."""
    return bool(path.is_deleted)


def soft_delete(path: LearningPath, now: Optional[datetime.datetime] = None) -> None:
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


def _parse_deleted_at(raw) -> Optional[datetime.datetime]:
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
    for path in db.query(LearningPath).all():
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


def purge_expired(db: DBSession, now: Optional[datetime.datetime] = None) -> int:
    """Hard-delete soft-deleted paths whose retention window has elapsed.

    Returns the number of rows deleted and commits once. Rows whose ``deleted_at``
    is NULL (legacy bookkeeping that could not be read) are logged and kept. Called
    from the startup lifespan via
    :func:`app.background_tasks.purge_expired_learning_paths_async`; read endpoints
    never delete.
    """
    cutoff = (now or utcnow()) - datetime.timedelta(days=SOFT_DELETE_RETENTION_DAYS)

    expired = (
        db.query(LearningPath)
        .filter(
            LearningPath.is_deleted.is_(True),
            LearningPath.deleted_at.isnot(None),
            LearningPath.deleted_at <= cutoff,
        )
        .all()
    )

    undated = (
        db.query(LearningPath)
        .filter(
            LearningPath.is_deleted.is_(True),
            LearningPath.deleted_at.is_(None),
        )
        .count()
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
