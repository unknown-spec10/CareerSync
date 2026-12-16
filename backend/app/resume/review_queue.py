"""The unrecognised-skills curation queue, and the only code that writes it.

The parser returns the skills it could not match; :func:`app.resume.uploads.persist_parse_result`
records them here in the same transaction as the parsed record. The queue is a
database table (``unrecognized_skills_queue``), not the old JSONL file: the app
directory is read-only in the container and ``/tmp`` dies with the instance, so a
file-backed queue silently lost rows on Cloud Run.

A failed queue write must never fail a parse: the upsert runs in a savepoint, so
the parsed record still commits while the failure is logged at warning level.
"""

from __future__ import annotations

import logging
from collections.abc import Iterable

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..core.time import utcnow

logger = logging.getLogger(__name__)


def _skill_text(skill: object) -> str:
    """The skill name from either a string or the legacy ``{"name", "raw"}`` shape."""
    if isinstance(skill, dict):
        return str(skill.get("name") or skill.get("raw") or "")
    return str(skill)


def normalize_skill(skill: object) -> str:
    """Lowercase, collapse whitespace, and bound the key to the column width."""
    return " ".join(_skill_text(skill).strip().lower().split())[:255]


def record_unrecognized(
    db: Session,
    applicant_id: str,
    skills: Iterable[object],
) -> int:
    """Upsert each skill into the queue and increment ``seen_count``.

    Returns the number of distinct normalized skills written (0 when the input is
    empty or the write fails). The caller owns the outer transaction; the savepoint
    protects only the queue rows.
    """
    raw_by_key: dict[str, str] = {}
    for skill in skills or ():
        key = normalize_skill(skill)
        if key:
            raw_by_key.setdefault(key, _skill_text(skill).strip()[:255] or key)

    if not raw_by_key:
        return 0

    from ..db import UnrecognizedSkillQueue

    now = utcnow()
    rows = [
        {
            "skill_normalized": key,
            "raw_example": raw,
            "seen_count": 1,
            "first_seen_at": now,
            "last_seen_at": now,
        }
        for key, raw in raw_by_key.items()
    ]

    savepoint = None
    try:
        savepoint = db.begin_nested()
        dialect = db.get_bind().dialect.name
        if dialect in ("sqlite", "postgresql"):
            if dialect == "sqlite":
                from sqlalchemy.dialects.sqlite import insert
            else:
                from sqlalchemy.dialects.postgresql import insert

            statement = insert(UnrecognizedSkillQueue).values(rows)
            statement = statement.on_conflict_do_update(
                index_elements=[UnrecognizedSkillQueue.skill_normalized],
                set_={
                    "seen_count": UnrecognizedSkillQueue.seen_count + 1,
                    "last_seen_at": now,
                    "raw_example": statement.excluded.raw_example,
                },
            )
            db.execute(statement)
        else:
            # Portable fallback for a dialect without ON CONFLICT (the two
            # supported profiles are covered above).
            for row in rows:
                existing = db.scalars(
                    select(UnrecognizedSkillQueue).where(
                        UnrecognizedSkillQueue.skill_normalized == row["skill_normalized"]
                    )
                ).first()
                if existing is None:
                    db.add(UnrecognizedSkillQueue(**row))
                else:
                    existing.seen_count = (existing.seen_count or 0) + 1
                    existing.last_seen_at = now
                    existing.raw_example = row["raw_example"]
        db.flush()
        savepoint.commit()
        return len(rows)
    except Exception as exc:  # noqa: BLE001 — a parse must not fail on curation
        if savepoint is not None:
            try:
                savepoint.rollback()
            except Exception:  # noqa: BLE001 — a broken session is reported below
                logger.warning("review_queue: savepoint rollback failed", exc_info=True)
        logger.warning(
            "review_queue: write failed for applicant %s (%d skill(s)): %s",
            applicant_id,
            len(rows),
            exc,
        )
        return 0
