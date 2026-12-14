"""Regression tests for recommendation generation concurrency.

The cooldown is advisory, not a lock. Two concurrent `POST
/api/applicant/{id}/generate-recommendations` requests used to read the same
`max(computed_at)`, both pass the cooldown check, both charge the 5-credit bypass, and both
run the delete-then-insert — which could persist the same job twice, because
`job_recommendations` had no unique key on `(applicant_id, job_id)`.

Two mechanisms now cover it:

* `_generation_lock()` serializes the read-check-charge-rewrite sequence per applicant within
  the process (the demo runs a single instance);
* a unique index on `(applicant_id, job_id)`, created by `ensure_schema_shims()`, is the
  backstop if a second process ever exists.
"""

from __future__ import annotations

import asyncio
import datetime
import threading

import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import sessionmaker

import app.recommendation.service as recommendation_service_module
import app.routers.recommendations as reco_router
from app.core.time import utcnow
from app.db import (
    Applicant,
    Base,
    CreditAccount,
    CreditTransaction,
    Employer,
    Job,
    JobRecommendation,
    LLMParsedRecord,
    User,
)
from app.db.helpers import ensure_schema_shims
from app.routers.recommendations import _generation_lock

# --------------------------------------------------------------- the lock


def test_the_same_applicant_shares_one_lock():
    assert _generation_lock(101) is _generation_lock(101)


def test_different_applicants_get_different_locks():
    assert _generation_lock(201) is not _generation_lock(202)


def test_the_lock_serializes_overlapping_work():
    """Two concurrent sections for one applicant must not overlap."""
    state = {"active": 0, "max_active": 0}

    async def work():
        async with _generation_lock(303):
            state["active"] += 1
            state["max_active"] = max(state["max_active"], state["active"])
            await asyncio.sleep(0.05)
            state["active"] -= 1

    async def scenario():
        await asyncio.gather(work(), work(), work())

    asyncio.run(scenario())
    assert state["max_active"] == 1, "generation sections ran concurrently"


# --------------------------------------------------------------- the index


@pytest.fixture()
def scratch_db():
    """Schema without the shims, so a test can create duplicates first."""
    engine = create_engine("sqlite://", future=True)
    Base.metadata.create_all(bind=engine)
    session = sessionmaker(bind=engine, future=True)()
    try:
        yield engine, session
    finally:
        session.close()
        engine.dispose()


def _recommendation(session, applicant_id: int, job_id: int):
    session.add(JobRecommendation(applicant_id=applicant_id, job_id=job_id, score=1.0))
    session.commit()


def _indexes(engine):
    with engine.connect() as connection:
        return [
            row[0]
            for row in connection.execute(
                text(
                    "SELECT name FROM sqlite_master WHERE type='index' "
                    "AND tbl_name='job_recommendations'"
                )
            )
        ]


def test_duplicate_recommendation_rows_are_rejected_after_the_shim(scratch_db):
    engine, session = scratch_db
    ensure_schema_shims(engine)
    assert "uq_job_recommendations_applicant_job" in _indexes(engine)

    _recommendation(session, 1, 10)
    session.add(JobRecommendation(applicant_id=1, job_id=10, score=2.0))
    with pytest.raises(IntegrityError):
        session.commit()
    session.rollback()


def test_the_same_job_is_allowed_for_two_applicants(scratch_db):
    engine, session = scratch_db
    ensure_schema_shims(engine)
    _recommendation(session, 1, 10)
    _recommendation(session, 2, 10)  # must not raise

    count = session.query(JobRecommendation).filter_by(job_id=10).count()
    assert count == 2


def test_the_shim_dedupes_rows_that_already_exist(scratch_db):
    """A database written before the index existed gets repaired, newest row kept.

    The model now declares the unique index, so a `create_all` database already has it.
    This test therefore drops it first — that is the only way to reproduce the legacy data
    the shim exists to repair.
    """
    engine, session = scratch_db
    with engine.begin() as connection:
        connection.execute(text("DROP INDEX IF EXISTS uq_job_recommendations_applicant_job"))

    _recommendation(session, 1, 10)
    _recommendation(session, 1, 10)  # duplicate, created before the index
    assert session.query(JobRecommendation).count() == 2

    ensure_schema_shims(engine)

    remaining = session.query(JobRecommendation).all()
    assert len(remaining) == 1
    assert remaining[0].applicant_id == 1 and remaining[0].job_id == 10


# ----------------------------------------------- the route holding the lock


