"""An interview that cannot be charged must not be started for free.

`start_interview` created the session and its questions, then wrapped `spend_credits` in
`except Exception: logger.warning(...)` and returned success. On a single instance with
concurrency 8, a lost race, a retry, or `SQLITE_BUSY` turned the only spend control into a
free session with no ledger row.

Now the session is abandoned and the request answers 402.
"""
from __future__ import annotations

import datetime
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.main import app, get_current_user_optional, get_db  # noqa: E402
from app.auth import get_current_user  # noqa: E402
from app.core.credit_service import CreditService  # noqa: E402
from app.db import (  # noqa: E402
    Applicant,
    Base,
    CreditAccount,
    InterviewSession,
    LLMParsedRecord,
    User,
)
from app.interview import sessions as sessions_module  # noqa: E402
from app.api_deps import get_db as interview_get_db  # noqa: E402

STUDENT_ID = 1
NUM_QUESTIONS = 5

engine = create_engine("sqlite:///:memory:", connect_args={"check_same_thread": False},
                       poolclass=StaticPool)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


def _questions(**_kwargs):
    return [
        {
            "question_text": f"Question {index}",
            "skill_tag": "Python",
            "difficulty_level": "medium",
            "is_reserve": False,
            "question_type": "conceptual",
            "expected_keywords": [],
        }
        for index in range(NUM_QUESTIONS)
    ]


@pytest.fixture()
def env(monkeypatch):
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()
    db.add(User(id=STUDENT_ID, email="student@example.com", password_hash="x", role="student",
                name="Student", is_active=True, is_verified=True))
    db.commit()
    applicant = Applicant(user_id=STUDENT_ID, applicant_id="app_charge", display_name="Student")
    db.add(applicant)
    db.commit()
    db.refresh(applicant)
    db.add(CreditAccount(
        applicant_id=applicant.id,
        current_credits=60,
        weekly_credit_limit=60,
        total_earned=60,
        total_spent=0,
        is_premium=False,
        last_refill_at=datetime.datetime.utcnow(),
        next_refill_at=datetime.datetime.utcnow() + datetime.timedelta(days=7),
    ))
    db.add(LLMParsedRecord(
        applicant_id=applicant.id,
        normalized={
            "personal": {"name": "Student"},
            "skills": [{"name": "Python", "level": "intermediate"}],
            "education": [],
            "experience": [],
            "projects": [],
        },
        raw_llm_output={},
        parse_status="accepted",
        needs_review=False,
    ))
    db.commit()

    # No provider, no network: canned questions.
    monkeypatch.setattr(sessions_module, "generate_questions", _questions)

    def override_db():
        yield db

    def override_user():
        return db.query(User).filter(User.id == STUDENT_ID).first()

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[interview_get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user
    app.dependency_overrides[get_current_user_optional] = override_user
    client = TestClient(app)
    try:
        yield {"db": db, "client": client, "applicant": applicant}
    finally:
        app.dependency_overrides.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)


def _start(client):
    return client.post("/api/interview/start", json={
        "interview_type": "technical",
        "difficulty": "medium",
        "num_questions": NUM_QUESTIONS,
    })


def test_a_failed_charge_abandons_the_session_and_returns_402(env, monkeypatch):
    def boom(*_args, **_kwargs):
        raise RuntimeError("simulated charge failure")

    monkeypatch.setattr(CreditService, "spend_credits", boom)

    response = _start(env["client"])

    assert response.status_code == 402, f"{response.status_code}: {response.text}"

    sessions = env["db"].query(InterviewSession).filter(
        InterviewSession.applicant_id == env["applicant"].id
    ).all()
    assert sessions, "the session row is created before the charge"
    assert all(s.status == "abandoned" for s in sessions), (
        f"expected an abandoned session, got {[s.status for s in sessions]}"
    )


def test_a_successful_charge_starts_the_session(env):
    response = _start(env["client"])

    assert response.status_code == 200, f"{response.status_code}: {response.text}"
    assert response.json()["session_id"]

    sessions = env["db"].query(InterviewSession).filter(
        InterviewSession.applicant_id == env["applicant"].id
    ).all()
    assert len(sessions) == 1
    assert sessions[0].status == "active"

    account = env["db"].query(CreditAccount).filter(
        CreditAccount.applicant_id == env["applicant"].id
    ).first()
    env["db"].refresh(account)
    assert account.current_credits == 60 - NUM_QUESTIONS
