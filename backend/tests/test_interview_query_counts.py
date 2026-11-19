"""Statement-count regressions for the two interview N+1s.

* ``start_interview``'s growth context used to lazy-load one question per evaluated
  answer while aggregating weak skills; ``get_weak_skills_for_sessions`` now
  ``contains_eager``-loads the joined question, so the block's query count is constant.
* ``GET /api/interview/history`` used to issue one ``COUNT`` per session; it now runs a
  single grouped count.

The proof is an engine-level ``before_cursor_execute`` listener: the statement count for
1 row and for N rows must be identical (and small). Every test owns a private in-memory
engine; ``SessionLocal`` and ``TestClient`` are not involved.
"""
from __future__ import annotations

import datetime
import uuid

import pytest
from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.db import (
    Applicant,
    Base,
    InterviewAnswer,
    InterviewQuestion,
    InterviewSession,
    User,
)
from app.interview.sessions import _growth_context, get_interview_history
from app.interview.service import get_weak_skills_for_sessions


@pytest.fixture()
def engine():
    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)
    try:
        yield engine
    finally:
        Base.metadata.drop_all(bind=engine)
        engine.dispose()


def _count_statements(engine, fn):
    """Return the SQL statements executed by ``fn(session)``."""
    seen: list[str] = []

    def _before(conn, cursor, statement, parameters, context, executemany):
        seen.append(statement)

    event.listen(engine, "before_cursor_execute", _before)
    session = sessionmaker(autocommit=False, autoflush=False, bind=engine)()
    try:
        fn(session)
    finally:
        session.close()
        event.remove(engine, "before_cursor_execute", _before)
    return seen


def _add_answer(session, interview_id: str, index: int, tag: str = "Python",
                score: float = 0.2) -> None:
    question = InterviewQuestion(
        id=str(uuid.uuid4()),
        session_id=interview_id,
        order_index=index,
        question_text=f"Question {index}",
        skill_tag=tag,
        difficulty_level="medium",
    )
    session.add(question)
    session.flush()
    session.add(InterviewAnswer(
        id=str(uuid.uuid4()),
        session_id=interview_id,
        question_id=question.id,
        answer_text="answer",
        score=score,
        status="evaluated",
    ))


def _completed_session(session, applicant_id: int) -> InterviewSession:
    interview = InterviewSession(
        id=str(uuid.uuid4()),
        applicant_id=applicant_id,
        interview_type="technical",
        difficulty="medium",
        total_questions=1,
        status="completed",
    )
    session.add(interview)
    session.flush()
    return interview


def test_growth_context_statement_count_is_constant(engine):
    def seed():
        session = sessionmaker(bind=engine)()
        applicant = Applicant(applicant_id="app_" + "g" * 32, display_name="Growth")
        session.add(applicant)
        session.commit()
        interview = _completed_session(session, applicant.id)
        _add_answer(session, interview.id, 0)
        session.commit()
        applicant_id = applicant.id
        session.close()
        return applicant_id

    applicant_id = seed()

    def one_answer(session):
        return _growth_context(applicant_id, session)

    def five_answers(session):
        return _growth_context(applicant_id, session)

    first = _count_statements(engine, one_answer)

    session = sessionmaker(bind=engine)()
    interview_id = session.query(InterviewSession).filter_by(
        applicant_id=applicant_id
    ).one().id
    for index in range(1, 5):
        _add_answer(session, interview_id, index)
    session.commit()
    session.close()

    second = _count_statements(engine, five_answers)

    assert len(first) == len(second), (
        f"query count grew with history size: {len(first)} -> {len(second)}"
    )
    assert len(first) <= 4, f"expected a constant handful of statements, got {len(first)}"


def test_weak_skill_aggregation_does_not_lazy_load_questions(engine):
    def seed() -> str:
        session = sessionmaker(bind=engine)()
        applicant = Applicant(applicant_id="app_" + "w" * 32, display_name="Weak")
        session.add(applicant)
        session.commit()
        interview = _completed_session(session, applicant.id)
        _add_answer(session, interview.id, 0)
        session.commit()
        interview_id = interview.id
        session.close()
        return interview_id

    interview_id = seed()

    def aggregate(session):
        return get_weak_skills_for_sessions([interview_id], session)

    first = _count_statements(engine, aggregate)

    session = sessionmaker(bind=engine)()
    for index in range(1, 6):
        _add_answer(session, interview_id, index)
    session.commit()
    session.close()

    second = _count_statements(engine, aggregate)

    assert len(first) == len(second)
    assert len(first) == 1, f"expected one joined query, got {len(first)}"


def test_history_uses_one_grouped_count(engine):
    def seed():
        session = sessionmaker(bind=engine)()
        user = User(
            email="history.count@example.com", password_hash="x", role="student",
            is_active=True, is_verified=True,
        )
        session.add(user)
        session.commit()
        applicant = Applicant(user_id=user.id, applicant_id="app_" + "h" * 32)
        session.add(applicant)
        session.commit()
        interview = _completed_session(session, applicant.id)
        _add_answer(session, interview.id, 0)
        session.commit()
        user_id, applicant_id = user.id, applicant.id
        session.close()
        return user_id, applicant_id

    user_id, applicant_id = seed()

    def history(session):
        user = session.query(User).filter_by(id=user_id).one()
        return get_interview_history(db=session, current_user=user)

    first = _count_statements(engine, history)

    session = sessionmaker(bind=engine)()
    for _ in range(4):
        interview = _completed_session(session, applicant_id)
        _add_answer(session, interview.id, 0)
        _add_answer(session, interview.id, 1)
        session.add(InterviewQuestion(
            id=str(uuid.uuid4()),
            session_id=interview.id,
            order_index=99,
            is_reserve=True,
            question_text="Reserve",
            skill_tag="Python",
            difficulty_level="medium",
        ))
    session.commit()
    session.close()

    second = _count_statements(engine, history)

    assert len(first) == len(second), (
        f"history count grew per session: {len(first)} -> {len(second)}"
    )
    assert len(first) <= 4, f"expected a constant handful of statements, got {len(first)}"
