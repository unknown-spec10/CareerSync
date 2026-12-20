"""Structured HTTP 402 error contract tests across CreditService and routers."""

from __future__ import annotations

import datetime

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker

from app.api_deps import get_db as api_get_db
from app.auth import get_current_user
from app.config import CREDIT_CONFIG
from app.core.credit_service import CreditService, InsufficientCreditsError, next_daily_reset_at
from app.core.time import utcnow
from app.db import (
    Applicant,
    Base,
    CreditAccount,
    CreditUsageStats,
    JobRecommendation,
    LLMParsedRecord,
    User,
)
from app.live_interview.seed import seed_live_problems
from app.main import app, get_db
from app.routers.deps import rate_limiting_storage


@pytest.fixture()
def credit_env(tmp_path):
    engine = create_engine(
        f"sqlite:///{tmp_path / 'structured_402.db'}",
        connect_args={"check_same_thread": False, "timeout": 30},
    )
    Base.metadata.create_all(engine)
    Session = sessionmaker(autoflush=False, bind=engine)
    rate_limiting_storage.clear()

    db = Session()
    user = User(
        id=9101,
        email="student_402@example.com",
        password_hash="x",
        role="student",
        name="Student 402",
        is_active=True,
        is_verified=True,
    )
    db.add(user)
    db.commit()

    applicant = Applicant(
        user_id=user.id,
        applicant_id="app_structured_402",
        display_name="Student 402",
    )
    db.add(applicant)
    db.commit()
    db.refresh(applicant)

    seed_live_problems(db)
    db.commit()

    service = CreditService(db)
    account = service.get_or_create_account(applicant.id)
    account.current_credits = 60
    account.weekly_credit_limit = 60
    account.is_premium = False
    account.next_refill_at = utcnow() + datetime.timedelta(days=5)
    stats = db.scalars(
        select(CreditUsageStats).where(CreditUsageStats.account_id == account.id)
    ).first()
    if stats is None:
        stats = CreditUsageStats(account_id=account.id)
        db.add(stats)
    db.commit()

    applicant_id = applicant.id
    user_id = user.id
    db.close()

    def _override_get_db():
        s = Session()
        try:
            yield s
        finally:
            s.close()

    def _override_user():
        s = Session()
        try:
            return s.get(User, user_id)
        finally:
            s.close()

    app.dependency_overrides[get_db] = _override_get_db
    app.dependency_overrides[api_get_db] = _override_get_db
    app.dependency_overrides[get_current_user] = _override_user

    client = TestClient(app)
    try:
        yield {
            "Session": Session,
            "client": client,
            "applicant_id": applicant_id,
            "user_id": user_id,
        }
    finally:
        app.dependency_overrides.clear()
        engine.dispose()


def _set_account_state(
    Session,
    applicant_id: int,
    *,
    current_credits: int,
    is_premium: bool,
    credits_used_today: int = 0,
    full_interviews_this_week: int = 0,
):
    db = Session()
    try:
        account = db.scalars(
            select(CreditAccount).where(CreditAccount.applicant_id == applicant_id)
        ).one()
        account.current_credits = current_credits
        account.weekly_credit_limit = 300 if is_premium else 60
        account.is_premium = is_premium
        account.next_refill_at = utcnow() + datetime.timedelta(days=4)
        stats = db.scalars(
            select(CreditUsageStats).where(CreditUsageStats.account_id == account.id)
        ).one()
        stats.credits_used_today = credits_used_today
        stats.full_interviews_this_week = full_interviews_this_week
        stats.last_daily_reset = utcnow()
        stats.last_weekly_reset = utcnow()
        db.commit()
    finally:
        db.close()


