"""A failed refresh must not erase the rows it was about to replace.

`persist_recommendations` owns the delete-then-insert and only runs after the
pipeline succeeds. The route must never pre-delete: a provider/service failure
would then answer 500 with an empty list that a credit refund cannot restore.
"""

import asyncio
import datetime
import sys
from pathlib import Path

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

import app.recommendation.service as recommendation_service_module  # noqa: E402
import app.routers.recommendations as reco_router  # noqa: E402
from app.core.time import utcnow  # noqa: E402
from app.db import (  # noqa: E402
    Applicant,
    Base,
    Employer,
    Job,
    JobRecommendation,
    LLMParsedRecord,
    User,
)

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
    previous_factory = reco_router._PIPELINE_SESSION_FACTORY
    reco_router._PIPELINE_SESSION_FACTORY = TestingSessionLocal
    try:
        yield session
    finally:
        reco_router._GENERATION_LOCKS.clear()
        reco_router._PIPELINE_SESSION_FACTORY = previous_factory
        session.close()
        Base.metadata.drop_all(bind=engine)


def _seed_two_rows(db):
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
        applicant_id="app_failedgen",
        display_name="Owner",
    )
    db.add_all([user, applicant])
    db.flush()
    db.add(LLMParsedRecord(applicant_id=applicant.id, raw_llm_output={}, normalized={}))
    employer = Employer(company_name="Fail Co")
    db.add(employer)
    db.flush()
    jobs = [
        Job(
            employer_id=employer.id,
            title=f"Role {i}",
            status="approved",
            expires_at=utcnow() + datetime.timedelta(days=30),
        )
        for i in range(2)
    ]
    db.add_all(jobs)
    db.flush()
    for job, score in zip(jobs, (88.0, 66.0)):
        db.add(
            JobRecommendation(
                applicant_id=applicant.id,
                job_id=job.id,
                score=score,
                # Older than the refresh cooldown: no charge/bypass is needed for
                # this test, so the failing generation is the only thing exercised.
                computed_at=utcnow() - datetime.timedelta(days=2),
                engine_version="v2",
            )
        )
    db.commit()
    db.refresh(applicant)
    rows = db.scalars(
        select(JobRecommendation)
        .where(JobRecommendation.applicant_id == applicant.id)
        .order_by(JobRecommendation.id)
    ).all()
    return user, applicant, [(row.id, row.score) for row in rows]


def test_failed_generation_answers_500_and_keeps_the_existing_rows(db, monkeypatch):
    user, applicant, before = _seed_two_rows(db)
    assert len(before) == 2

    class FailingService:
        def __init__(self, worker_db):
            self.db = worker_db

        def get_recommendations(self, applicant_id):
            raise RuntimeError("generation exploded")

    monkeypatch.setattr(recommendation_service_module, "RecommendationService", FailingService)

    with pytest.raises(HTTPException) as exc:
        asyncio.run(
            reco_router.generate_recommendations_for_applicant(
                applicant.id, False, db=db, current_user=user
            )
        )

    assert exc.value.status_code == 500
    assert exc.value.detail == "Failed to generate recommendations"

    db.expire_all()
    after = [
        (row.id, row.score)
        for row in db.scalars(
            select(JobRecommendation)
            .where(JobRecommendation.applicant_id == applicant.id)
            .order_by(JobRecommendation.id)
        ).all()
    ]
    assert after == before, "a failed generation must leave both rows untouched"
