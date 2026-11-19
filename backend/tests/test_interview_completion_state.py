"""A read must not complete the interview it reads.

`GET /api/interview/skill-gap-analysis/{session_id}` called `build_full_results`, which set
`status='completed'`, stamped `completed_at` and committed. Opening gap analysis mid-session
therefore ended the interview: `/answer` then returned 400 "Session is completed" and the
session vanished from the active-session probe.

The fix splits the read model (`compute_results`) from the transition (`finalize_session`), and
`build_full_results` keeps the old combined behaviour for `GET /results`, which *is* the
completion point.

The test uses a private in-memory database: the shared application engine would leave rows (and
connections) behind for later suites.
"""
from __future__ import annotations

import sys
from pathlib import Path

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.db import (  # noqa: E402
    Applicant,
    Base,
    InterviewAnswer,
    InterviewQuestion,
    InterviewSession,
)
from app.interview.service import build_full_results, compute_results, finalize_session  # noqa: E402

engine = create_engine("sqlite:///:memory:", connect_args={"check_same_thread": False},
                       poolclass=StaticPool)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


def _seed(db):
    applicant = Applicant(applicant_id="app_sessionstate", display_name="Session State")
    db.add(applicant)
    db.commit()
    db.refresh(applicant)

    session = InterviewSession(
        applicant_id=applicant.id,
        interview_type="technical",
        difficulty="medium",
        total_questions=1,
        status="active",
    )
    db.add(session)
    db.commit()
    db.refresh(session)

    question = InterviewQuestion(
        session_id=session.id,
        order_index=0,
        question_text="Explain closures.",
        skill_tag="JavaScript",
        difficulty_level="medium",
    )
    db.add(question)
    db.commit()
    db.refresh(question)

    db.add(InterviewAnswer(
        session_id=session.id,
        question_id=question.id,
        answer_text="A closure captures its lexical scope.",
        score=0.8,
        status="evaluated",
    ))
    db.commit()
    return session


@pytest.fixture()
def db():
    Base.metadata.create_all(bind=engine)
    session = TestingSessionLocal()
    try:
        yield session
    finally:
        session.close()
        Base.metadata.drop_all(bind=engine)


def test_compute_results_leaves_an_active_session_active(db):
    session = _seed(db)

    payload = compute_results(session, db)

    assert payload["status"] == "complete"
    assert payload["overall_score"] == 0.8
    db.refresh(session)
    assert session.status == "active", "a read model must not close the session"
    assert session.completed_at is None


def test_compute_results_is_repeatable(db):
    """The skill-gap stream may be opened repeatedly; none of them may transition."""
    session = _seed(db)
    for _ in range(3):
        assert compute_results(session, db)["overall_score"] == 0.8
    db.refresh(session)
    assert session.status == "active"


def test_finalize_session_closes_the_session(db):
    session = _seed(db)

    finalize_session(session, db, 0.8)

    db.refresh(session)
    assert session.status == "completed"
    assert session.overall_score == 0.8
    assert session.completed_at is not None


def test_build_full_results_still_finalizes(db):
    """`GET /results` is the legitimate transition point; its behaviour is unchanged."""
    session = _seed(db)

    payload = build_full_results(session, db)

    assert payload["overall_score"] == 0.8
    db.refresh(session)
    assert session.status == "completed"
