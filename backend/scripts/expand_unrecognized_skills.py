"""Drain the unrecognised-skills curation queue into the skill taxonomy.

``persist_parse_result`` records every skill the parser could not match in the
``unrecognized_skills_queue`` table, keyed by the normalized skill and counting
how often it was seen. Expanding those into the taxonomy needs outbound Google
Custom Search calls, so it does not run in the request path: Cloud Run throttles
CPU once a response is sent, and a fire-and-forget thread is frozen before it
finishes.

Run this offline, from ``backend/``, with ``GOOGLE_API_KEY`` and
``GOOGLE_SEARCH_ENGINE_ID`` set::

    python scripts/expand_unrecognized_skills.py            # dry run: report only
    python scripts/expand_unrecognized_skills.py --apply    # write taxonomy + canonical_skills

The queue rows are kept (the count is useful); already-mapped skills are skipped
by the builder, so running this repeatedly is safe.
"""

from __future__ import annotations

import argparse
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from sqlalchemy import select  # noqa: E402

from app.background_tasks import expand_unrecognized_skills  # noqa: E402
from app.config import settings  # noqa: E402
from app.db import SessionLocal, UnrecognizedSkillQueue  # noqa: E402


def read_queue(db) -> list[str]:
    """Return the distinct normalized skills, in first-seen order."""
    rows = db.scalars(
        select(UnrecognizedSkillQueue).order_by(
            UnrecognizedSkillQueue.first_seen_at,
            UnrecognizedSkillQueue.skill_normalized,
        )
    ).all()
    return [row.skill_normalized for row in rows]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--apply",
        action="store_true",
        help="actually append to the taxonomy (default is a dry run)",
    )
    parser.add_argument(
        "--limit", type=int, default=50, help="max skills to process in one run (default 50)"
    )
    args = parser.parse_args()

    db = SessionLocal()
    try:
        skills = read_queue(db)
    finally:
        db.close()
    if not skills:
        print("unrecognized_skills_queue is empty")
        return 0

    print("queue: unrecognized_skills_queue")
    print(f"distinct unrecognised skills: {len(skills)}")
    for name in skills[: args.limit]:
        print(f"  - {name}")
    if len(skills) > args.limit:
        print(f"  ... and {len(skills) - args.limit} more (use --limit to widen)")

    if not args.apply:
        print("\ndry run — re-run with --apply to enrich the taxonomy")
        return 0

    if not (settings.GOOGLE_API_KEY and settings.GOOGLE_SEARCH_ENGINE_ID):
        print(
            "\nGOOGLE_API_KEY / GOOGLE_SEARCH_ENGINE_ID are not set; "
            "the expansion needs Custom Search to describe new skills."
        )
        return 2

    batch = skills[: args.limit]
    expand_unrecognized_skills(batch)
    print(f"\nprocessed {len(batch)} skill(s); review the taxonomy diff before committing")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
