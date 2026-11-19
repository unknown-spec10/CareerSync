"""Drain the unrecognised-skills curation queue into the skill taxonomy.

The parser appends every skill it cannot match to ``unrecognized_skills_review.jsonl``
(best-effort, one JSON line per parse). Expanding those into the taxonomy needs outbound
Google Custom Search calls, so it does not run in the request path: Cloud Run throttles CPU
once a response is sent, and a fire-and-forget thread is frozen before it finishes.

Run this offline, from ``backend/``, with ``GOOGLE_API_KEY`` and
``GOOGLE_SEARCH_ENGINE_ID`` set::

    python scripts/expand_unrecognized_skills.py            # dry run: report only
    python scripts/expand_unrecognized_skills.py --apply    # write taxonomy + canonical_skills

The queue file is append-only and is not truncated; already-mapped skills are skipped by the
builder, so running this repeatedly is safe.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path
from typing import List

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from app.background_tasks import expand_unrecognized_skills  # noqa: E402
from app.config import settings  # noqa: E402


def _queue_path() -> Path:
    """The curation queue the parser writes to (next to the taxonomy)."""
    taxonomy = Path(settings.SKILL_TAXONOMY_PATH)
    return taxonomy.parent / "unrecognized_skills_review.jsonl"


def read_queue(path: Path) -> List[str]:
    """Return the distinct skill names recorded in the queue, in first-seen order."""
    if not path.exists():
        return []
    seen: dict[str, None] = {}
    with path.open("r", encoding="utf-8", errors="replace") as handle:
        for line in handle:
            line = line.strip()
            if not line:
                continue
            try:
                record = json.loads(line)
            except json.JSONDecodeError:
                continue  # a partial final line is normal on a kill
            skills = record.get("skills") or record.get("unrecognized_skills") or []
            if isinstance(skills, str):
                skills = [skills]
            for skill in skills:
                name = str(skill).strip()
                if name:
                    seen.setdefault(name, None)
    return list(seen)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true",
                        help="actually append to the taxonomy (default is a dry run)")
    parser.add_argument("--limit", type=int, default=50,
                        help="max skills to process in one run (default 50)")
    args = parser.parse_args()

    path = _queue_path()
    skills = read_queue(path)
    if not skills:
        print(f"queue is empty or missing: {path}")
        return 0

    print(f"queue: {path}")
    print(f"distinct unrecognised skills: {len(skills)}")
    for name in skills[:args.limit]:
        print(f"  - {name}")
    if len(skills) > args.limit:
        print(f"  ... and {len(skills) - args.limit} more (use --limit to widen)")

    if not args.apply:
        print("\ndry run — re-run with --apply to enrich the taxonomy")
        return 0

    if not (settings.GOOGLE_API_KEY and settings.GOOGLE_SEARCH_ENGINE_ID):
        print("\nGOOGLE_API_KEY / GOOGLE_SEARCH_ENGINE_ID are not set; "
              "the expansion needs Custom Search to describe new skills.")
        return 2

    batch = skills[:args.limit]
    expand_unrecognized_skills(batch)
    print(f"\nprocessed {len(batch)} skill(s); review the taxonomy diff before committing")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
