"""Learning-path idempotency uses the indexed column, and a lost insert race is free.

``learning_paths.source_session_id`` was written but never read: the generator found an
existing path by scanning ``skill_gaps`` JSON, so two concurrent requests could both pass
the check, both generate, and both charge. The generator now:

* looks the path up by ``source_session_id`` (the column has a unique index);
* treats the ``IntegrityError`` from the losing insert as "already exists" and returns the
  winner's path without a second charge.

SQLite cannot reliably run two overlapping write transactions in one process, so the race
is reproduced deterministically: the competing request commits its path *between* the
generator's idempotency read and its insert. That is the exact instant the unique index is
there to catch. Every test owns a private in-memory engine.
"""

from __future__ import annotations

import datetime

import pytest
from sqlalchemy import create_engine, func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.core.credit_service import CreditService
from app.core.time import utcnow
from app.db import (
    Applicant,
    Base,
    CreditAccount,
    CreditTransaction,
    CreditUsageStats,
    LearningPath,
    LiveDebrief,
    LiveProblem,
    LiveSession,
)
from app.learning import generator as generator_module
from app.learning.generator import generate_learning_path


@pytest.fixture()
def db():
    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)
    session = sessionmaker(autocommit=False, autoflush=False, bind=engine)()
    try:
        yield session
    finally:
        session.close()
        Base.metadata.drop_all(bind=engine)
        engine.dispose()


def _seed(db):
    applicant = Applicant(applicant_id="app_" + "a" * 32, display_name="LP Test")
    db.add(applicant)
    db.commit()
    db.refresh(applicant)

    account = CreditAccount(
        applicant_id=applicant.id,
        current_credits=50,
        total_earned=50,
        next_refill_at=utcnow() + datetime.timedelta(days=7),
        weekly_credit_limit=60,
    )
    db.add(account)
    db.commit()
    db.refresh(account)
    db.add(CreditUsageStats(account_id=account.id))
    db.commit()

    if db.get(LiveProblem, "rate-limiter") is None:
        db.add(LiveProblem(id="rate-limiter", title="Rate Limiter", statement="s"))
        db.flush()
    interview = LiveSession(
        applicant_id=applicant.id,
        problem_id="rate-limiter",
        status="ready",
        overall_score=0.3,
        completed_at=utcnow(),
    )
    db.add(interview)
    db.flush()
    db.add(
        LiveDebrief(
            session_id=interview.id,
            payload={
                "executive_summary": "Weak on Python concurrency.",
                "rubric": {
                    "problem_solving": {"score": 1, "max": 5, "summary": "Misunderstood the GIL."},
                    "code_quality": {"score": 3, "max": 5, "summary": "Adequate."},
                    "communication": {"score": 3, "max": 5, "summary": "Adequate."},
                    "ai_collaboration": {"score": 3, "max": 5, "summary": "Adequate."},
                },
                "key_moments": [
                    {
                        "id": "m1",
                        "timestamp": "01:00",
                        "headline": "Python GIL gaps",
                        "code_diff": "",
                        "note": "Shallow.",
                    }
                ],
                "study_plan": [{"title": "GIL and threads", "detail": "Rehearse the GIL model."}],
            },
        )
    )
    db.commit()
    db.refresh(interview)
    return applicant, account, interview


def _payload(**kwargs):
    return {
        "roadmap_stages": [
            {
                "week": "Week 1",
                "objective_ref": "O1",
                "skill_focus": "Python",
                "action": "Practise core Python.",
                "why_recommended": "Weakest area.",
                "what_it_achieves": "Idiomatic Python.",
                "video_ref": None,
                "problems": [],
            }
        ],
        "recommended_projects": [
            {
                "title": "CLI tool",
                "description": "Build a small CLI; done when it handles bad input.",
                "skills_practiced": ["Python"],
            }
        ],
    }