@pytest.fixture()
def route_db(tmp_path):
    """File-backed DB so the request sessions and the pipeline worker are isolated."""
    engine = create_engine(
        f"sqlite:///{tmp_path / 'concurrent.db'}",
        connect_args={"check_same_thread": False, "timeout": 10},
    )
    Base.metadata.create_all(engine)
    Session = sessionmaker(autocommit=False, autoflush=False, bind=engine)
    db = Session()
    user = User(
        id=1,
        email="owner@example.com",
        password_hash="x",
        role="student",
        name="Owner",
        is_active=True,
        is_verified=True,
    )
    applicant = Applicant(
        user_id=1,
        applicant_id="app_concurrent0001",
        display_name="Owner",
    )
    db.add_all([user, applicant])
    db.flush()
    db.add(LLMParsedRecord(applicant_id=applicant.id, raw_llm_output={}, normalized={}))
    db.add(
        CreditAccount(
            applicant_id=applicant.id,
            current_credits=20,
            total_earned=20,
            total_spent=0,
            next_refill_at=utcnow() + datetime.timedelta(days=7),
        )
    )
    employer = Employer(company_name="Concurrent Co")
    db.add(employer)
    db.flush()
    job = Job(employer_id=employer.id, title="Dev", status="approved")
    db.add(job)
    db.flush()
    db.add(
        JobRecommendation(
            applicant_id=applicant.id,
            job_id=job.id,
            score=0.5,
            computed_at=utcnow() - datetime.timedelta(hours=1),
        )
    )
    db.commit()
    previous_factory = reco_router._PIPELINE_SESSION_FACTORY
    reco_router._PIPELINE_SESSION_FACTORY = Session
    try:
        yield Session, db, applicant, user, job
    finally:
        reco_router._GENERATION_LOCKS.clear()
        reco_router._PIPELINE_SESSION_FACTORY = previous_factory
        db.close()
        engine.dispose()


def test_two_concurrent_bypass_requests_spend_once(route_db, monkeypatch):
    """H4: the loser of the per-applicant lock reuses the winner's generation.

    The route used to re-read the cooldown only after taking the lock, so both
    requests passed it, both charged 5 credits and both rewrote the rows. Here
    the pipeline blocks on a barrier until the second request is queued on the
    lock; only one charge and one generation may escape.
    """
    Session, db, applicant, user, job = route_db
    started = threading.Event()
    release = threading.Event()
    calls = {"count": 0}

    class BarrierService:
        def __init__(self, worker_db):
            self.db = worker_db

        def get_recommendations(self, applicant_id):
            calls["count"] += 1
            started.set()
            if not release.wait(10):
                raise RuntimeError("the test never released the pipeline")
            self.db.query(JobRecommendation).filter(
                JobRecommendation.applicant_id == applicant_id
            ).delete()
            self.db.add(
                JobRecommendation(
                    applicant_id=applicant_id, job_id=job.id, score=0.5, computed_at=utcnow()
                )
            )
            self.db.commit()
            return {"total": 1}

    monkeypatch.setattr(recommendation_service_module, "RecommendationService", BarrierService)

    async def scenario():
        reco_router._GENERATION_LOCKS.clear()
        lock = reco_router._generation_lock(applicant.id)
        db1, db2 = Session(), Session()
        try:
            first = asyncio.create_task(
                reco_router.generate_recommendations_for_applicant(
                    applicant.id, True, db=db1, current_user=user
                )
            )
            assert await asyncio.to_thread(started.wait, 10), "pipeline never started"
            # The second call takes its pre-lock cooldown snapshot while the
            # first request is blocked inside the lock with the stale rows.
            second = asyncio.create_task(
                reco_router.generate_recommendations_for_applicant(
                    applicant.id, True, db=db2, current_user=user
                )
            )
            for _ in range(500):
                await asyncio.sleep(0.01)
                if lock.locked() and lock._waiters:
                    break
            else:
                pytest.fail("the second request never queued on the generation lock")
            release.set()
            return await asyncio.gather(first, second)
        finally:
            db1.close()
            db2.close()

    first_result, second_result = asyncio.run(scenario())

    assert first_result["credits_spent"] == 5
    assert second_result["credits_spent"] == 0
    assert calls["count"] == 1, "the stale request regenerated a second time"

    db.expire_all()
    account = db.query(CreditAccount).filter(CreditAccount.applicant_id == applicant.id).one()
    assert account.current_credits == 15, "20 -> 15, charged exactly once"
    spends = (
        db.query(CreditTransaction)
        .filter(
            CreditTransaction.activity_type == "recommendation_refresh",
            CreditTransaction.transaction_type == "spend",
        )
        .all()
    )
    assert len(spends) == 1
    assert (
        db.query(JobRecommendation).filter(JobRecommendation.applicant_id == applicant.id).count()
        == 1
    )
