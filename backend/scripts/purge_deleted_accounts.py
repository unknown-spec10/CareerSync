"""Permanently purge accounts whose self-service deletion grace period has elapsed.

Self-service account deletion deactivates the account immediately, emails a
cancellation link, and sets ``users.deletion_scheduled_for``. Cloud Run throttles
CPU after a response, so the purge is swept at startup (lifespan), by the admin
purge endpoint, or by this offline script - never a post-response background task.

Usage, from ``backend/``:

    python scripts/purge_deleted_accounts.py
    python scripts/purge_deleted_accounts.py --limit 500
"""

from __future__ import annotations

import argparse
import logging
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.account_lifecycle import purge_due_scheduled_deletions  # noqa: E402
from app.db import SessionLocal  # noqa: E402

logger = logging.getLogger("purge_deleted_accounts")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--limit", type=int, default=100, help="Maximum accounts to purge")
    args = parser.parse_args()

    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    db = SessionLocal()
    try:
        purged = purge_due_scheduled_deletions(db, limit=max(1, args.limit))
    finally:
        db.close()

    print(f"Purged {len(purged)} scheduled account(s)")
    for row in purged:
        print(f"  - {row['user_id']} ({row['email']})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
