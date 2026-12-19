"""Security regression tests for demo credit plan switching (/api/credits/upgrade, /downgrade).

Verifies:
- Self-service plan switching is disabled by default (403) in every environment.
- An explicit ALLOW_DEMO_PLAN_SWITCHING=True opt-in enables plan switching even on
  Cloud Run, while the committed demo config sets that opt-in explicitly.
- Repeated POST /api/credits/upgrade while already premium does not refill credits
  or mint additional bonus transactions.
- Downgrade -> upgrade loops within the weekly refill window do not refill credits
  or mint additional bonus transactions.
- Both /api/credits/upgrade and /api/credits/downgrade enforce per-user rate limits.
"""

from __future__ import annotations

import datetime as dt
import os
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

os.environ.setdefault("CI_SKIP_DB_VALIDATION", "true")
os.environ.setdefault(
    "SECRET_KEY",
    "test_secret_key_at_least_32_characters_long_for_signing_jwt",
)

from app.api_deps import get_db  # noqa: E402
from app.auth import get_current_user  # noqa: E402
from app.config import CREDIT_CONFIG, settings  # noqa: E402
from app.core.credit_service import CreditService, commit_credits  # noqa: E402
from app.core.time import utcnow  # noqa: E402
from app.db import Applicant, Base, CreditAccount, CreditTransaction, User  # noqa: E402
from app.main import app  # noqa: E402
from app.routers.deps import rate_limiting_storage  # noqa: E402

STUDENT_ID = 501


@pytest.fixture()
def env(monkeypatch):
    """Isolated SQLite database with one student, applicant, and default 60-credit account."""
    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)
    SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)
    db = SessionLocal()

    user = User(
        id=STUDENT_ID,
        email="demo-student@example.com",
        password_hash="x",
        role="student",
        is_verified=True,
        is_active=True,
    )
    db.add(user)
    db.flush()

    applicant = Applicant(
        user_id=STUDENT_ID,
        applicant_id="app_demo_plan_switch_001",
    )
    db.add(applicant)
    db.flush()

    service = CreditService(db)
    account = service.get_or_create_account(applicant.id)
    commit_credits(db, context="seed demo plan switch test account")

    def override_get_db():
        try:
            yield db
        finally:
            pass

    def override_get_current_user():
        return SimpleNamespace(
            id=STUDENT_ID,
            email=user.email,
            role="student",
            is_active=True,
            is_verified=True,
        )

    app.dependency_overrides[get_db] = override_get_db
    app.dependency_overrides[get_current_user] = override_get_current_user

    monkeypatch.delenv("RENDER", raising=False)
    monkeypatch.delenv("K_SERVICE", raising=False)
    monkeypatch.setattr(settings, "APP_ENV", "development")
    monkeypatch.setattr(settings, "ALLOW_DEMO_PLAN_SWITCHING", False)
    rate_limiting_storage.clear()

    client = TestClient(app)
    try:
        yield {
            "client": client,
            "db": db,
            "applicant": applicant,
            "account": account,
        }
    finally:
        rate_limiting_storage.clear()
        app.dependency_overrides.pop(get_db, None)
        app.dependency_overrides.pop(get_current_user, None)
        db.close()
        engine.dispose()


def _bonus_transactions(db, account_id: int) -> list[CreditTransaction]:
    return db.scalars(
        select(CreditTransaction)
        .where(
            CreditTransaction.account_id == account_id,
            CreditTransaction.transaction_type == "bonus",
        )
        .order_by(CreditTransaction.id)
    ).all()


def test_plan_switching_disabled_by_default(env):
    client = env["client"]
    db = env["db"]
    account = env["account"]

    up = client.post("/api/credits/upgrade")
    assert up.status_code == 403, up.text

    down = client.post("/api/credits/downgrade")
    assert down.status_code == 403, down.text

    db.expire_all()
    refreshed = db.scalars(select(CreditAccount).where(CreditAccount.id == account.id)).one()
    assert refreshed.is_premium is False
    assert refreshed.current_credits == 60
    assert _bonus_transactions(db, account.id) == []


@pytest.mark.parametrize(
    "prod_trigger",
    ["app_env", "render", "k_service"],
)
def test_plan_switching_blocked_in_production_without_opt_in(env, monkeypatch, prod_trigger):
    monkeypatch.setattr(settings, "ALLOW_DEMO_PLAN_SWITCHING", False)
    if prod_trigger == "app_env":
        monkeypatch.setattr(settings, "APP_ENV", "production")
    elif prod_trigger == "render":
        monkeypatch.setenv("RENDER", "true")
    elif prod_trigger == "k_service":
        monkeypatch.setenv("K_SERVICE", "careersync-api")

    client = env["client"]
    db = env["db"]
    account = env["account"]

    up = client.post("/api/credits/upgrade")
    assert up.status_code == 403, up.text

    down = client.post("/api/credits/downgrade")
    assert down.status_code == 403, down.text

    db.expire_all()
    refreshed = db.scalars(select(CreditAccount).where(CreditAccount.id == account.id)).one()
    assert refreshed.is_premium is False
    assert refreshed.current_credits == 60
    assert _bonus_transactions(db, account.id) == []


