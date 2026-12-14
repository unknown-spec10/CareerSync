"""Atomic credit caps and ledger idempotency.

``check_eligibility`` is advisory; these tests drive ``spend_credits`` directly
because it is the transaction that must hold under concurrency. A spend runs in a
savepoint, so a daily/weekly-cap refusal must leave both the balance and the
counters exactly as they were.
"""
from __future__ import annotations

import datetime
import threading

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.config import CREDIT_CONFIG
from app.core.credit_service import CreditService, InsufficientCreditsError
from app.core.time import utcnow
from app.db import Applicant, Base, CreditAccount, CreditTransaction, CreditUsageStats, User


@pytest.fixture()
def ledger(tmp_path):
    engine = create_engine(
        f"sqlite:///{tmp_path / 'credits.db'}",
        connect_args={"check_same_thread": False},
    )
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine)

    setup = Session()
    user = User(
        email=f"caps-{tmp_path.name}@example.com",
        password_hash="x",
        role="student",
        name="Cap Test",
        is_active=True,
        is_verified=True,
    )
    setup.add(user)
    setup.flush()
    applicant = Applicant(
        user_id=user.id,
        applicant_id=f"app_{tmp_path.name}",
        display_name="Cap Test",
    )
    setup.add(applicant)
    setup.flush()

    service = CreditService(setup)
    account = service.get_or_create_account(applicant.id)
    account.current_credits = 100
    account.total_earned = 100
    account.next_refill_at = utcnow() + datetime.timedelta(days=7)
    setup.commit()
    applicant_id = applicant.id
    account_id = account.id
    setup.close()

    try:
        yield {
            "Session": Session,
            "applicant_id": applicant_id,
            "account_id": account_id,
        }
    finally:
        engine.dispose()


def _balance(Session, account_id: int) -> tuple[int, int, int]:
    db = Session()
    try:
        account = db.query(CreditAccount).filter_by(id=account_id).one()
        stats = db.query(CreditUsageStats).filter_by(account_id=account_id).one()
        spends = db.query(CreditTransaction).filter_by(
            account_id=account_id, transaction_type="spend"
        ).count()
        return account.current_credits, stats.credits_used_today or 0, spends
    finally:
        db.close()


def test_daily_cap_refusal_leaves_balance_and_counters_untouched(ledger, monkeypatch):
    monkeypatch.setitem(CREDIT_CONFIG, "MAX_DAILY_CREDITS_USAGE", 10)
    db = ledger["Session"]()
    try:
        with pytest.raises(InsufficientCreditsError, match="Daily usage limit"):
            CreditService(db).spend_credits(ledger["applicant_id"], "micro_session", 15)
        db.commit()
    finally:
        db.close()

    assert _balance(ledger["Session"], ledger["account_id"]) == (100, 0, 0)


