"""C12: the credit-ledger read is bounded.

``GET /api/credits/transactions`` took ``limit`` as a bare ``int`` with no validation, so
``?limit=-1`` reached the query as SQLite's ``LIMIT -1`` ("no limit") and the route
serialised the whole ledger. Measured against the 5,000-row fixture below, before the fix:
**961,325 B** for the ``limit=-1`` response in 192.75 ms, against **9,303 B** / 11.4 ms for
the default page. It now takes ``skip``/``limit`` with FastAPI validation — ``limit`` is
1–100 (default 50) and ``skip`` is non-negative — so out-of-range values are a 422 instead
of an unbounded read.

The default stays at 50 rather than the jobs/admin 20: ``TransactionHistoryPage`` fetches
with no parameters and sums the rows it receives for its totals card, so a smaller default
would silently shrink those totals. Only the ceiling changes.
"""

from __future__ import annotations

import datetime as dt
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, delete, desc, func, insert, select, text
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import app.api_deps as api_deps  # noqa: E402
from app.auth import get_current_user, get_current_user_optional  # noqa: E402
from app.core.time import utcnow  # noqa: E402
from app.db import Applicant, Base, CreditAccount, CreditTransaction, User  # noqa: E402
from app.main import app, get_db  # noqa: E402

STUDENT_ID = 701
ROW_COUNT = 5_000
URL = "/api/credits/transactions"

# What CreditTransactionResponse serves; the history page renders these and nothing else.
ROW_FIELDS = {
    "id",
    "transaction_type",
    "amount",
    "balance_after",
    "activity_type",
    "description",
    "created_at",
}

engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


