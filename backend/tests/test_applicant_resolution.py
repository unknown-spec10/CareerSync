"""One owner for "the current user's applicant profile".

A signed-in user can have more than one ``applicants`` row. The partial unique index on
``user_id`` (``test_applicant_uniqueness.py``) stops new duplicates on a fresh database, but
it cannot remove rows that already exist: ``CREATE UNIQUE INDEX`` fails against old data and
``ensure_schema_shims`` deliberately swallows that failure. So every route that answers
"which applicant is mine?" must still agree on one row.

The audit found fourteen inline variants: six took the newest (``order_by(desc(id))``), eight
took an arbitrary ``first()``. A user with two rows therefore saw one profile and another
row's credit balance. ``latest_applicant_for_user`` is the single resolver; these tests pin
it at the boundaries the audit named — ``/api/student/profile``, ``/api/student/applicant``
and the credits routes — with two rows inserted directly into a private engine.
"""

from __future__ import annotations

import datetime
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select, text
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.auth import get_current_user  # noqa: E402
from app.core.time import utcnow
from app.db import (  # noqa: E402
    Applicant,
    Base,
    CreditAccount,
    CreditTransaction,
    LLMParsedRecord,
    User,
)
from app.main import app, get_current_user_optional, get_db  # noqa: E402

STUDENT_ID = 7
OLD_BALANCE = 10
NEW_BALANCE = 250

# Private engine: never the shared ``app.db.SessionLocal``, so a bug in the application
# session factory cannot mask (or be masked by) this suite.
engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


@pytest.fixture()
def env():
    Base.metadata.create_all(bind=engine)
    # Reproduce a database written before the partial unique index was declared: two owned
    # rows for one user, both still served. (On a fresh database the index permits only one
    # owned row — that behaviour is pinned in ``test_applicant_uniqueness.py``.)
    with engine.begin() as connection:
        connection.execute(text("DROP INDEX IF EXISTS uq_applicants_user_id"))

    db = TestingSessionLocal()
    db.add(
        User(
            id=STUDENT_ID,
            email="student@example.com",
            password_hash="x",
            role="student",
            name="Student",
            is_active=True,
            is_verified=True,
        )
    )
    db.commit()

    older = Applicant(user_id=STUDENT_ID, applicant_id="app_older", display_name="Older Profile")
    db.add(older)
    db.commit()
    db.refresh(older)

    newer = Applicant(user_id=STUDENT_ID, applicant_id="app_newer", display_name="Newer Profile")
    db.add(newer)
    db.commit()
    db.refresh(newer)
    assert newer.id > older.id, "the fixture's 'newer' row must have the higher id"

    # A parsed record each, so the profile serializer has something row-specific to return.
    db.add_all(
        [
            LLMParsedRecord(
                applicant_id=older.id, raw_llm_output={}, normalized={"skills": ["old-skill"]}
            ),
            LLMParsedRecord(
                applicant_id=newer.id, raw_llm_output={}, normalized={"skills": ["new-skill"]}
            ),
        ]
    )
    db.commit()

    # One account per row, with distinguishable balances: whichever row a route resolves is
    # visible in the number it returns.
    refill = utcnow() + datetime.timedelta(days=5)
    db.add_all(
        [
            CreditAccount(
                applicant_id=older.id,
                current_credits=OLD_BALANCE,
                total_earned=OLD_BALANCE,
                next_refill_at=refill,
            ),
            CreditAccount(
                applicant_id=newer.id,
                current_credits=NEW_BALANCE,
                total_earned=NEW_BALANCE,
                next_refill_at=refill,
            ),
        ]
    )
    db.commit()

    def override_db():
        yield db

    def override_user():
        return db.scalars(select(User).where(User.id == STUDENT_ID)).first()

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user
    app.dependency_overrides[get_current_user_optional] = override_user
    client = TestClient(app)
    try:
        yield {"db": db, "client": client, "older": older, "newer": newer}
    finally:
        app.dependency_overrides.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)


# ------------------------------------------------------------------ profile routes


