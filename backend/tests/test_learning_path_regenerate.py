"""A trashed learning path is never handed out as a live one.

Soft delete is two columns on ``learning_paths`` (``is_deleted``/``deleted_at``, see
:mod:`app.learning.paths`), and ``GET /api/learning-paths/{path_id}`` answers 404 once
``is_deleted`` is set. Two readers ignored that:

* the generator's session idempotency lookup returned the trashed row, so
  ``POST /api/interview/generate-learning-path/{session_id}`` answered 200
  ``{path_id, already_exists: true}`` for an id whose detail GET 404s — the frontend then
  opens an existing path it cannot fetch.

Filtering the trashed row out and inserting a new one cannot work: the unique index on
``learning_paths.source_session_id`` makes the insert raise ``IntegrityError``. Regenerating
therefore *restores* the row in place (the student already paid for it, and the session's one
path is the idempotency contract). (The results-payload half of the original bug retired
with the written flow; the debrief page links only ids the trigger actually returns.)

Every test owns a private in-memory database; the shared application engine would leave rows
behind for later suites.
"""

from __future__ import annotations

import datetime
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import app.api_deps as api_deps  # noqa: E402
from app.auth import get_current_user, get_current_user_optional  # noqa: E402
from app.core.time import utcnow  # noqa: E402
from app.db import (  # noqa: E402
    Applicant,
    Base,
    CreditAccount,
    CreditTransaction,
    CreditUsageStats,
    LearningPath,
    LiveProblem,
    LiveSession,
    User,
)
from app.learning import generator as generator_module  # noqa: E402
from app.main import app, get_db  # noqa: E402

STUDENT_ID = 601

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

    db.add(
        User(
            id=STUDENT_ID,
            email="regenerate.student@example.com",
            password_hash="not-a-real-hash",
            role="student",
            is_active=True,
            is_verified=True,
        )
    )
    db.commit()

    applicant = Applicant(
        user_id=STUDENT_ID,
        applicant_id="app_" + "f" * 32,
        display_name="Regenerate Student",
    )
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

    db.add(LiveProblem(id="rate-limiter", title="Rate Limiter", statement="s"))
    db.commit()
    session = LiveSession(
        applicant_id=applicant.id,
        problem_id="rate-limiter",
        status="ready",
        overall_score=0.8,
    )
    db.add(session)
    db.commit()
    db.refresh(session)

    path = LearningPath(
        applicant_id=applicant.id,
        generated_from="interview",
        source_session_id=str(session.id),
        skill_gaps={"DBMS": "weak"},
        is_deleted=True,
        deleted_at=utcnow(),
        recommended_courses=[],
        recommended_projects=[],
        practice_problems=[],
        topics_outline=[],
        priority_skills=["DBMS"],
        status="active",
        progress_percentage=0.0,
    )
    db.add(path)
    db.commit()
    db.refresh(path)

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
        yield {
            "client": client,
            "db": db,
            "applicant": applicant,
            "account": account,
            "session": session,
            "path": path,
        }
    finally:
        app.dependency_overrides.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)


def _keep_generation_offline(monkeypatch) -> None:
    """No provider key, no search, no LLM: a restore must not run the pipeline at all."""
    monkeypatch.setattr(generator_module.settings, "YOUTUBE_DATA_API_KEY", "")

    def _must_not_regenerate(**kwargs):
        raise AssertionError("a trashed path must be restored, not regenerated")

    monkeypatch.setattr(generator_module, "diagnose_objectives", _must_not_regenerate)
    monkeypatch.setattr(generator_module, "assemble_curriculum", _must_not_regenerate)


def test_regenerating_a_trashed_path_restores_it_for_the_detail_get(env, monkeypatch):
    """The POST answer must be an id the detail GET actually serves."""
    _keep_generation_offline(monkeypatch)
    db = env["db"]

    response = env["client"].post(f"/api/interview/generate-learning-path/{env['session'].id}")

    assert response.status_code == 200, response.text
    assert response.json() == {
        "path_id": env["path"].id,
        "already_exists": True,
        "generation_source": "llm_generated",
    }

    detail = env["client"].get(f"/api/learning-paths/{response.json()['path_id']}")
    assert detail.status_code == 200, (
        "the trigger returned an id whose detail read 404s: " + detail.text
    )
    assert detail.json()["id"] == env["path"].id
    assert detail.json()["is_deleted"] is False
    assert detail.json()["deleted_at"] is None
    assert detail.json()["skill_gaps"] == {"DBMS": "weak"}
    assert "session_id" not in detail.json()["skill_gaps"]

    # Restored in place: one row for the session, and the existing charge is not repeated.
    assert [row.id for row in db.scalars(select(LearningPath)).all()] == [env["path"].id]
    assert (
        db.scalar(
            select(func.count()).select_from(CreditTransaction).filter_by(transaction_type="spend")
        )
        == 0
    )
    db.refresh(env["account"])
    assert env["account"].current_credits == 50