@pytest.fixture(scope="module")
def env():
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()

    db.add(
        User(
            id=STUDENT_ID,
            email="c12.student@example.com",
            password_hash="not-a-real-hash",
            role="student",
            is_active=True,
            is_verified=True,
        )
    )
    db.commit()

    applicant = Applicant(
        user_id=STUDENT_ID,
        applicant_id="app_" + "d" * 32,
        display_name="C12 Student",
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

    # Five thousand rows in the shape the demo ledger accumulates. Distinct minutes keep
    # the `created_at DESC` page deterministic.
    newest = utcnow()
    db.execute(
        insert(CreditTransaction),
        [
            {
                "account_id": account.id,
                "transaction_type": "spend" if index % 2 else "refund",
                "amount": -5 if index % 2 else 5,
                "balance_after": 60 - (index % 20),
                "activity_type": "full_interview",
                "description": f"Ledger row {index:05d}",
                "created_at": newest - dt.timedelta(minutes=index),
            }
            for index in range(ROW_COUNT)
        ],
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

    client = TestClient(app)
    try:
        yield {"client": client, "db": db, "account": account}
    finally:
        app.dependency_overrides.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)


def _newest_ids(db, count: int) -> list[int]:
    return [
        row.id
        for row in db.scalars(
            select(CreditTransaction).order_by(desc(CreditTransaction.created_at)).limit(count)
        ).all()
    ]


def test_default_page_is_the_fifty_newest_rows(env):
    response = env["client"].get(URL)

    assert response.status_code == 200, response.text
    body = response.json()
    assert len(body) == 50
    assert [row["id"] for row in body] == _newest_ids(env["db"], 50)
    stamps = [row["created_at"] for row in body]
    assert stamps == sorted(stamps, reverse=True)


def test_limit_is_capped_at_one_hundred(env):
    response = env["client"].get(URL, params={"limit": 100})

    assert response.status_code == 200, response.text
    assert len(response.json()) == 100


@pytest.mark.parametrize(
    "params",
    [
        {"limit": 0},
        {"limit": -1},
        {"limit": 101},
        {"limit": 100000},
        {"skip": -1},
    ],
)
def test_out_of_range_pagination_is_a_validation_error(env, params):
    response = env["client"].get(URL, params=params)

    assert response.status_code == 422, response.text


def test_the_page_is_ordered_by_the_account_created_index(env):
    """No temp B-tree: the index must serve the account filter and the date order.

    ``idx_account_type_date`` leads with ``account_id`` but then ``activity_type``,
    so it cannot satisfy ``ORDER BY created_at`` unless the activity is constrained.
    Before ``ix_credit_transactions_account_created``, SQLite sorted the account's
    history into a temp B-tree (0.66 ms -> 0.12 ms at these 5,000 rows).
    """
    plan = (
        env["db"]
        .execute(
            text(
                "EXPLAIN QUERY PLAN "
                "SELECT id, transaction_type, amount, balance_after, activity_type, "
                "description, created_at FROM credit_transactions "
                "WHERE account_id = :account_id "
                "ORDER BY created_at DESC LIMIT 50 OFFSET 0"
            ),
            {"account_id": env["account"].id},
        )
        .all()
    )
    details = [row[-1] for row in plan]
    assert any("ix_credit_transactions_account_created" in detail for detail in details), details
    assert not any("TEMP B-TREE" in detail for detail in details), details


def test_the_ledger_is_never_serialised_whole(env):
    """The pre-fix default was unbounded: 961,325 B for these 5,000 rows."""
    response = env["client"].get(URL)

    assert response.status_code == 200, response.text
    assert len(response.json()) == 50
    assert len(response.content) < 20_000, len(response.content)
    # Bounded page, intact ledger: nothing was deleted to make the response small.
    assert env["db"].scalar(select(func.count()).select_from(CreditTransaction)) == ROW_COUNT


def test_skip_walks_the_history_in_the_same_order_without_overlap(env):
    first = env["client"].get(URL, params={"skip": 0, "limit": 50})
    second = env["client"].get(URL, params={"skip": 50, "limit": 50})

    assert first.status_code == 200, first.text
    assert second.status_code == 200, second.text
    first_ids = [row["id"] for row in first.json()]
    second_ids = [row["id"] for row in second.json()]
    assert len(first_ids) == len(second_ids) == 50
    assert set(first_ids).isdisjoint(second_ids)
    assert first_ids + second_ids == _newest_ids(env["db"], 100)


def test_the_response_shape_is_unchanged(env):
    response = env["client"].get(URL)

    assert response.status_code == 200, response.text
    body = response.json()
    assert len(body) == 50
    for row in body:
        assert set(row) == ROW_FIELDS, row


def test_rows_from_another_applicants_account_are_never_served(env):
    """The account filter must be enforced, not just applied after the query.

    A distinctive row on a second account used to be reachable whenever the
    caller's own account was absent from the query; pin it while both accounts
    exist in the same database.
    """
    db = env["db"]
    marker = "FOREIGN-ACCOUNT-MARKER"
    other = User(
        id=STUDENT_ID + 1,
        email="c12.other@example.com",
        password_hash="x",
        role="student",
        is_active=True,
        is_verified=True,
    )
    db.add(other)
    db.commit()
    db.refresh(other)
    foreign_applicant = Applicant(
        user_id=other.id,
        applicant_id="app_" + "f" * 32,
        display_name="C12 Other",
    )
    db.add(foreign_applicant)
    db.commit()
    db.refresh(foreign_applicant)
    foreign_account = CreditAccount(
        applicant_id=foreign_applicant.id,
        current_credits=999,
        total_earned=999,
        next_refill_at=utcnow() + dt.timedelta(days=7),
    )
    db.add(foreign_account)
    db.commit()
    db.refresh(foreign_account)
    foreign_tx = CreditTransaction(
        account_id=foreign_account.id,
        transaction_type="bonus",
        amount=999,
        balance_after=999,
        activity_type="bonus_credits",
        description=marker,
        created_at=utcnow(),
    )
    db.add(foreign_tx)
    db.commit()

    try:
        response = env["client"].get(URL, params={"limit": 100})
        assert response.status_code == 200, response.text
        body = response.json()
        assert all(row["description"] != marker for row in body), body
        assert all(row["id"] != foreign_tx.id for row in body)

        own_ids = {
            row.id: row.balance_after
            for row in db.scalars(
                select(CreditTransaction).where(CreditTransaction.account_id == env["account"].id)
            ).all()
        }
        assert body, "the caller's own history must still be served"
        assert all(row["id"] in own_ids for row in body), "a foreign row was served"
        assert all(row["balance_after"] == own_ids[row["id"]] for row in body), (
            "a served balance_after does not belong to the caller's account"
        )
    finally:
        db.execute(
            delete(CreditTransaction).where(CreditTransaction.account_id == foreign_account.id),
            execution_options={"synchronize_session": False},
        )
        db.execute(
            delete(CreditAccount).where(CreditAccount.id == foreign_account.id),
            execution_options={"synchronize_session": False},
        )
        db.execute(
            delete(Applicant).where(Applicant.id == foreign_applicant.id),
            execution_options={"synchronize_session": False},
        )
        db.execute(
            delete(User).where(User.id == other.id),
            execution_options={"synchronize_session": False},
        )
        db.commit()
