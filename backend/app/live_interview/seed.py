"""Problem-bank seed — upserts every spec from problems.py into live_problems.

Idempotent and code-sourced (the demo seeder copies a production slice that
has no live tables yet, so the bank cannot ride that copy). Editing a
statement, starter code, duration, or harness in source is picked up on the
next seed; problems removed from the source dict are left in place (never
deleted), so in-flight sessions keep their problem row.
"""

from sqlalchemy.orm import Session as DBSession

from ..db import LiveProblem
from .problems import PROBLEMS, harness_for


def seed_live_problems(db: DBSession) -> int:
    """Upsert the whole bank; returns how many problem specs were applied."""
    count = 0
    for slug, spec in PROBLEMS.items():
        fields = {
            "title": spec["title"],
            "statement": spec["statement"],
            "difficulty": spec["difficulty"],
            "duration_sec": spec["duration_sec"],
            "mode": spec["mode"],
            "starter_code": spec["starter_code"],
            "test_harness": harness_for(slug),
        }
        row = db.get(LiveProblem, slug)
        if row is None:
            db.add(LiveProblem(id=slug, **fields))
        else:
            for key, value in fields.items():
                setattr(row, key, value)
        count += 1
    db.commit()
    return count
