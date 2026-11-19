"""Credit charges must land, and the ledger must record what actually happened.

Three defects are pinned here:

1. `start_interview` swallowed a failed charge and returned a working session — free work.
   Now the session is abandoned and the request answers 402.
2. `generate_learning_path` did the same after persisting the path — free artefact. Now the
   path is removed and `CreditChargeFailed` surfaces (mapped to 402 by the route).
3. `check_and_refill` logged the *nominal* weekly refill even when the balance was capped,
   so `total_earned` and `sum(credit_transactions.amount)` disagreed permanently. It now
   records the applied delta and writes no row when nothing moved.
"""
from __future__ import annotations

import sys
import uuid
from pathlib import Path

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.core.credit_service import CreditService  # noqa: E402
from app.db import (  # noqa: E402
    Applicant,
    Base,
    CreditAccount,
    CreditTransaction,
    LearningPath,
)
from app.learning.generator import CreditChargeFailed, _charge_for_path  # noqa: E402

engine = create_engine("sqlite:///:memory:", connect_args={"check_same_thread": False},
                       poolclass=StaticPool)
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


def _applicant(db, suffix: str = "charges") -> Applicant:
    applicant = Applicant(applicant_id=f"app_{suffix}", display_name="Charge Test")
    db.add(applicant)
    db.commit()
    db.refresh(applicant)
    return applicant


def _account(db, applicant: Applicant, credits: int, limit: int = 60, **fields) -> CreditAccount:
    account = CreditAccount(
        applicant_id=applicant.id,
        current_credits=credits,
        weekly_credit_limit=limit,
        total_earned=credits,
        total_spent=0,
        is_premium=False,
        **fields,
    )
    db.add(account)
    db.commit()
    db.refresh(account)
    return account


# --------------------------------------------------------------- charge must land


def test_a_failed_charge_removes_the_learning_path(db, monkeypatch):
    applicant = _applicant(db)
    path = LearningPath(applicant_id=applicant.id, generated_from="interview",
                        skill_gaps={}, status="active")
    db.add(path)
    db.commit()
    db.refresh(path)

    def boom(*_args, **_kwargs):
        raise RuntimeError("simulated charge failure")

    monkeypatch.setattr(CreditService, "spend_credits", boom)

    with pytest.raises(CreditChargeFailed):
        _charge_for_path(db, applicant, path, 10, "session-id")

    assert db.query(LearningPath).filter(LearningPath.id == path.id).first() is None, (
        "an uncharged path must not be delivered"
    )


def test_a_successful_charge_keeps_the_learning_path(db, monkeypatch):
    applicant = _applicant(db, "chargeok")
    path = LearningPath(applicant_id=applicant.id, generated_from="interview",
                        skill_gaps={}, status="active")
    db.add(path)
    db.commit()
    db.refresh(path)

    calls = {}

    def record(self, **kwargs):
        calls.update(kwargs)
        return True

    monkeypatch.setattr(CreditService, "spend_credits", record)

    _charge_for_path(db, applicant, path, 10, "session-id")

    assert calls["applicant_id"] == applicant.id
    assert calls["cost"] == 10
    assert calls["reference_id"] == path.id
    assert db.query(LearningPath).filter(LearningPath.id == path.id).first() is not None


# --------------------------------------------------------------- refill ledger


def test_refill_at_the_cap_writes_no_transaction(db):
    """A refill that applies zero credits must not log a 60-credit row."""
    import datetime

    applicant = _applicant(db, "cap")
    account = _account(db, applicant, credits=120, next_refill_at=datetime.datetime.utcnow()
                       - datetime.timedelta(days=1))

    service = CreditService(db)
    assert service.check_and_refill(account) is True

    db.refresh(account)
    assert account.current_credits == 120
    assert account.total_earned == 120, "capped refill must not inflate total_earned"
    rows = db.query(CreditTransaction).filter(
        CreditTransaction.account_id == account.id
    ).all()
    assert rows == [], "no credits moved, so there is nothing to record"
    assert account.next_refill_at > datetime.datetime.utcnow()


def test_refill_records_the_applied_delta(db):
    """A partial refill records what was applied, not the nominal allowance."""
    import datetime

    applicant = _applicant(db, "partial")
    account = _account(db, applicant, credits=90, next_refill_at=datetime.datetime.utcnow()
                       - datetime.timedelta(days=1))

    service = CreditService(db)
    assert service.check_and_refill(account) is True

    db.refresh(account)
    assert account.current_credits == 120  # capped at 2× the weekly limit
    rows = db.query(CreditTransaction).filter(
        CreditTransaction.account_id == account.id,
        CreditTransaction.transaction_type == "refill",
    ).all()
    assert len(rows) == 1
    assert rows[0].amount == 30, "only 30 credits were applied"
    assert rows[0].balance_after == 120
    assert account.total_earned == 120


def test_refill_below_the_cap_records_the_full_allowance(db):
    import datetime

    applicant = _applicant(db, "below")
    account = _account(db, applicant, credits=10, next_refill_at=datetime.datetime.utcnow()
                       - datetime.timedelta(days=1))

    CreditService(db).check_and_refill(account)

    db.refresh(account)
    assert account.current_credits == 70
    rows = db.query(CreditTransaction).filter(
        CreditTransaction.account_id == account.id,
        CreditTransaction.transaction_type == "refill",
    ).all()
    assert len(rows) == 1 and rows[0].amount == 60
