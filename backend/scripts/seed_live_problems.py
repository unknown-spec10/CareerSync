"""Seed the live-interview problem bank into the configured database.

    # from backend/
    python scripts/seed_live_problems.py

Assumes the schema is already migrated (the container entrypoint / alembic
bootstrap owns DDL; this script only upserts rows). Idempotent: safe to run
on every deploy and after editing problems.py or a harness file.
"""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from app.db import SessionLocal  # noqa: E402
from app.live_interview.seed import seed_live_problems  # noqa: E402


def main() -> int:
    with SessionLocal() as db:
        count = seed_live_problems(db)
    print(f"seeded {count} live problem(s)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
