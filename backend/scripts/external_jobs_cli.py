"""Manage external ATS job boards: seed, validate, and sync.

Run from ``backend/``:

    python scripts/external_jobs_cli.py seed
    python scripts/external_jobs_cli.py validate greenhouse razorpaysoftwareprivatelimited
    python scripts/external_jobs_cli.py sync
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from sqlalchemy import func, select  # noqa: E402

from app.config import get_repo_root, settings  # noqa: E402
from app.db import Employer, SessionLocal, TrackedCompany  # noqa: E402
from app.external_jobs.adapters import AdapterError, fetch_board, make_client  # noqa: E402
from app.external_jobs.classification import is_india_location  # noqa: E402
from app.external_jobs.sync import sync_all_companies  # noqa: E402

ATS_TYPES = ("greenhouse", "lever", "ashby")
DEFAULT_SEED_FILE = get_repo_root() / "data" / "seed_companies.json"


def seed_companies(seed_file: Path) -> tuple[int, int]:
    """Idempotently upsert tracked companies from JSON. Returns ``(created, updated)``."""
    payload = json.loads(seed_file.read_text(encoding="utf-8"))
    if not isinstance(payload, list):
        raise ValueError("Seed file must contain a JSON list")
    created = 0
    updated = 0
    with SessionLocal() as db:
        for item in payload:
            name = str(item.get("name") or "").strip()
            ats_type = str(item.get("ats_type") or "").strip().lower()
            board_token = str(item.get("board_token") or "").strip()
            if not name or not board_token or ats_type not in ATS_TYPES:
                print(f"skipping invalid seed row: {item!r}", file=sys.stderr)
                continue
            region_hint = item.get("region_hint") or None
            careers_url = item.get("careers_url") or None
            tracked = db.scalars(
                select(TrackedCompany).where(
                    TrackedCompany.ats_type == ats_type,
                    TrackedCompany.board_token == board_token,
                )
            ).first()
            if tracked is not None:
                tracked.name = name
                tracked.region_hint = region_hint
                tracked.careers_url = careers_url
                updated += 1
                continue

            employer = db.scalars(
                select(Employer).where(
                    Employer.user_id.is_(None),
                    func.lower(Employer.company_name) == name.lower(),
                )
            ).first()
            if employer is None:
                employer = Employer(
                    user_id=None,
                    company_name=name,
                    website=careers_url,
                    description=f"External ATS board ({ats_type})",
                )
                db.add(employer)
                db.flush()
            db.add(
                TrackedCompany(
                    name=name,
                    ats_type=ats_type,
                    board_token=board_token,
                    region_hint=region_hint,
                    careers_url=careers_url,
                    employer_id=employer.id,
                    is_active=True,
                )
            )
            created += 1
        db.commit()
    return created, updated


async def validate_board(ats_type: str, token: str, region_hint: str | None) -> dict:
    async with make_client() as client:
        jobs = await fetch_board(client, ats_type, token, region_hint)
    india = sum(1 for job in jobs if is_india_location(job.locations, job.description_text or ""))
    return {"total": len(jobs), "india_eligible": india, "ats_type": ats_type, "token": token}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    seed = sub.add_parser("seed", help="Idempotently seed tracked_companies from JSON")
    seed.add_argument("--file", type=Path, default=DEFAULT_SEED_FILE)

    validate = sub.add_parser("validate", help="Validate one ATS board token")
    validate.add_argument("ats_type", choices=ATS_TYPES)
    validate.add_argument("board_token")
    validate.add_argument("--region", choices=("us", "eu"), default=None)
    validate.add_argument("--json", action="store_true")

    sync = sub.add_parser("sync", help="Run the external board sync")
    sync.add_argument("--company-id", type=int, default=None)
    sync.add_argument("--json", action="store_true")

    args = parser.parse_args(argv)

    if args.command == "seed":
        created, updated = seed_companies(args.file)
        print(f"Seeded tracked companies: {created} created, {updated} updated")
        return 0

    if args.command == "validate":
        try:
            result = asyncio.run(validate_board(args.ats_type, args.board_token, args.region))
        except AdapterError as exc:
            print(f"Validation failed: {exc}", file=sys.stderr)
            return 1
        if args.json:
            print(json.dumps(result, indent=2))
        else:
            print(
                f"{args.ats_type}/{args.board_token}: total jobs={result['total']}, "
                f"India-eligible={result['india_eligible']}"
            )
        return 0

    if args.command == "sync":
        try:
            results = asyncio.run(sync_all_companies(SessionLocal, company_id=args.company_id))
        except Exception as exc:  # noqa: BLE001 - CLI reports the failure plainly
            print(f"Sync failed: {exc}", file=sys.stderr)
            return 1
        if args.json:
            print(json.dumps([r.to_dict() for r in results], indent=2))
        else:
            for r in results:
                print(
                    f"{r.name} ({r.ats_type}/{r.board_token}): status={r.status} "
                    f"fetched={r.fetched} upserted={r.upserted} "
                    f"deactivated={r.deactivated} errors={r.errors}"
                )
            print(
                f"Synced {len(results)} company board(s); store_non_india_jobs={settings.STORE_NON_INDIA_JOBS}"
            )
        return 1 if any(r.status == "error" for r in results) else 0

    return 2


if __name__ == "__main__":
    raise SystemExit(main())
