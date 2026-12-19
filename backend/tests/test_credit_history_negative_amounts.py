"""M4: the transactions API must hand the UI the *signed* ledger amount.

``TransactionHistoryPage`` used to infer the sign from ``transaction_type`` and
apply ``Math.abs``, so a negative bonus row (``amount=-1`` / ``-100``) painted as
``+1`` / ``+100`` in green. The UI fix reads the sign from ``amount``; this test
pins the API half of that contract: a negative bonus is served untouched, while
a positive bonus stays positive. Without it a backend that normalised debits to
a positive magnitude would silently reintroduce the wrong display.
"""

from __future__ import annotations

import datetime as dt
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import app.api_deps as api_deps  # noqa: E402
from app.auth import get_current_user, get_current_user_optional  # noqa: E402
from app.core.time import utcnow  # noqa: E402
from app.db import Applicant, Base, CreditAccount, CreditTransaction, User  # noqa: E402
from app.main import app, get_db  # noqa: E402

STUDENT_ID = 704
URL = "/api/credits/transactions"

engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


@pytest.fixture(name="env")
def fixture_env():
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()
    db.add(
        User(
            id=STUDENT_ID,
            email="m4.student@example.com",
            password_hash="not-a-real-hash",
            role="student",
            is_active=True,
            is_verified=True,
        )
    )
    db.commit()
    applicant = Applicant(
        user_id=STUDENT_ID,
        applicant_id="app_" + "4" * 32,
        display_name="M4 Student",
    )
    db.add(applicant)
    db.commit()
    db.refresh(applicant)
    account = CreditAccount(
        applicant_id=applicant.id,
        current_credits=60,
        total_earned=60,
        next_refill_at=utcnow() + dt.timedelta(days=7),
    )
    db.add(account)
    db.commit()
    db.refresh(account)

    now = utcnow()
    for index, (kind, amount) in enumerate(
        [("bonus", -1), ("bonus", -100), ("bonus", 10), ("spend", -5)]
    ):
        db.add(
            CreditTransaction(
                account_id=account.id,
                transaction_type=kind,
                amount=amount,
                balance_after=60 + amount,
                activity_type="admin_adjustment" if amount < 0 else "bonus_credits",
                description=f"m4 row {index}",
                created_at=now - dt.timedelta(minutes=index),
            )
        )
    db.commit()

    def override_db():
        yield db

    def override_user():
        return db.scalars(select(User).where(User.id == STUDENT_ID)).first()

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[api_deps.get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user
    app.dependency_overrides[get_current_user_optional] = override_user

    try:
        yield TestClient(app)
    finally:
        app.dependency_overrides.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)


def test_negative_bonus_amounts_are_served_with_their_sign(env):
    response = env.get(URL)

    assert response.status_code == 200, response.text
    rows = {row["description"]: row for row in response.json()}
    assert rows["m4 row 0"]["transaction_type"] == "bonus"
    assert rows["m4 row 0"]["amount"] == -1
    assert rows["m4 row 1"]["transaction_type"] == "bonus"
    assert rows["m4 row 1"]["amount"] == -100
    # The positive rows are unchanged by the same serialisation path.
    assert rows["m4 row 2"]["amount"] == 10
    assert rows["m4 row 3"]["amount"] == -5
