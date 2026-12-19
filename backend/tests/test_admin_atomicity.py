"""Admin writes commit atomically with their audit row; credit floors are SQL guards.

Two regressions are pinned here:

* the user-active, job-transition and forced-delete handlers used to commit the
  write first and call ``_write_audit`` afterwards, whose own commit swallowed
  failures — an unaudited privileged write that still answered 200;
* the credit adjustment checked ``account.current_credits`` in Python while
  ``add_bonus_credits`` applied a signed delta with an unconditional UPDATE. A
  stale ORM read could therefore drive the balance negative.

Run standalone::

    cd backend && pytest tests/test_admin_atomicity.py -q
"""

from __future__ import annotations

import sys
from datetime import timedelta
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event, func, select, update
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.auth import get_current_user  # noqa: E402
from app.core.time import utcnow  # noqa: E402
from app.db import (  # noqa: E402
    Applicant,
    AuditLog,
    Base,
    CreditAccount,
    CreditTransaction,
    Employer,
    Job,
    User,
)
from app.main import app, get_db  # noqa: E402

ADMIN_ID = 1
STUDENT_ID = 2

engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


@pytest.fixture()
def env():
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()
    db.add_all(
        [
            User(
                id=ADMIN_ID,
                email="admin@example.com",
                password_hash="x",
                role="admin",
                name="Admin",
                is_active=True,
                is_verified=True,
            ),
            User(
                id=STUDENT_ID,
                email="student@example.com",
                password_hash="x",
                role="student",
                name="Student",
                is_active=True,
                is_verified=True,
            ),
        ]
    )
    db.flush()
    applicant = Applicant(user_id=STUDENT_ID, applicant_id="app_atomic", display_name="Student")
    db.add(applicant)
    db.flush()  # applicant.id is the integer FK; the opaque applicant_id is not it
    db.add(
        CreditAccount(
            applicant_id=applicant.id,
            current_credits=100,
            total_earned=100,
            total_spent=0,
            next_refill_at=utcnow() + timedelta(days=7),
        )
    )
    employer = Employer(user_id=None, company_name="Acme")
    db.add(employer)
    db.flush()
    job = Job(employer_id=employer.id, title="Pending", status="pending")
    db.add(job)
    db.commit()
    db.refresh(applicant)

    state = {"user_id": ADMIN_ID}

    def override_db():
        yield db

    def override_user():
        return db.scalars(select(User).where(User.id == state["user_id"])).first()

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user
    # A failed audit flush surfaces as a 500 instead of raising in the test process.
    client = TestClient(app, raise_server_exceptions=False)
    try:
        yield {
            "db": db,
            "client": client,
            "applicant_id": applicant.id,
            "job_id": job.id,
        }
    finally:
        app.dependency_overrides.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)


@pytest.mark.parametrize("operation", ["deactivate", "approve_job", "force_delete"])
def test_privileged_write_rolls_back_when_audit_insert_fails(env, operation):
    """A failed audit row must not leave the write committed and unaudited."""
    db = env["db"]
    client = env["client"]

    def _audit_unavailable(_mapper, _connection, _target):
        raise RuntimeError("audit sink unavailable")

    event.listen(AuditLog, "before_insert", _audit_unavailable)
    try:
        if operation == "deactivate":
            response = client.patch(f"/api/admin/users/{STUDENT_ID}", json={"is_active": False})
        elif operation == "approve_job":
            response = client.post(f"/api/admin/jobs/{env['job_id']}/approve")
        else:
            response = client.delete(f"/api/admin/users/{STUDENT_ID}", params={"force": "true"})
    finally:
        event.remove(AuditLog, "before_insert", _audit_unavailable)

    assert response.status_code == 500, response.text
    db.expire_all()
    if operation == "deactivate":
        user = db.scalars(select(User).where(User.id == STUDENT_ID)).one()
        assert user.is_active is True, "the deactivation was committed without its audit row"
    elif operation == "approve_job":
        job = db.scalars(select(Job).where(Job.id == env["job_id"])).one()
        assert job.status == "pending", "the approval was committed without its audit row"
    else:
        assert db.scalars(select(User).where(User.id == STUDENT_ID)).first() is not None, (
            "the delete was committed without its audit row"
        )
        assert (
            db.scalars(select(Applicant).where(Applicant.user_id == STUDENT_ID)).first() is not None
        )
    assert db.scalar(select(func.count()).select_from(AuditLog)) == 0


def test_noop_status_update_never_touches_the_audit_sink(env):
    """L6: a true -> true patch must not even attempt an audit insert."""
    db = env["db"]

    def _audit_unavailable(_mapper, _connection, _target):
        raise RuntimeError("audit sink unavailable")

    event.listen(AuditLog, "before_insert", _audit_unavailable)
    try:
        response = env["client"].patch(f"/api/admin/users/{STUDENT_ID}", json={"is_active": True})
    finally:
        event.remove(AuditLog, "before_insert", _audit_unavailable)

    assert response.status_code == 200, response.text
    assert response.json()["is_active"] is True
    assert db.scalar(select(func.count()).select_from(AuditLog)) == 0


def test_negative_adjustment_is_guarded_in_sql_not_by_a_stale_orm_read(env):
    """A stale in-memory balance must not let an adjustment overdraw the account."""
    db = env["db"]
    account = db.scalars(
        select(CreditAccount).where(CreditAccount.applicant_id == env["applicant_id"])
    ).one()
    assert account.current_credits == 100  # loaded into this session's identity map

    # Change the authoritative database value without expiring the identity map.
    # An advisory `if account.current_credits + amount < 0` check would read the
    # stale 100 and let the -10 through; the SQL WHERE must read 0 instead.
    db.execute(
        update(CreditAccount).where(CreditAccount.id == account.id).values({"current_credits": 0}),
        execution_options={"synchronize_session": False},
    )

    response = env["client"].post(
        "/api/admin/credits/adjust",
        json={
            "applicant_id": env["applicant_id"],
            "amount": -10,
            "reason": "sql floor regression check",
        },
    )
    assert response.status_code == 400, response.text

    db.expire_all()
    account = db.scalars(
        select(CreditAccount).where(CreditAccount.applicant_id == env["applicant_id"])
    ).one()
    assert account.current_credits == 100, "the rejected adjustment was rolled back"
    assert (
        db.scalar(
            select(func.count())
            .select_from(CreditTransaction)
            .where(CreditTransaction.account_id == account.id)
        )
        == 0
    )
    assert (
        db.scalar(
            select(func.count())
            .select_from(AuditLog)
            .where(AuditLog.action == "admin_credit_adjust")
        )
        == 0
    )