def test_check_eligibility_structured_payloads_for_free_and_pro(credit_env):
    Session = credit_env["Session"]
    applicant_id = credit_env["applicant_id"]

    # 1. Daily limit reached (Free Student): can_upgrade_to_resolve must be False
    _set_account_state(
        Session, applicant_id, current_credits=50, is_premium=False, credits_used_today=20
    )
    db = Session()
    try:
        ok, msg, ctx = CreditService(db).check_eligibility(
            applicant_id, "full_interview", custom_cost=10
        )
        assert not ok
        assert ctx["message"] == msg
        assert ctx["reason"] == "daily_limit_reached"
        assert ctx["is_premium"] is False
        assert ctx["can_upgrade_to_resolve"] is False
        assert ctx["credits_used_today"] == 20
        assert ctx["max_daily_credits"] == CREDIT_CONFIG["MAX_DAILY_CREDITS_USAGE"]
        assert ctx["remaining_today"] == 0
        assert ctx["daily_reset_at"].endswith("Z")
        assert ctx["next_refill_at"].endswith("Z")
        expected_midnight = (
            next_daily_reset_at().replace(tzinfo=datetime.UTC).isoformat().replace("+00:00", "Z")
        )
        assert ctx["daily_reset_at"] == expected_midnight
    finally:
        db.close()

    # 2. Free Student insufficient credits (under daily cap): can_upgrade_to_resolve is True
    _set_account_state(
        Session, applicant_id, current_credits=5, is_premium=False, credits_used_today=0
    )
    db = Session()
    try:
        ok, _msg, ctx = CreditService(db).check_eligibility(
            applicant_id, "full_interview", custom_cost=10
        )
        assert not ok
        assert ctx["reason"] == "insufficient_credits"
        assert ctx["is_premium"] is False
        assert ctx["can_upgrade_to_resolve"] is True
        assert ctx["next_refill_at"].endswith("Z")
    finally:
        db.close()

    # 3. Practice Pro insufficient credits: can_upgrade_to_resolve is False
    _set_account_state(
        Session, applicant_id, current_credits=5, is_premium=True, credits_used_today=0
    )
    db = Session()
    try:
        ok, _msg, ctx = CreditService(db).check_eligibility(
            applicant_id, "full_interview", custom_cost=10
        )
        assert not ok
        assert ctx["reason"] == "insufficient_credits"
        assert ctx["is_premium"] is True
        assert ctx["can_upgrade_to_resolve"] is False
    finally:
        db.close()

    # 4. Weekly interview limit reached (Free vs Pro)
    free_weekly_limit = CREDIT_CONFIG["MAX_FULL_INTERVIEWS_PER_WEEK"]
    _set_account_state(
        Session,
        applicant_id,
        current_credits=60,
        is_premium=False,
        full_interviews_this_week=free_weekly_limit,
    )
    db = Session()
    try:
        ok, _msg, ctx = CreditService(db).check_eligibility(
            applicant_id, "full_interview", custom_cost=10
        )
        assert not ok
        assert ctx["reason"] == "weekly_interview_limit_reached"
        assert ctx["can_upgrade_to_resolve"] is True
    finally:
        db.close()

    _set_account_state(
        Session,
        applicant_id,
        current_credits=200,
        is_premium=True,
        full_interviews_this_week=20,
    )
    db = Session()
    try:
        ok, _msg, ctx = CreditService(db).check_eligibility(
            applicant_id, "full_interview", custom_cost=10
        )
        assert not ok
        assert ctx["reason"] == "weekly_interview_limit_reached"
        assert ctx["is_premium"] is True
        assert ctx["can_upgrade_to_resolve"] is False
    finally:
        db.close()


def test_enforce_spend_caps_attaches_structured_payload(credit_env):
    Session = credit_env["Session"]
    applicant_id = credit_env["applicant_id"]

    _set_account_state(
        Session, applicant_id, current_credits=50, is_premium=True, credits_used_today=20
    )
    db = Session()
    try:
        with pytest.raises(InsufficientCreditsError) as exc_info:
            CreditService(db).spend_credits(applicant_id, "full_interview", 10)
        payload = exc_info.value.payload
        assert payload is not None
        assert payload["reason"] == "daily_limit_reached"
        assert payload["is_premium"] is True
        assert payload["can_upgrade_to_resolve"] is False
        assert payload["credits_used_today"] == 20
        assert payload["remaining_today"] == 0
        assert payload["daily_reset_at"].endswith("Z")
    finally:
        db.close()


def test_live_interview_router_forwards_structured_402(credit_env):
    Session = credit_env["Session"]
    client = credit_env["client"]
    applicant_id = credit_env["applicant_id"]

    _set_account_state(
        Session, applicant_id, current_credits=50, is_premium=False, credits_used_today=20
    )
    res = client.post(
        "/api/live-interview/sessions",
        json={"problem_id": "lru-cache", "language": "javascript"},
    )
    assert res.status_code == 402
    detail = res.json()["detail"]
    assert isinstance(detail, dict)
    assert detail["reason"] == "daily_limit_reached"
    assert detail["can_upgrade_to_resolve"] is False
    assert detail["credits_used_today"] == 20
    assert detail["max_daily_credits"] == 20
    assert detail["remaining_today"] == 0
    assert detail["daily_reset_at"].endswith("Z")


