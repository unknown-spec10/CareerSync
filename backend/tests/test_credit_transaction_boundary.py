"""The credit service stages; the caller owns the transaction boundary.

`CreditService` used to commit inside every write method, so a spend could never share
a transaction with the writes around it and a failure after the service's own commit
could not roll the credit back. The writers now only ``flush()``; the call sites commit
through ``commit_credits``.

Pinned here:

  * a spend composed with a failing write is rolled back with it — impossible while
    ``spend_credits`` committed on its own;
  * the admin adjustment and its audit row commit as one unit, and a failing audit
    write rolls the adjustment back instead of leaving it applied but unaudited;
  * ``charge_for_attempt`` still commits at its own boundary: the spend before the
    body runs, the refund after a failed body.

The database is a private in-memory engine; sessions never come from ``SessionLocal``,
and no client or app startup event is involved.
"""

from __future__ import annotations

import datetime
import sys
from pathlib import Path

import pytest
from sqlalchemy import create_engine, func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.core.credit_service import CreditService  # noqa: E402
from app.core.time import utcnow
from app.db import (  # noqa: E402
    Applicant,
    AuditLog,
    Base,
    CreditAccount,
    CreditTransaction,
    User,
)
from app.routers import admin as admin_module  # noqa: E402
from app.schemas import AdminCreditAdjustment  # noqa: E402

engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


@pytest.fixture()
def db():
    Base.metadata.create_all(bind=engine)
    session = TestingSessionLocal()
    try:
        yield session
    finally:
        session.close()
        Base.metadata.drop_all(bind=engine)


def _seed(db, *, credits: int = 20, suffix: str = "boundary"):
    """One applicant with a credit account; no user row is needed for the service."""
    applicant = Applicant(applicant_id=f"app_{suffix}", display_name="Boundary")
    db.add(applicant)
    db.flush()
    account = CreditAccount(
        applicant_id=applicant.id,
        current_credits=credits,
        total_earned=credits,
        total_spent=0,
        next_refill_at=utcnow() + datetime.timedelta(days=7),
    )
    db.add(account)
    db.commit()
    db.refresh(applicant)
    db.refresh(account)
    return applicant, account


def _persisted(account_id: int):
    """Read the committed state through a session that did not do the writing."""
    fresh = TestingSessionLocal()
    try:
        balance = (
            fresh.scalars(select(CreditAccount).filter_by(id=account_id)).one().current_credits
        )
        rows = fresh.scalars(
            select(CreditTransaction)
            .filter_by(account_id=account_id)
            .order_by(CreditTransaction.id)
        ).all()
        return balance, rows
    finally:
        fresh.close()


# -------------------------------------------------- spend + caller write is atomic


def test_a_failing_write_after_a_spend_rolls_the_spend_back(db):
    applicant, account = _seed(db, credits=20)

    # Staged, not committed: the caller's transaction is still open.
    CreditService(db).spend_credits(applicant.id, "micro_session", 5)

    # A second account for the same applicant violates the unique applicant_id.
    db.add(
        CreditAccount(
            applicant_id=applicant.id,
            current_credits=1,
            total_earned=1,
            total_spent=0,
            next_refill_at=utcnow() + datetime.timedelta(days=7),
        )
    )
    with pytest.raises(IntegrityError):
        db.commit()
    db.rollback()

    balance, rows = _persisted(account.id)
    assert balance == 20, "the spend must roll back with the write that failed after it"
    assert rows == [], "no ledger row may survive a rolled-back spend"


def test_a_caller_can_commit_a_spend_and_its_own_write_together(db):
    applicant, account = _seed(db, credits=20)
    service = CreditService(db)

    service.spend_credits(applicant.id, "micro_session", 5)
    db.add(
        AuditLog(
            action="spend_recorded",
            target_type="CreditAccount",
            target_id=account.id,
        )
    )
    db.commit()

    balance, rows = _persisted(account.id)
    assert balance == 15
    assert [row.transaction_type for row in rows] == ["spend"]
    fresh = TestingSessionLocal()
    try:
        assert (
            fresh.scalar(
                select(func.count()).select_from(AuditLog).filter_by(action="spend_recorded")
            )
            == 1
        )
    finally:
        fresh.close()


# ------------------------------------------------ the charge helpers keep their boundary


def test_charge_for_attempt_commits_the_spend_before_the_body(db):
    applicant, account = _seed(db, credits=20)

    with CreditService(db).charge_for_attempt(
        applicant.id, "recommendation_refresh", 5, description="bypass"
    ):
        # The entry commit has already run, so no transaction is open before the
        # body does any work.
        assert db.get_transaction() is None

    balance, rows = _persisted(account.id)
    assert balance == 15
    assert [row.transaction_type for row in rows] == ["spend"]


def test_charge_for_attempt_commits_the_refund_after_a_failed_body(db):
    applicant, account = _seed(db, credits=20)

    with pytest.raises(RuntimeError, match="provider down"):
        with CreditService(db).charge_for_attempt(
            applicant.id, "recommendation_refresh", 5, description="bypass"
        ):
            raise RuntimeError("provider down")

    assert db.get_transaction() is None, "the compensating refund must be committed"
    balance, rows = _persisted(account.id)
    assert balance == 20
    assert [row.transaction_type for row in rows] == ["spend", "refund"]


# ------------------------------- the admin adjustment and its audit row are one unit


def _admin(db, applicant) -> User:
    user = User(
        id=901,
        email="admin@example.com",
        password_hash="x",
        role="admin",
        name="Admin",
        is_active=True,
        is_verified=True,
    )
    db.add(user)
    db.commit()
    db.refresh(user)
    return user


def _adjust(applicant, admin, db, amount: int):
    return admin_module.admin_adjust_credits(
        AdminCreditAdjustment(
            applicant_id=applicant.id,
            amount=amount,
            reason="atomicity boundary check",
        ),
        current_user=admin,
        db=db,
    )


def test_an_admin_adjustment_and_its_audit_row_commit_together(db):
    applicant, account = _seed(db, credits=20)
    admin = _admin(db, applicant)

    response = _adjust(applicant, admin, db, 5)

    assert response["current_credits"] == 25
    balance, rows = _persisted(account.id)
    assert balance == 25
    assert [row.transaction_type for row in rows] == ["bonus"]
    fresh = TestingSessionLocal()
    try:
        audit = fresh.scalars(select(AuditLog).filter_by(action="admin_credit_adjust")).one()
        assert audit.target_id == account.id
        assert audit.details["amount"] == 5
    finally:
        fresh.close()


def test_a_failing_audit_write_rolls_the_admin_adjustment_back(db, monkeypatch):
    applicant, account = _seed(db, credits=20)
    admin = _admin(db, applicant)

    def audit_unavailable(*_args, **_kwargs):
        raise RuntimeError("audit store unavailable")

    monkeypatch.setattr(admin_module, "_write_audit", audit_unavailable)

    with pytest.raises(RuntimeError, match="audit store unavailable"):
        _adjust(applicant, admin, db, -5)

    # Before the caller-owned transaction, the adjustment had already been committed
    # by `add_bonus_credits`, so this left a spent balance and an unaudited row.
    balance, rows = _persisted(account.id)
    assert balance == 20, "the deduction must roll back with the failed audit write"
    assert rows == []
    fresh = TestingSessionLocal()
    try:
        assert (
            fresh.scalar(
                select(func.count()).select_from(AuditLog).filter_by(action="admin_credit_adjust")
            )
            == 0
        )
    finally:
        fresh.close()
