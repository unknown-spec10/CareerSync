"""The answer evaluator must not hold a database transaction across the LLM call.

``run_evaluation`` used to SELECT the question, answer, session and history, then call the
chat provider with that read transaction (and SQLite's write lock) still open, for the
provider's latency plus every retry sleep. The fix captures the values the call needs,
ends the transaction, calls the provider, then writes in a short transaction.

The fake provider asserts the invariant directly: ``db.in_transaction()`` must be False
at the instant the network call is made. Error handling is pinned too: a provider failure
still marks the answer ``evaluation_failed``.
"""
from __future__ import annotations

import datetime
import uuid

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.db import (
    Applicant,
    Base,
    InterviewAnswer,
    InterviewQuestion,
    InterviewSession,
)
from app.interview import evaluator as evaluator_module
from app.interview.evaluator import run_evaluation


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
    applicant = Applicant(applicant_id="app_" + "e" * 32, display_name="Eval")
    db.add(applicant)
    db.commit()
    db.refresh(applicant)

    interview = InterviewSession(
        id=str(uuid.uuid4()),
        applicant_id=applicant.id,
        interview_type="technical",
        difficulty="medium",
        total_questions=1,
        status="active",
    )
    db.add(interview)
    db.commit()

    question = InterviewQuestion(
        id=str(uuid.uuid4()),
        session_id=interview.id,
        order_index=0,
        question_text="Explain indexes.",
        skill_tag="DBMS",
        difficulty_level="medium",
        expected_keywords=["B-tree"],
    )
    db.add(question)
    db.commit()

    answer = InterviewAnswer(
        id=str(uuid.uuid4()),
        session_id=interview.id,
        question_id=question.id,
        answer_text="They make reads faster.",
        status="pending_evaluation",
    )
    db.add(answer)
    db.commit()
    return interview, question, answer


def _patch_finalizer(monkeypatch):
    """The finalize branch updates candidate intelligence; keep it off the LLM."""
    monkeypatch.setattr(
        "app.interview.candidate_intelligence.generate_longitudinal_profile",
        lambda *args, **kwargs: None,
    )


def test_provider_call_runs_with_no_open_transaction(db, monkeypatch):
    interview, question, answer = _seed(db)
    observed = {}

    def fake_evaluate(**kwargs):
        # The invariant under test: the read transaction is closed before the network.
        observed["in_transaction"] = db.in_transaction()
        observed["kwargs"] = kwargs
        return {
            "score": 0.4,
            "feedback": "ok",
            "strength": "clear",
            "missing_concepts": ["B-tree"],
            "hint_for_next": "mention B-tree",
        }

    monkeypatch.setattr(evaluator_module, "_evaluate_with_llm", fake_evaluate)
    _patch_finalizer(monkeypatch)

    run_evaluation(interview.id, question.id, answer.id, db)

    assert observed["in_transaction"] is False
    assert observed["kwargs"]["question_text"] == "Explain indexes."
    assert observed["kwargs"]["expected_keywords"] == ["B-tree"]

    db.refresh(answer)
    assert answer.status == "evaluated"
    assert answer.score == 0.4
    assert answer.feedback == "ok"
    assert answer.evaluated_at is not None

    db.refresh(interview)
    assert interview.status == "completed"
    assert interview.overall_score == 0.4


def test_provider_failure_still_marks_the_answer_failed(db, monkeypatch):
    interview, question, answer = _seed(db)
    observed = {}

    def failing_evaluate(**kwargs):
        observed["in_transaction"] = db.in_transaction()
        raise RuntimeError("provider down")

    monkeypatch.setattr(evaluator_module, "_evaluate_with_llm", failing_evaluate)
    _patch_finalizer(monkeypatch)

    run_evaluation(interview.id, question.id, answer.id, db)

    assert observed["in_transaction"] is False
    db.refresh(answer)
    assert answer.status == "evaluation_failed"
    db.refresh(interview)
    assert interview.status == "active"
