"""`charge_for_attempt` (charge-before-work) and the routes it now owns.

Three properties are pinned here:

  * the context manager spends on entry, keeps the charge when the body succeeds,
    and refunds + re-raises when the body fails — one owner for the
    check→charge→work→refund invariant the recommendation bypass used to hand-roll;
  * the recommendation bypass keeps its HTTP contract: 402 when the balance is too
    low, 402 when the atomic spend loses a race, 500 after a failed generation with
    the refund already applied;
  * `interview.generator.select_subtopics_for_session` classifies "weak" with
    ``INTERVIEW_CONFIG_V2['WEAK_SKILL_THRESHOLD']``, not a hardcoded 0.60.

The database is a private in-memory engine; sessions never come from ``SessionLocal``.
The route is awaited directly, with dependency values passed in, so no client or app
startup event is involved.
"""
from __future__ import annotations

import asyncio
import datetime
import logging
import sys
from pathlib import Path

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

import app.recommendation.service as recommendation_service_module  # noqa: E402
import app.routers.recommendations as recommendations_router  # noqa: E402
from app.config import INTERVIEW_CONFIG_V2  # noqa: E402
from app.core.credit_service import CreditService, InsufficientCreditsError  # noqa: E402
from app.db import (  # noqa: E402
    Applicant,
    Base,
    CreditAccount,
    CreditTransaction,
    Employer,
    InterviewAnswer,
    InterviewQuestion,
    InterviewSession,
    Job,
    JobRecommendation,
    LLMParsedRecord,
    SystemConfiguration,
    User,
)
from app.interview.generator import select_subtopics_for_session  # noqa: E402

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
    try:
        yield session
    finally:
        # asyncio.Lock binds to the loop that first uses it; each test runs its own
        # asyncio.run, and applicant ids restart at 1 on a fresh database.
        recommendations_router._GENERATION_LOCKS.clear()
        session.close()
        Base.metadata.drop_all(bind=engine)


def _student(db, credits: int = 20, suffix: str = "attempt"):
    """One student user + applicant + parsed record + credit account."""
    user = User(
        id=1,
        email=f"{suffix}@example.com",
        password_hash="x",
        role="student",
        name="Attempt Charge",
        is_active=True,
        is_verified=True,
    )
    applicant = Applicant(user_id=1, applicant_id=f"app_{suffix}", display_name="Attempt Charge")
    db.add_all([user, applicant])
    db.flush()
    db.add(LLMParsedRecord(applicant_id=applicant.id, raw_llm_output={}, normalized={}))
    account = CreditAccount(
        applicant_id=applicant.id,
        current_credits=credits,
        total_earned=credits,
        total_spent=0,
        next_refill_at=datetime.datetime.utcnow() + datetime.timedelta(days=7),
    )
    db.add(account)
    db.commit()
    db.refresh(applicant)
    db.refresh(account)
    return user, applicant, account


def _seed_cooldown(db, applicant) -> None:
    """A recent recommendation row is what activates the paid bypass."""
    employer = Employer(company_name="Attempt Co")
    db.add(employer)
    db.flush()
    job = Job(employer_id=employer.id, title="Dev", status="approved")
    db.add(job)
    db.flush()
    db.add(JobRecommendation(
        applicant_id=applicant.id,
        job_id=job.id,
        score=0.5,
        computed_at=datetime.datetime.utcnow(),
        status="recommended",
    ))
    db.commit()


def _call_route(db, applicant, user):
    return asyncio.run(recommendations_router.generate_recommendations_for_applicant(
        applicant.id, True, db=db, current_user=user
    ))


def _ledger(db, account):
    return (
        db.query(CreditTransaction)
        .filter_by(account_id=account.id)
        .order_by(CreditTransaction.id)
        .all()
    )


# --------------------------------------------------------------- the context manager


def test_charge_for_attempt_charges_on_entry_and_keeps_a_successful_charge(db):
    _user, applicant, account = _student(db, 20)
    service = CreditService(db)

    with service.charge_for_attempt(
        applicant.id, "recommendation_refresh", 5,
        description="bypass", reference_id=77,
    ) as transaction:
        db.expire(account)
        assert account.current_credits == 15, "the spend must land before the body runs"

    transaction = db.merge(transaction)
    assert transaction.transaction_type == "spend"
    assert transaction.amount == -5
    assert transaction.reference_id == 77
    assert [row.transaction_type for row in _ledger(db, account)] == ["spend"]


def test_charge_for_attempt_refunds_and_re_raises_when_the_body_fails(db):
    _user, applicant, account = _student(db, 20)
    service = CreditService(db)

    with pytest.raises(RuntimeError, match="provider down"):
        with service.charge_for_attempt(
            applicant.id, "recommendation_refresh", 5, description="bypass"
        ):
            db.expire(account)
            assert account.current_credits == 15
            raise RuntimeError("provider down")

    db.expire_all()
    assert account.current_credits == 20
    rows = _ledger(db, account)
    assert [row.transaction_type for row in rows] == ["spend", "refund"]
    assert rows[0].amount == -5
    assert rows[1].amount == 5
    assert rows[1].balance_after == 20


