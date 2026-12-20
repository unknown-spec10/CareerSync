"""Idempotency comes before the money checks.

``generate_learning_path`` used to run ``check_eligibility`` (and the 24-hour daily cap)
before the session idempotency lookup. A student who already owned the path for a session
— and had already paid for it — got **402** when their balance was empty, or a daily-cap
rejection once they had generated their limit. Handing back (or restoring) an existing
row is not a new generation, so it must not depend on either check.

Each test owns a private in-memory database; the shared application engine would leave
rows behind for later suites.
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
    LiveDebrief,
    LiveProblem,
    LiveSession,
    SystemConfiguration,
    User,
)
from app.main import app, get_db  # noqa: E402

STUDENT_ID = 701

engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


def _seed(db, *, credits: int = 0):
    db.add(
        User(
            id=STUDENT_ID,
            email="idem.student@example.com",
            password_hash="not-a-real-hash",
            role="student",
            is_active=True,
            is_verified=True,
        )
    )
    db.commit()

    applicant = Applicant(
        user_id=STUDENT_ID,
        applicant_id="app_" + "a" * 32,
        display_name="Idem Student",
    )
    db.add(applicant)
    db.commit()
    db.refresh(applicant)

    account = CreditAccount(
        applicant_id=applicant.id,
        current_credits=credits,
        total_earned=credits,
        # A refill must not mask the zero balance.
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
    session = LiveSession(
        applicant_id=applicant.id,
        problem_id="rate-limiter",
        status="ready",
        overall_score=0.8,
        completed_at=utcnow(),
    )
    db.add(session)
    db.flush()
    db.add(
        LiveDebrief(
            session_id=session.id,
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
    db.refresh(session)

    return applicant, account, session


@pytest.fixture()
def env():
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()

    applicant, account, session = _seed(db)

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
        }
    finally:
        app.dependency_overrides.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)


def _add_path(db, applicant, session, *, trashed: bool = False) -> LearningPath:
    path = LearningPath(
        applicant_id=applicant.id,
        generated_from="interview",
        source_session_id=str(session.id),
        skill_gaps={"DBMS": "weak"},
        is_deleted=trashed,
        deleted_at=utcnow() if trashed else None,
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
    return path


def _assert_no_charge(db, account):
    db.refresh(account)
    assert account.current_credits == 0
    assert (
        db.scalar(
            select(func.count()).select_from(CreditTransaction).filter_by(transaction_type="spend")
        )
        == 0
    )


def test_zero_credit_student_gets_an_existing_path_back(env):
    """The regression: eligibility used to answer 402 for a path already paid for."""
    db, client = env["db"], env["client"]
    path = _add_path(db, env["applicant"], env["session"])

    response = client.post(f"/api/interview/generate-learning-path/{env['session'].id}")

    assert response.status_code == 200, response.text
    assert response.json() == {
        "path_id": path.id,
        "already_exists": True,
        "generation_source": "llm_generated",
    }
    _assert_no_charge(db, env["account"])


def test_zero_credit_student_gets_a_trashed_path_restored(env):
    db, client = env["db"], env["client"]
    path = _add_path(db, env["applicant"], env["session"], trashed=True)

    response = client.post(f"/api/interview/generate-learning-path/{env['session'].id}")

    assert response.status_code == 200, response.text
    assert response.json() == {
        "path_id": path.id,
        "already_exists": True,
        "generation_source": "llm_generated",
    }
    db.refresh(path)
    assert path.is_deleted is False
    assert path.deleted_at is None

    detail = client.get(f"/api/learning-paths/{path.id}")
    assert detail.status_code == 200, detail.text
    _assert_no_charge(db, env["account"])


def test_zero_credit_student_without_a_path_still_gets_402(env):
    """The idempotency short-circuit must not bypass eligibility for real work."""
    client = env["client"]

    response = client.post(f"/api/interview/generate-learning-path/{env['session'].id}")

    assert response.status_code == 402, response.text
    detail = response.json()["detail"]
    assert isinstance(detail, dict)
    assert "credit" in detail["message"].lower()
    assert detail["reason"] == "insufficient_credits"


def test_the_daily_cap_does_not_block_an_existing_path(env):
    db, client = env["db"], env["client"]
    path = _add_path(db, env["applicant"], env["session"])

    # A cap of 1 with one path created today: a new generation would be rejected, a
    # lookup of the row that already exists must not be.
    db.add(SystemConfiguration(key="learning_path_daily_limit", value=1))
    db.commit()

    response = client.post(f"/api/interview/generate-learning-path/{env['session'].id}")

    assert response.status_code == 200, response.text
    assert response.json() == {
        "path_id": path.id,
        "already_exists": True,
        "generation_source": "llm_generated",
    }