def test_concurrent_spends_cannot_exceed_the_daily_cap(ledger, monkeypatch):
    monkeypatch.setitem(CREDIT_CONFIG, "MAX_DAILY_CREDITS_USAGE", 20)
    results = {"success": 0, "limited": 0}

    def worker():
        db = ledger["Session"]()
        try:
            CreditService(db).spend_credits(
                ledger["applicant_id"], "micro_session", 15,
                idempotency_key=None,
            )
            db.commit()
            results["success"] += 1
        except InsufficientCreditsError:
            db.rollback()
            results["limited"] += 1
        finally:
            db.close()

    threads = [threading.Thread(target=worker) for _ in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert results == {"success": 1, "limited": 1}
    balance, used_today, spends = _balance(ledger["Session"], ledger["account_id"])
    assert balance == 85
    assert used_today == 15
    assert spends == 1


def test_same_idempotency_key_spends_once(ledger):
    db = ledger["Session"]()
    try:
        first = CreditService(db).spend_credits(
            ledger["applicant_id"], "micro_session", 5,
            idempotency_key="client-request-1",
        )
        db.commit()
        first_id = first.id
    finally:
        db.close()

    db = ledger["Session"]()
    try:
        second = CreditService(db).spend_credits(
            ledger["applicant_id"], "micro_session", 5,
            idempotency_key="client-request-1",
        )
        db.commit()
        assert second.id == first_id
    finally:
        db.close()

    assert _balance(ledger["Session"], ledger["account_id"]) == (95, 5, 1)


def test_an_empty_idempotency_key_is_not_a_shared_bucket(ledger):
    """Empty is NULL, not a single reusable key for every spend on the account."""
    db = ledger["Session"]()
    try:
        service = CreditService(db)
        service.spend_credits(ledger["applicant_id"], "micro_session", 5, idempotency_key="")
        service.spend_credits(ledger["applicant_id"], "micro_session", 5, idempotency_key="  ")
        db.commit()
    finally:
        db.close()

    assert _balance(ledger["Session"], ledger["account_id"]) == (90, 10, 2)


def test_concurrent_same_key_spends_once(ledger):
    ids = []
    errors = []

    def worker():
        db = ledger["Session"]()
        try:
            tx = CreditService(db).spend_credits(
                ledger["applicant_id"], "micro_session", 5,
                idempotency_key="race-key",
            )
            db.commit()
            ids.append(tx.id)
        except Exception as exc:  # noqa: BLE001 — the assertion reports it
            db.rollback()
            errors.append(exc)
        finally:
            db.close()

    threads = [threading.Thread(target=worker) for _ in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert not errors, errors
    assert len(ids) == 2
    assert len(set(ids)) == 1, "both requests must return the same ledger row"
    assert _balance(ledger["Session"], ledger["account_id"]) == (95, 5, 1)


def test_weekly_full_interview_limit_is_enforced_by_the_spend(ledger, monkeypatch):
    monkeypatch.setitem(CREDIT_CONFIG, "MAX_FULL_INTERVIEWS_PER_WEEK", 1)

    db = ledger["Session"]()
    try:
        CreditService(db).spend_credits(
            ledger["applicant_id"], "full_interview", 10,
        )
        db.commit()
    finally:
        db.close()

    db = ledger["Session"]()
    try:
        with pytest.raises(InsufficientCreditsError, match="Weekly limit"):
            CreditService(db).spend_credits(
                ledger["applicant_id"], "full_interview", 10,
            )
        db.rollback()
    finally:
        db.close()

    balance, used_today, spends = _balance(ledger["Session"], ledger["account_id"])
    assert balance == 90
    assert used_today == 10
    assert spends == 1


def test_pro_account_daily_cap_allows_60_while_free_remains_capped_at_20(ledger):
    """Practice Pro accounts can spend up to 60 credits/day; Free accounts stay capped at 20."""
    # Free tier: 20 credits allowed, 21st refused.
    db = ledger["Session"]()
    try:
        service = CreditService(db)
        summary_free = service.get_account_summary(ledger["applicant_id"])
        assert summary_free["limits"]["max_daily_credits"] == CREDIT_CONFIG["MAX_DAILY_CREDITS_USAGE"] == 20

        eligible, _, _ = service.check_eligibility(ledger["applicant_id"], "full_interview", custom_cost=20)
        assert eligible is True

        service.spend_credits(ledger["applicant_id"], "learning_path_generation", 20)
        db.commit()

        eligible_over, reason_over, ctx_over = service.check_eligibility(
            ledger["applicant_id"], "recommendation_refresh", custom_cost=5
        )
        assert eligible_over is False
        assert "20/20" in reason_over
        assert ctx_over["daily_limit_reached"] is True

        with pytest.raises(InsufficientCreditsError, match="Daily usage limit"):
            service.spend_credits(ledger["applicant_id"], "recommendation_refresh", 5)
        db.rollback()
    finally:
        db.close()

    # Upgrade to Practice Pro: cap rises to 60 credits/day (40 more allowed today).
    db = ledger["Session"]()
    try:
        account = db.query(CreditAccount).filter_by(id=ledger["account_id"]).one()
        account.is_premium = True
        account.weekly_credit_limit = 300
        account.current_credits = 300
        db.commit()

        service = CreditService(db)
        summary_pro = service.get_account_summary(ledger["applicant_id"])
        assert summary_pro["limits"]["max_daily_credits"] == CREDIT_CONFIG["PRO_MAX_DAILY_CREDITS_USAGE"] == 60

        eligible_pro, _, _ = service.check_eligibility(ledger["applicant_id"], "full_interview", custom_cost=40)
        assert eligible_pro is True

        service.spend_credits(ledger["applicant_id"], "learning_path_generation", 40)
        db.commit()

        # Total used today is now 60/60; spending 1 more must be refused.
        eligible_pro_over, reason_pro_over, ctx_pro_over = service.check_eligibility(
            ledger["applicant_id"], "recommendation_refresh", custom_cost=5
        )
        assert eligible_pro_over is False
        assert "60/60" in reason_pro_over
        assert ctx_pro_over["daily_limit_reached"] is True

        with pytest.raises(InsufficientCreditsError, match="Daily usage limit"):
            service.spend_credits(ledger["applicant_id"], "recommendation_refresh", 5)
        db.rollback()
    finally:
        db.close()

    balance, used_today, spends = _balance(ledger["Session"], ledger["account_id"])
    assert balance == 260
    assert used_today == 60
    assert spends == 2

