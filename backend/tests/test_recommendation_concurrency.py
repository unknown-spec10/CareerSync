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

import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import sessionmaker

from app.routers.recommendations import _generation_lock
from app.db import Base, JobRecommendation
from app.db.helpers import ensure_schema_shims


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
        return [row[0] for row in connection.execute(
            text("SELECT name FROM sqlite_master WHERE type='index' "
                 "AND tbl_name='job_recommendations'"))]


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