def _offline(monkeypatch):
    """Keep the pipeline off the network/LLM regardless of the ambient environment."""
    monkeypatch.setattr(generator_module.settings, "YOUTUBE_DATA_API_KEY", "")
    monkeypatch.setattr(
        generator_module,
        "diagnose_objectives",
        lambda **kw: [
            {
                "id": "O1",
                "title": "Python core",
                "evidence": "",
                "youtube_queries": ["python tutorial", "python explained"],
                "leetcode_tags": ["array"],
                "leetcode_difficulty_hint": "Easy",
                "kind": "coding",
            }
        ],
    )
    monkeypatch.setattr(generator_module, "fetch_leetcode_candidates", lambda *a, **kw: [])


def test_idempotency_reads_the_column_not_the_skill_gaps_json(db, monkeypatch):
    applicant, account, interview = _seed(db)
    existing = LearningPath(
        applicant_id=applicant.id,
        generated_from="interview",
        source_session_id=str(interview.id),
        # Deliberately no "session_id" key: only the column identifies this path.
        skill_gaps={"Python": "weak"},
        status="active",
        progress_percentage=0.0,
    )
    db.add(existing)
    db.commit()
    db.refresh(existing)

    def _must_not_run(**kwargs):
        raise AssertionError("a cached path must be returned before any generation")

    _offline(monkeypatch)
    monkeypatch.setattr(generator_module, "assemble_curriculum", _must_not_run)

    result = generate_learning_path(interview.id, db)

    assert result["already_exists"] is True
    assert result["id"] == existing.id
    assert set(result) == {
        "id",
        "path_id",
        "title",
        "already_exists",
        "skill_gaps",
        "recommended_courses",
        "recommended_projects",
        "practice_problems",
        "topics_outline",
        "priority_skills",
        "status",
        "progress_percentage",
        "completed_items",
        "is_deleted",
        "deleted_at",
        "generation_source",
        "path",
    }
    db.refresh(account)
    assert account.current_credits == 50
    assert (
        db.scalar(
            select(func.count()).select_from(CreditTransaction).filter_by(transaction_type="spend")
        )
        == 0
    )


def test_lost_insert_race_returns_the_winner_without_a_second_charge(db, monkeypatch):
    applicant, account, interview = _seed(db)
    winner: dict[str, LearningPath] = {}

    def _competing_request_wins(**kwargs):
        """Simulate the other request completing between our lookup and our insert."""
        path = LearningPath(
            applicant_id=applicant.id,
            generated_from="interview",
            source_session_id=str(interview.id),
            skill_gaps={"Python": "weak"},
            status="active",
            progress_percentage=0.0,
        )
        db.add(path)
        db.commit()
        db.refresh(path)
        CreditService(db).charge_for_success(
            applicant.id,
            "learning_path_generation",
            10,
            reference_id=path.id,
            description="winner pays",
        )
        winner["path"] = path
        return _payload()

    _offline(monkeypatch)
    monkeypatch.setattr(generator_module, "assemble_curriculum", _competing_request_wins)

    result = generate_learning_path(interview.id, db)

    assert result["already_exists"] is True
    assert result["id"] == winner["path"].id
    assert result["path"]["applicant_id"] == applicant.id
    assert db.scalar(select(func.count()).select_from(LearningPath)) == 1

    db.refresh(account)
    assert account.current_credits == 40, "exactly one 10-credit charge must land"
    spends = db.scalars(select(CreditTransaction).filter_by(transaction_type="spend")).all()
    assert len(spends) == 1
    assert spends[0].reference_id == winner["path"].id


def test_a_fresh_schema_rejects_a_second_path_for_the_same_session(db):
    applicant, _, interview = _seed(db)
    db.add(
        LearningPath(
            applicant_id=applicant.id,
            generated_from="interview",
            source_session_id=str(interview.id),
            skill_gaps={"Python": "weak"},
        )
    )
    db.commit()

    db.add(
        LearningPath(
            applicant_id=applicant.id,
            generated_from="interview",
            source_session_id=str(interview.id),
            skill_gaps={"Python": "weak"},
        )
    )
    with pytest.raises(IntegrityError):
        db.commit()
    db.rollback()