def test_plan_switching_opt_in_allows_demo_on_cloud_run(env, monkeypatch):
    """The committed demo config opts in; Cloud Run's K_SERVICE no longer overrides it."""
    monkeypatch.setattr(settings, "ALLOW_DEMO_PLAN_SWITCHING", True)
    monkeypatch.setattr(settings, "APP_ENV", "production")
    monkeypatch.setenv("K_SERVICE", "careersync-api")
    client = env["client"]

    up = client.post("/api/credits/upgrade")
    assert up.status_code == 200, up.text
    assert up.json()["is_premium"] is True

    down = client.post("/api/credits/downgrade")
    assert down.status_code == 200, down.text
    assert down.json()["is_premium"] is False


def test_demo_cloudrun_config_opts_into_plan_switching():
    config_path = Path(__file__).resolve().parents[2] / "deploy" / "cloudrun" / "config.demo.yaml"
    assert 'ALLOW_DEMO_PLAN_SWITCHING: "true"' in config_path.read_text(encoding="utf-8")


def test_repeated_upgrade_after_spending_does_not_refill_or_mint_bonus(env, monkeypatch):
    monkeypatch.setattr(settings, "ALLOW_DEMO_PLAN_SWITCHING", True)
    client = env["client"]
    db = env["db"]
    applicant = env["applicant"]
    account = env["account"]

    first = client.post("/api/credits/upgrade")
    assert first.status_code == 200, first.text
    assert first.json()["is_premium"] is True
    assert first.json()["current_credits"] == 300
    assert len(_bonus_transactions(db, account.id)) == 1

    # Spend 10 credits (300 -> 290)
    service = CreditService(db)
    service.spend_credits(
        applicant_id=applicant.id,
        activity_type="full_interview",
        cost=10,
        description="Test spend",
    )
    commit_credits(db, context="test spend after upgrade")

    # Calling upgrade again while already premium must not refill or mint bonus rows.
    second = client.post("/api/credits/upgrade")
    assert second.status_code == 200, second.text
    assert second.json()["is_premium"] is True
    assert second.json()["current_credits"] == 290

    db.expire_all()
    refreshed = db.scalars(select(CreditAccount).where(CreditAccount.id == account.id)).one()
    assert refreshed.current_credits == 290
    assert len(_bonus_transactions(db, account.id)) == 1


def test_downgrade_then_upgrade_within_refill_window_does_not_refill_or_mint_bonus(
    env, monkeypatch
):
    monkeypatch.setattr(settings, "ALLOW_DEMO_PLAN_SWITCHING", True)
    client = env["client"]
    db = env["db"]
    account = env["account"]

    first = client.post("/api/credits/upgrade")
    assert first.status_code == 200, first.text
    assert first.json()["current_credits"] == 300
    assert len(_bonus_transactions(db, account.id)) == 1

    down = client.post("/api/credits/downgrade")
    assert down.status_code == 200, down.text
    assert down.json()["is_premium"] is False
    assert down.json()["current_credits"] == 60

    re_up = client.post("/api/credits/upgrade")
    assert re_up.status_code == 200, re_up.text
    assert re_up.json()["is_premium"] is True
    assert re_up.json()["weekly_limit"] == 300
    assert re_up.json()["current_credits"] == 60

    db.expire_all()
    refreshed = db.scalars(select(CreditAccount).where(CreditAccount.id == account.id)).one()
    assert refreshed.current_credits == 60
    assert len(_bonus_transactions(db, account.id)) == 1


def test_downgrade_then_upgrade_after_refill_window_allows_one_topup(env, monkeypatch):
    monkeypatch.setattr(settings, "ALLOW_DEMO_PLAN_SWITCHING", True)
    client = env["client"]
    db = env["db"]
    account = env["account"]

    first = client.post("/api/credits/upgrade")
    assert first.status_code == 200, first.text
    assert first.json()["current_credits"] == 300

    # Age the previous upgrade bonus past the weekly refill window.
    bonus_rows = _bonus_transactions(db, account.id)
    assert len(bonus_rows) == 1
    bonus_rows[0].created_at = utcnow() - dt.timedelta(
        days=CREDIT_CONFIG["CREDITS_REFILL_DAYS"] + 1
    )
    db.commit()

    down = client.post("/api/credits/downgrade")
    assert down.status_code == 200, down.text
    assert down.json()["current_credits"] == 60

    re_up = client.post("/api/credits/upgrade")
    assert re_up.status_code == 200, re_up.text
    assert re_up.json()["current_credits"] == 300
    assert len(_bonus_transactions(db, account.id)) == 2


@pytest.mark.parametrize("endpoint", ["/api/credits/upgrade", "/api/credits/downgrade"])
def test_plan_switch_endpoints_are_rate_limited(env, monkeypatch, endpoint):
    monkeypatch.setattr(settings, "ALLOW_DEMO_PLAN_SWITCHING", True)
    client = env["client"]

    for _ in range(5):
        resp = client.post(endpoint)
        assert resp.status_code == 200, resp.text

    throttled = client.post(endpoint)
    assert throttled.status_code == 429, throttled.text
