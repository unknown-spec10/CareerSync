"""Unit tests for database maintenance helpers in ``app.background_tasks``."""

from __future__ import annotations

import datetime as dt
import logging
from unittest.mock import MagicMock

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

import app.background_tasks as background_tasks
from app.core.time import utcnow
from app.db import Base, Employer, Job, User

EMPLOYER_USER_ID = 701

engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


@pytest.fixture()
def job_db():
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()

    db.add(
        User(
            id=EMPLOYER_USER_ID,
            email="cleanup.employer@example.com",
            password_hash="not-a-real-hash",
            role="employer",
            name="Cleanup Employer",
            is_active=True,
            is_verified=True,
        )
    )
    db.commit()

    employer = Employer(
        user_id=EMPLOYER_USER_ID,
        company_name="Acme Corp",
    )
    db.add(employer)
    db.commit()
    db.refresh(employer)

    try:
        yield db, employer.id
    finally:
        db.close()
        Base.metadata.drop_all(bind=engine)


def test_cleanup_expired_jobs_async_marks_only_expired_approved_jobs(job_db, monkeypatch, caplog):
    db, employer_id = job_db
    now = utcnow()

    expired_one = Job(
        employer_id=employer_id,
        title="Expired Engineer 1",
        description="Past deadline",
        status="approved",
        expires_at=now - dt.timedelta(days=2),
    )
    expired_two = Job(
        employer_id=employer_id,
        title="Expired Engineer 2",
        description="Just expired",
        status="approved",
        expires_at=now - dt.timedelta(seconds=1),
    )
    active_future = Job(
        employer_id=employer_id,
        title="Active Future Job",
        description="Still open",
        status="approved",
        expires_at=now + dt.timedelta(days=7),
    )
    active_no_expiry = Job(
        employer_id=employer_id,
        title="Open Ended Job",
        description="No expiry date",
        status="approved",
        expires_at=None,
    )
    pending_past = Job(
        employer_id=employer_id,
        title="Pending Past Job",
        description="Never approved",
        status="pending",
        expires_at=now - dt.timedelta(days=5),
    )
    already_expired = Job(
        employer_id=employer_id,
        title="Already Expired Job",
        description="Already transitioned",
        status="expired",
        expires_at=now - dt.timedelta(days=10),
    )
    db.add_all(
        [
            expired_one,
            expired_two,
            active_future,
            active_no_expiry,
            pending_past,
            already_expired,
        ]
    )
    db.commit()

    monkeypatch.setattr(background_tasks, "SessionLocal", TestingSessionLocal)

    with caplog.at_level(logging.INFO, logger=background_tasks.__name__):
        assert background_tasks.cleanup_expired_jobs_async() == 2

    db.expire_all()
    assert db.get(Job, expired_one.id).status == "expired"
    assert db.get(Job, expired_two.id).status == "expired"
    assert db.get(Job, active_future.id).status == "approved"
    assert db.get(Job, active_no_expiry.id).status == "approved"
    assert db.get(Job, pending_past.id).status == "pending"
    assert db.get(Job, already_expired.id).status == "expired"

    completed_records = [
        record
        for record in caplog.records
        if "Background task completed: cleanup_expired_jobs" in record.getMessage()
    ]
    assert len(completed_records) == 1
    assert completed_records[0].details == {"expired_count": 2}

    # Idempotent: a second sweep finds nothing left to expire.
    assert background_tasks.cleanup_expired_jobs_async() == 0


def test_cleanup_expired_jobs_async_rolls_back_closes_and_returns_zero_on_failure(
    monkeypatch, caplog
):
    fake_session = MagicMock()
    fake_session.execute.side_effect = RuntimeError("database locked")
    monkeypatch.setattr(background_tasks, "SessionLocal", lambda: fake_session)

    with caplog.at_level(logging.ERROR, logger=background_tasks.__name__):
        result = background_tasks.cleanup_expired_jobs_async()

    assert result == 0
    fake_session.rollback.assert_called_once_with()
    fake_session.close.assert_called_once_with()
    assert any(
        "Background task failed: cleanup_expired_jobs - database locked" in record.getMessage()
        for record in caplog.records
    )
