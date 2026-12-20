"""`charge_for_attempt` (charge-before-work) and the routes it now owns.

Three properties are pinned here:

  * the context manager spends on entry, keeps the charge when the body succeeds,
    and refunds + re-raises when the body fails — one owner for the
    check→charge→work→refund invariant the recommendation bypass used to hand-roll;
  * the recommendation bypass keeps its HTTP contract: 402 when the balance is too
    low, 402 when the atomic spend loses a race, 500 after a failed generation with
    the refund already applied.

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
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

import app.recommendation.service as recommendation_service_module  # noqa: E402
import app.routers.recommendations as recommendations_router  # noqa: E402
from app.core.credit_service import CreditService, InsufficientCreditsError  # noqa: E402
from app.core.time import utcnow
from app.db import (  # noqa: E402
    Applicant,
    Base,
    CreditAccount,
    CreditTransaction,
    Employer,
    Job,
    JobRecommendation,
    LLMParsedRecord,
    User,
)
from app.recommendation.reranking import persist_recommendations  # noqa: E402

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
    previous_factory = recommendations_router._PIPELINE_SESSION_FACTORY
    # The route opens the pipeline session through this factory; in tests it must be
    # a session on this private engine, not the process-wide CI stub.
    recommendations_router._PIPELINE_SESSION_FACTORY = TestingSessionLocal
    try:
        yield session
    finally:
        # asyncio.Lock binds to the loop that first uses it; each test runs its own
        # asyncio.run, and applicant ids restart at 1 on a fresh database.
        recommendations_router._GENERATION_LOCKS.clear()
        recommendations_router._PIPELINE_SESSION_FACTORY = previous_factory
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
        next_refill_at=utcnow() + datetime.timedelta(days=7),
    )
    db.add(account)
    db.commit()
    db.refresh(applicant)
    db.refresh(account)
    return user, applicant, account


def _seed_cooldown(db, applicant) -> Job:
    """A recent recommendation row is what activates the paid bypass."""
    employer = Employer(company_name="Attempt Co")
    db.add(employer)
    db.flush()
    job = Job(employer_id=employer.id, title="Dev", status="approved")
    db.add(job)
    db.flush()
    db.add(
        JobRecommendation(
            applicant_id=applicant.id,
            job_id=job.id,
            score=0.5,
            computed_at=utcnow(),
            status="recommended",
        )
    )
    db.commit()
    return job


def _call_route(db, applicant, user):
    return asyncio.run(
        recommendations_router.generate_recommendations_for_applicant(
            applicant.id, True, db=db, current_user=user
        )
    )


def _ledger(db, account):
    return db.scalars(
        select(CreditTransaction).filter_by(account_id=account.id).order_by(CreditTransaction.id)
    ).all()


# --------------------------------------------------------------- the context manager


def test_charge_for_attempt_charges_on_entry_and_keeps_a_successful_charge(db):
    _user, applicant, account = _student(db, 20)
    service = CreditService(db)

    with service.charge_for_attempt(
        applicant.id,
        "recommendation_refresh",
        5,
        description="bypass",
        reference_id=77,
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


def test_refund_restores_total_spent_to_keep_the_balance_invariant(db):
    """M: current == earned - spent must still hold after a compensating refund."""
    _user, applicant, account = _student(db, 20)
    service = CreditService(db)

    service.spend_credits(applicant.id, "recommendation_refresh", 5, description="bypass")
    db.commit()
    db.expire(account)
    assert (account.current_credits, account.total_spent) == (15, 5)

    service.refund_credits(
        applicant.id, 5, "compensated failure", activity_type="recommendation_refresh"
    )
    db.commit()
    db.expire_all()

    assert account.current_credits == 20
    assert account.total_spent == 0
    assert account.current_credits == account.total_earned - account.total_spent


def test_charge_for_attempt_keeps_the_original_error_when_the_refund_fails(db, monkeypatch, caplog):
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
    assert isinstance(raised.value.detail, dict)
    assert raised.value.detail["message"].startswith("Insufficient credits. Need 5, have 3.")
    assert raised.value.detail["reason"] == "insufficient_credits"
    assert raised.value.detail["can_upgrade_to_resolve"] is True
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


class _DuplicateRerankService:
    """A paid body whose persistence really fails on the unique index.

    The real ``persist_recommendations`` runs with the same job twice, so the second
    row violates ``uq_job_recommendations_applicant_job`` at commit. The commit just
    before it mirrors the pipeline's embedding refresh, which leaves the loaded
    applicant expired — the state where the failure log itself used to raise.
    """

    def __init__(self, db):
        self.db = db

    def get_recommendations(self, applicant_id):
        applicant = self.db.scalars(select(Applicant).filter_by(id=applicant_id)).one()
        job = self.db.scalars(select(Job).order_by(Job.id)).first()
        self.db.commit()
        entry = {"job": job, "score": 0.5, "breakdown": {}}
        persisted = persist_recommendations(applicant, [entry, entry], self.db)
        return {"total": len(persisted)}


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


def test_generation_failure_keeps_the_existing_recommendations(db, monkeypatch):
    """C4: a failed refresh must not destroy the rows it failed to replace.

    Pre-fix the route deleted the applicant's rows and committed before calling the
    service, so a provider failure answered 500 with an empty recommendation list —
    and a refund restores credits, never data. `persist_recommendations` already
    replaces the rows in its own transaction after generation succeeds, so the
    pre-existing row must still be there once the failure has been answered.
    """
    user, applicant, account = _student(db, 10)
    _seed_cooldown(db, applicant)
    monkeypatch.setattr(
        recommendation_service_module, "RecommendationService", _FailingRecommendationService
    )

    before = [
        (row.id, row.job_id, row.score)
        for row in db.scalars(select(JobRecommendation).filter_by(applicant_id=applicant.id)).all()
    ]
    assert len(before) == 1

    with pytest.raises(HTTPException) as raised:
        _call_route(db, applicant, user)

    assert raised.value.status_code == 500
    db.expire_all()
    after = [
        (row.id, row.job_id, row.score)
        for row in db.scalars(select(JobRecommendation).filter_by(applicant_id=applicant.id)).all()
    ]
    assert after == before, "the refresh failed, so the old recommendations must survive"
    assert account.current_credits == 10
    assert [row.transaction_type for row in _ledger(db, account)] == ["spend", "refund"]


def test_a_commit_failure_in_the_paid_body_refunds_and_answers_500(db, monkeypatch, caplog):
    """The body's failed flush must not stop the compensating refund.

    Reproduced before the fix: the refund ran on a session in "rollback required"
    state, so every refund statement raised ``PendingRollbackError``, the charge stood
    (10 -> 5) and only ``[("spend", -5)]`` reached the ledger.
    """
    user, applicant, account = _student(db, 10)
    seeded_job = _seed_cooldown(db, applicant)
    monkeypatch.setattr(
        recommendation_service_module,
        "RecommendationService",
        _DuplicateRerankService,
    )

    with caplog.at_level(logging.ERROR, logger="app.core.credit_service"):
        with pytest.raises(HTTPException) as raised:
            _call_route(db, applicant, user)

    assert raised.value.status_code == 500
    assert raised.value.detail == "Failed to generate recommendations"
    assert "CRITICAL: refund failed" not in caplog.text, caplog.text
    assert db.get_transaction() is None, "the refund must be committed on a clean session"
    db.expire_all()
    assert account.current_credits == 10, "the charge must not stand after a failed body"
    rows = _ledger(db, account)
    assert [row.transaction_type for row in rows] == ["spend", "refund"]
    assert [row.amount for row in rows] == [-5, 5]
    surviving = db.scalars(select(JobRecommendation).filter_by(applicant_id=applicant.id)).all()
    assert [(row.job_id, row.score) for row in surviving] == [(seeded_job.id, 0.5)], (
        "the rolled-back body must leave the pre-existing row untouched"
    )


def test_the_route_runs_the_pipeline_on_its_own_session(db, monkeypatch):
    """The worker must not receive the request session (cross-thread close hazard)."""
    user, applicant, _account = _student(db, 20)
    seen = {}

    class _RecordingService:
        def __init__(self, session):
            seen["session"] = session

        def get_recommendations(self, applicant_id):
            return {"total": 0, "recommended": [], "more_matches": []}

    monkeypatch.setattr(recommendation_service_module, "RecommendationService", _RecordingService)
    result = _call_route(db, applicant, user)
    assert result["status"] == "success"
    assert seen["session"] is not db
    assert seen["session"] is not None


# --------------------------------------------------------------- reservations


def _metadata(row):
    return row.transaction_metadata or {}


def test_charge_for_attempt_marks_a_successful_charge_committed(db):
    from app.core.credit_service import RESERVATION_COMMITTED, RESERVATION_STATE_KEY

    _user, applicant, account = _student(db, 20)
    with CreditService(db).charge_for_attempt(
        applicant.id,
        "recommendation_refresh",
        5,
        description="bypass",
        reference_id=applicant.id,
        reference_type="recommendation_refresh",
    ) as transaction:
        spend_id = transaction.id

    db.expire_all()
    spend = db.get(CreditTransaction, spend_id)
    assert _metadata(spend)[RESERVATION_STATE_KEY] == RESERVATION_COMMITTED
    assert spend.reference_type == "recommendation_refresh"
    assert account.current_credits == 15


def test_charge_for_attempt_refunds_a_base_exception(db):
    """A cancelled/aborted request is a BaseException; the charge must not stand."""
    from app.core.credit_service import (
        RELEASE_REFERENCE_TYPE,
        RESERVATION_RELEASED,
        RESERVATION_STATE_KEY,
    )

    _user, applicant, account = _student(db, 20)
    spend_id = None
    with pytest.raises(KeyboardInterrupt):
        with CreditService(db).charge_for_attempt(
            applicant.id, "recommendation_refresh", 5, description="bypass"
        ) as transaction:
            spend_id = transaction.id
            raise KeyboardInterrupt("client gone")

    db.expire_all()
    assert account.current_credits == 20
    spend = db.get(CreditTransaction, spend_id)
    refund = db.scalars(
        select(CreditTransaction).filter_by(transaction_type="refund", reference_id=spend_id)
    ).one()
    assert refund.reference_type == RELEASE_REFERENCE_TYPE
    assert _metadata(spend)[RESERVATION_STATE_KEY] == RESERVATION_RELEASED
    assert _metadata(spend)["refund_transaction_id"] == refund.id


def test_reconciler_refunds_an_orphaned_reservation_once(db):
    """A spend left reserved by a crash is recovered offline, idempotently."""
    import sys
    from datetime import timedelta
    from pathlib import Path

    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
    from reconcile_credit_reservations import reconcile

    from app.core.credit_service import RESERVATION_RESERVED, RESERVATION_STATE_KEY

    _user, applicant, account = _student(db, 10)
    account.current_credits = 5
    spend = CreditTransaction(
        account_id=account.id,
        transaction_type="spend",
        amount=-5,
        balance_after=5,
        activity_type="recommendation_refresh",
        transaction_metadata={RESERVATION_STATE_KEY: RESERVATION_RESERVED},
        created_at=utcnow() - timedelta(minutes=5),
    )
    db.add(spend)
    db.commit()
    spend_id = spend.id

    first = reconcile(db, older_than_minutes=0, apply=True)
    assert [item["status"] for item in first] == ["refunded"]
    db.expire_all()
    assert account.current_credits == 10
    assert (
        db.scalar(
            select(func.count())
            .select_from(CreditTransaction)
            .filter_by(transaction_type="refund", reference_id=spend_id)
        )
        == 1
    )

    second = reconcile(db, older_than_minutes=0, apply=True)
    assert second == []
    db.expire_all()
    assert account.current_credits == 10
    assert (
        db.scalar(
            select(func.count())
            .select_from(CreditTransaction)
            .filter_by(transaction_type="refund", reference_id=spend_id)
        )
        == 1
    )