def test_learning_path_router_forwards_structured_402(credit_env):
    Session = credit_env["Session"]
    client = credit_env["client"]
    applicant_id = credit_env["applicant_id"]

    # Practice Pro insufficient credits
    _set_account_state(
        Session, applicant_id, current_credits=5, is_premium=True, credits_used_today=0
    )
    res = client.post(
        "/api/learning-paths/generate",
        json={
            "target_role": "Backend Engineer",
            "experience_level": "mid-level",
            "focus_skills": ["SQL"],
        },
    )
    assert res.status_code == 402
    detail = res.json()["detail"]
    assert isinstance(detail, dict)
    assert detail["reason"] == "insufficient_credits"
    assert detail["is_premium"] is True
    assert detail["can_upgrade_to_resolve"] is False
    assert detail["next_refill_at"].endswith("Z")


def test_recommendations_router_forwards_structured_402(credit_env):
    Session = credit_env["Session"]
    client = credit_env["client"]
    applicant_id = credit_env["applicant_id"]

    # Seed a recent recommendation so the route is inside the 24h cooldown
    db = Session()
    try:
        db.add(LLMParsedRecord(applicant_id=applicant_id, raw_llm_output={}, normalized={}))
        db.add(
            JobRecommendation(
                applicant_id=applicant_id,
                job_id=1,
                score=0.85,
                computed_at=utcnow(),
            )
        )
        db.commit()
    finally:
        db.close()

    _set_account_state(
        Session, applicant_id, current_credits=50, is_premium=False, credits_used_today=20
    )
    res = client.post(
        f"/api/applicant/{applicant_id}/generate-recommendations?bypass_cooldown=true"
    )
    assert res.status_code == 402
    detail = res.json()["detail"]
    assert isinstance(detail, dict)
    assert detail["reason"] == "daily_limit_reached"
    assert detail["can_upgrade_to_resolve"] is False
    assert detail["daily_reset_at"].endswith("Z")


def test_learning_path_daily_generation_cap_returns_generation_reason(credit_env):
    Session = credit_env["Session"]
    client = credit_env["client"]
    applicant_id = credit_env["applicant_id"]

    from app.db import LearningPath

    _set_account_state(
        Session, applicant_id, current_credits=60, is_premium=False, credits_used_today=0
    )
    db = Session()
    try:
        db.add_all(
            [
                LearningPath(applicant_id=applicant_id, skill_gaps={}),
                LearningPath(applicant_id=applicant_id, skill_gaps={}),
            ]
        )
        db.commit()
    finally:
        db.close()

    res = client.post(
        "/api/learning-paths/generate",
        json={
            "target_role": "Backend Engineer",
            "experience_level": "mid-level",
            "focus_skills": ["SQL"],
        },
    )
    assert res.status_code == 402
    detail = res.json()["detail"]
    assert isinstance(detail, dict)
    assert detail["reason"] == "daily_generation_limit_reached"
    assert "learning paths per day" in detail["message"]
    assert detail["can_upgrade_to_resolve"] is False


def test_cover_letter_router_forwards_structured_402(credit_env):
    Session = credit_env["Session"]
    client = credit_env["client"]
    applicant_id = credit_env["applicant_id"]

    _set_account_state(
        Session, applicant_id, current_credits=50, is_premium=False, credits_used_today=20
    )
    db = Session()
    try:
        db.add(LLMParsedRecord(applicant_id=applicant_id, raw_llm_output={}, normalized={}))
        db.commit()
    finally:
        db.close()

    res = client.post(
        "/api/student/cover-letter/generate",
        json={
            "job_title": "Backend Engineer",
            "company_name": "Acme",
            "tone": "professional",
            "length": "short",
        },
    )
    assert res.status_code == 402
    detail = res.json()["detail"]
    assert isinstance(detail, dict)
    assert detail["reason"] == "daily_limit_reached"
    assert detail["can_upgrade_to_resolve"] is False
    assert detail["credits_used_today"] == 20