def test_profile_serves_the_newest_row(env):
    """`/api/student/profile` used to sort newest-first; it must keep doing so."""
    response = env["client"].get("/api/student/profile")
    assert response.status_code == 200, response.text
    body = response.json()
    # Contract: opaque string under `applicant_id`, DB key under `id`.
    assert body["applicant_id"] == "app_newer"
    assert body["id"] == env["newer"].id
    assert body["display_name"] == "Newer Profile"
    # The serializer must read the newest row's parsed record, not the older one's.
    assert body["skills"] == ["new-skill"]


def test_student_applicant_serves_the_newest_row(env):
    """`/api/student/applicant` used to sort newest-first; it must keep doing so."""
    response = env["client"].get("/api/student/applicant")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["id"] == env["newer"].id
    assert body["applicant_id"] == "app_newer"


def test_profile_and_applicant_agree_on_the_same_applicants_identifiers(env):
    """The two routes must hand a client the same opaque string and DB id."""
    profile = env["client"].get("/api/student/profile").json()
    applicant = env["client"].get("/api/student/applicant").json()

    assert profile["applicant_id"] == applicant["applicant_id"] == "app_newer"
    assert profile["id"] == applicant["id"] == env["newer"].id
    # The exposed id stays the opaque form, never the integer rendered as a string.
    assert isinstance(profile["applicant_id"], str)
    assert profile["applicant_id"].startswith("app_")


def test_profile_and_credits_resolve_the_same_applicant(env):
    """The reported bug: two routes, two rows, so the profile and the balance disagreed."""
    profile = env["client"].get("/api/student/profile").json()
    applicant = env["client"].get("/api/student/applicant").json()
    balance = env["client"].get("/api/credits/balance").json()

    resolved_id = profile["id"]
    assert resolved_id == applicant["id"]

    account = (
        env["db"]
        .scalars(select(CreditAccount).where(CreditAccount.applicant_id == resolved_id))
        .one()
    )
    assert balance["current_credits"] == account.current_credits


# ------------------------------------------------------------------ credits routes


def test_credit_balance_comes_from_the_newest_rows_account(env):
    """`/api/credits/balance` used to take an arbitrary row; now it is the same newest row."""
    response = env["client"].get("/api/credits/balance")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["current_credits"] == NEW_BALANCE
    assert body["current_credits"] != OLD_BALANCE


def test_credit_transactions_come_from_the_newest_rows_account(env):
    db = env["db"]
    old_account = db.scalars(
        select(CreditAccount).where(CreditAccount.applicant_id == env["older"].id)
    ).one()
    new_account = db.scalars(
        select(CreditAccount).where(CreditAccount.applicant_id == env["newer"].id)
    ).one()
    db.add_all(
        [
            CreditTransaction(
                account_id=old_account.id,
                transaction_type="bonus",
                amount=OLD_BALANCE,
                balance_after=OLD_BALANCE,
                description="old row ledger entry",
            ),
            CreditTransaction(
                account_id=new_account.id,
                transaction_type="bonus",
                amount=NEW_BALANCE,
                balance_after=NEW_BALANCE,
                description="new row ledger entry",
            ),
        ]
    )
    db.commit()

    response = env["client"].get("/api/credits/transactions")
    assert response.status_code == 200, response.text
    descriptions = {item["description"] for item in response.json()}
    assert descriptions == {"new row ledger entry"}


def test_upgrade_credits_the_newest_rows_account_only(env, monkeypatch):
    """A write must land on the same row the profile page shows, not on a stranger's."""
    from app.config import settings
    from app.routers.deps import rate_limiting_storage

    monkeypatch.setattr(settings, "ALLOW_DEMO_PLAN_SWITCHING", True)
    rate_limiting_storage.clear()
    response = env["client"].post("/api/credits/upgrade")
    assert response.status_code == 200, response.text
    assert response.json()["current_credits"] == 300

    db = env["db"]
    db.expire_all()
    newer_account = db.scalars(
        select(CreditAccount).where(CreditAccount.applicant_id == env["newer"].id)
    ).one()
    older_account = db.scalars(
        select(CreditAccount).where(CreditAccount.applicant_id == env["older"].id)
    ).one()
    assert newer_account.is_premium is True
    assert newer_account.current_credits == 300
    # The other row is untouched: no balance is moved from, or granted to, the wrong profile.
    assert older_account.is_premium is False
    assert older_account.current_credits == OLD_BALANCE