def test_charge_for_attempt_charges_nothing_when_the_spend_fails(db):
    _user, applicant, account = _student(db, 3)

    with pytest.raises(InsufficientCreditsError):
        with CreditService(db).charge_for_attempt(
            applicant.id, "recommendation_refresh", 5, description="bypass"
        ):
            pytest.fail("the body must not run when the charge cannot be taken")

    db.expire_all()
    assert account.current_credits == 3
    assert _ledger(db, account) == []


def test_charge_for_attempt_keeps_the_original_error_when_the_refund_fails(
    db, monkeypatch, caplog
):
    _user, applicant, account = _student(db, 20)

    def refund_boom(*_args, **_kwargs):
        raise RuntimeError("refund ledger unavailable")

    monkeypatch.setattr(CreditService, "refund_credits", refund_boom)

    with caplog.at_level(logging.ERROR, logger="app.core.credit_service"):
        with pytest.raises(ValueError, match="work failed"):
            with CreditService(db).charge_for_attempt(
                applicant.id, "recommendation_refresh", 5, description="bypass"
            ):
                raise ValueError("work failed")

    assert any(
        "CRITICAL: refund failed" in record.getMessage() and record.exc_info
        for record in caplog.records
    ), caplog.text
    db.expire_all()
    assert account.current_credits == 15, "a failed refund leaves the charge standing"


# --------------------------------------------------------------- the route's contract


def test_bypass_reports_402_when_the_balance_is_too_low(db):
    user, applicant, account = _student(db, 3)
    _seed_cooldown(db, applicant)

    with pytest.raises(HTTPException) as raised:
        _call_route(db, applicant, user)

    assert raised.value.status_code == 402
    assert raised.value.detail.startswith("Insufficient credits. Need 5, have 3.")
    db.expire_all()
    assert account.current_credits == 3
    assert _ledger(db, account) == []


def test_bypass_reports_402_when_the_atomic_spend_loses_a_race(db, monkeypatch):
    user, applicant, account = _student(db, 10)
    _seed_cooldown(db, applicant)

    def lose_the_race(*_args, **_kwargs):
        raise InsufficientCreditsError(applicant.id, 5, 0)

    monkeypatch.setattr(CreditService, "spend_credits", lose_the_race)

    with pytest.raises(HTTPException) as raised:
        _call_route(db, applicant, user)

    assert raised.value.status_code == 402
    assert raised.value.detail == "Insufficient credits. Need 5 credits to bypass the cooldown."
    db.expire_all()
    assert account.current_credits == 10
    assert _ledger(db, account) == []


class _FailingRecommendationService:
    def __init__(self, db):
        self.db = db

    def get_recommendations(self, applicant_id):
        raise RuntimeError("provider down")


def test_generation_failure_answers_500_after_the_refund_landed(db, monkeypatch):
    user, applicant, account = _student(db, 10)
    _seed_cooldown(db, applicant)
    monkeypatch.setattr(
        recommendation_service_module, "RecommendationService", _FailingRecommendationService
    )

    with pytest.raises(HTTPException) as raised:
        _call_route(db, applicant, user)

    assert raised.value.status_code == 500
    assert raised.value.detail == "Failed to generate recommendations"
    db.expire_all()
    assert account.current_credits == 10
    assert [row.transaction_type for row in _ledger(db, account)] == ["spend", "refund"]


# --------------------------------------------------------------- B9: configured threshold


def test_subtopic_selection_uses_the_configured_weak_threshold(db, monkeypatch):
    _user, applicant, _account = _student(db, 20)
    db.add(SystemConfiguration(
        key="dynamic_subtopic_taxonomy",
        value={"python": ["python - loops", "python - async"]},
    ))
    now = datetime.datetime.utcnow()
    for index, (subtopic, score, days_ago) in enumerate([
        ("python - loops", 0.55, 10),
        ("python - async", 0.45, 1),
    ]):
        session = InterviewSession(
            id=f"s{index}",
            applicant_id=applicant.id,
            interview_type="technical",
            difficulty="medium",
            total_questions=1,
            created_at=now - datetime.timedelta(days=days_ago),
        )
        db.add(session)
        db.flush()
        question = InterviewQuestion(
            id=f"q{index}",
            session_id=session.id,
            order_index=0,
            question_text=f"Question {index}",
            skill_tag=subtopic,
            difficulty_level="medium",
        )
        db.add(question)
        db.flush()
        db.add(InterviewAnswer(
            id=f"a{index}",
            session_id=session.id,
            question_id=question.id,
            answer_text="answer",
            score=score,
            status="evaluated",
        ))
    db.commit()

    monkeypatch.setitem(INTERVIEW_CONFIG_V2, "WEAK_SKILL_THRESHOLD", 0.5)
    selected = select_subtopics_for_session(
        applicant.id, "python", 2, db, current_time=now
    )

    # At the configured 0.5, 0.55 is moderate (in its 14-day cooldown) and only 0.45 is
    # weak (in its 7-day cooldown). A hardcoded 0.60 would make both weak, putting the
    # 10-day-old subtopic in the ready pool first.
    assert selected == ["python - async", "python - loops"]
