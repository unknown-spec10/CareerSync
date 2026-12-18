"""Refund charges left in the ``reserved`` state by a crashed/aborted request.

``CreditService.charge_for_attempt`` commits the spend before the work and marks
it ``reserved``; success marks it ``committed``, failure refunds it and marks it
``released``. A process that dies between those points leaves a spend whose
``transaction_metadata["reservation"]`` is still ``reserved`` — the credits are
gone with no artefact and no refund.

This offline job finds those rows (older than a grace period), refunds them
through the same ``refund_credits`` owner, and marks the spend released. It is
idempotent: a spend that already has its release refund (matched by
``reference_id``) is only re-marked, never refunded twice.

Cloud Run throttles CPU after the response, so this is a script, not a
fire-and-forget thread (docs/architecture/serverless-decisions.md).

Usage, from ``backend/``:

    python scripts/reconcile_credit_reservations.py                 # dry run
    python scripts/reconcile_credit_reservations.py --apply         # refund
    python scripts/reconcile_credit_reservations.py --apply --older-than-minutes 60
"""

from __future__ import annotations

import argparse
import logging
import sys
from datetime import timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sqlalchemy import select  # noqa: E402
from sqlalchemy.orm import Session  # noqa: E402

from app.core.credit_service import (  # noqa: E402
    RELEASE_REFERENCE_TYPE,
    RESERVATION_RELEASED,
    RESERVATION_RESERVED,
    RESERVATION_STATE_KEY,
    CreditService,
    commit_credits,
)
from app.core.time import utcnow  # noqa: E402
from app.db import CreditAccount, CreditTransaction, SessionLocal  # noqa: E402

logger = logging.getLogger("reconcile_credit_reservations")

DEFAULT_OLDER_THAN_MINUTES = 30


def _reservation_state(row: CreditTransaction) -> str | None:
    metadata = row.transaction_metadata or {}
    state = metadata.get(RESERVATION_STATE_KEY) if isinstance(metadata, dict) else None
    return state if isinstance(state, str) else None


def find_reserved_spends(
    db: Session,
    older_than_minutes: int = DEFAULT_OLDER_THAN_MINUTES,
    limit: int | None = None,
) -> list[CreditTransaction]:
    """Spend rows still marked reserved and older than the grace period."""
    cutoff = utcnow() - timedelta(minutes=max(0, older_than_minutes))
    rows = db.scalars(
        select(CreditTransaction)
        .where(
            CreditTransaction.transaction_type == "spend",
            CreditTransaction.created_at <= cutoff,
        )
        .order_by(CreditTransaction.id)
    ).all()
    reserved = [row for row in rows if _reservation_state(row) == RESERVATION_RESERVED]
    return reserved[:limit] if limit else reserved


def _existing_release(db: Session, spend_id: int) -> CreditTransaction | None:
    return db.scalars(
        select(CreditTransaction).where(
            CreditTransaction.transaction_type == "refund",
            CreditTransaction.reference_id == spend_id,
            CreditTransaction.reference_type == RELEASE_REFERENCE_TYPE,
        )
    ).first()


def reconcile(
    db: Session,
    older_than_minutes: int = DEFAULT_OLDER_THAN_MINUTES,
    apply: bool = False,
    limit: int | None = None,
) -> list[dict]:
    """Refund (or list, when ``apply`` is false) orphaned reserved charges."""
    outcomes: list[dict] = []
    for spend in find_reserved_spends(db, older_than_minutes=older_than_minutes, limit=limit):
        account = db.scalars(
            select(CreditAccount).where(CreditAccount.id == spend.account_id)
        ).first()
        if account is None:
            outcomes.append({"spend_id": spend.id, "status": "skipped_no_account"})
            continue

        release = _existing_release(db, spend.id)
        outcome = {
            "spend_id": spend.id,
            "applicant_id": account.applicant_id,
            "credits": abs(int(spend.amount or 0)),
            "status": "would_refund" if release is None else "would_mark_released",
        }
        if not apply:
            outcomes.append(outcome)
            continue

        try:
            created_refund = release is None
            if created_refund:
                release = CreditService(db).refund_credits(
                    account.applicant_id,
                    abs(int(spend.amount or 0)),
                    reason=f"Orphaned {spend.activity_type or 'charge'} reservation",
                    activity_type=spend.activity_type,
                    reference_id=spend.id,
                    reference_type=RELEASE_REFERENCE_TYPE,
                )
            settled = db.get(CreditTransaction, spend.id)
            if settled is not None:
                settled.transaction_metadata = {
                    RESERVATION_STATE_KEY: RESERVATION_RELEASED,
                    "refund_transaction_id": release.id,
                }
            commit_credits(db, context=f"reservation reconciliation (spend={spend.id})")
            outcome["status"] = "refunded" if created_refund else "marked_released"
            outcome["refund_transaction_id"] = release.id
            logger.info(
                "Released reservation spend=%s applicant=%s credits=%s",
                spend.id,
                account.applicant_id,
                outcome["credits"],
            )
        except Exception as exc:  # noqa: BLE001 — one bad row must not stop the sweep
            db.rollback()
            outcome["status"] = "failed"
            outcome["error"] = str(exc)
            logger.error("Release failed for spend=%s: %s", spend.id, exc, exc_info=True)
        outcomes.append(outcome)
    return outcomes


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true", help="write the refunds (default: dry run)")
    parser.add_argument(
        "--older-than-minutes",
        type=int,
        default=DEFAULT_OLDER_THAN_MINUTES,
        help=f"grace period before a reservation is orphaned (default {DEFAULT_OLDER_THAN_MINUTES})",
    )
    parser.add_argument("--limit", type=int, default=None, help="maximum rows to process")
    args = parser.parse_args(argv)

    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
    db = SessionLocal()
    try:
        outcomes = reconcile(
            db,
            older_than_minutes=args.older_than_minutes,
            apply=args.apply,
            limit=args.limit,
        )
    finally:
        db.close()

    if not outcomes:
        print("No orphaned reservations.")
        return 0
    for outcome in outcomes:
        print(outcome)
    if not args.apply:
        print(f"\nDry run: {len(outcomes)} row(s). Re-run with --apply to release them.")
    return (
        0
        if all(
            item["status"] in {"would_refund", "would_mark_released", "refunded", "marked_released"}
            for item in outcomes
        )
        else 1
    )


if __name__ == "__main__":
    raise SystemExit(main())
