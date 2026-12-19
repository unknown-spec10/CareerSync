"""Stripe Checkout, Customer Portal, webhook idempotency, and paginated credit ledger tests."""

from __future__ import annotations

import csv
import datetime as dt
import hashlib
import hmac
import io
import json
import os
import sys
import time
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, insert, select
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
from app.config import settings  # noqa: E402
from app.core.credit_service import CreditService, commit_credits  # noqa: E402
from app.core.time import utcnow  # noqa: E402
from app.db import Applicant, Base, CreditAccount, CreditTransaction, User  # noqa: E402
from app.main import app  # noqa: E402
from app.routers.deps import rate_limiting_storage  # noqa: E402

STUDENT_ID = 801
WEBHOOK_SECRET = "whsec_test_secret_12345"
PACKS_JSON = json.dumps(
    {
        "pack_50": {
            "price_id": "price_pack_50",
            "credits": 50,
            "label": "50 Credit Pack",
            "price_display": "$5",
        },
        "pack_150": {
            "price_id": "price_pack_150",
            "credits": 150,
            "label": "150 Credit Pack",
            "price_display": "$12",
        },
    }
)


def _sign_stripe_payload(
    payload: bytes, secret: str = WEBHOOK_SECRET, ts: int | None = None
) -> str:
    timestamp = int(time.time()) if ts is None else ts
    signed = f"{timestamp}.".encode() + payload
    sig = hmac.new(secret.encode("utf-8"), signed, hashlib.sha256).hexdigest()
    return f"t={timestamp},v1={sig}"


@pytest.fixture()
def env(monkeypatch):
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
        email="stripe.student@example.com",
        password_hash="x",
        role="student",
        is_verified=True,
        is_active=True,
    )
    db.add(user)
    db.flush()

    applicant = Applicant(
        user_id=STUDENT_ID,
        applicant_id="app_stripe_billing_001",
    )
    db.add(applicant)
    db.flush()

    service = CreditService(db)
    account = service.get_or_create_account(applicant.id)
    commit_credits(db, context="seed stripe billing test account")

    def override_get_db():
        yield db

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

    monkeypatch.setattr(settings, "ALLOW_DEMO_PLAN_SWITCHING", False)
    monkeypatch.setattr(settings, "STRIPE_SECRET_KEY", "")
    monkeypatch.setattr(settings, "STRIPE_WEBHOOK_SECRET", "")
    monkeypatch.setattr(settings, "STRIPE_PRO_PRICE_ID", "")
    monkeypatch.setattr(settings, "STRIPE_CREDIT_PACKS", "")
    monkeypatch.setattr(settings, "FRONTEND_URL", "https://app.careersync.test")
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


def test_account_summary_reports_billing_capabilities_across_modes(env, monkeypatch):
    client = env["client"]
    db = env["db"]
    account = env["account"]

    # Default unconfigured deployment
    res = client.get("/api/credits/balance")
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["checkout_enabled"] is False
    assert body["portal_enabled"] is False
    assert body["demo_switching_enabled"] is False
    assert body["credit_packs"] == []
    assert body["subscription_status"] is None

    # Demo switching enabled
    monkeypatch.setattr(settings, "ALLOW_DEMO_PLAN_SWITCHING", True)
    res_demo = client.get("/api/credits/balance")
    assert res_demo.status_code == 200
    assert res_demo.json()["demo_switching_enabled"] is True

    # Stripe configured with Pro + packs + linked customer
    monkeypatch.setattr(settings, "ALLOW_DEMO_PLAN_SWITCHING", False)
    monkeypatch.setattr(settings, "STRIPE_SECRET_KEY", "sk_test_123")
    monkeypatch.setattr(settings, "STRIPE_PRO_PRICE_ID", "price_pro_monthly")
    monkeypatch.setattr(settings, "STRIPE_CREDIT_PACKS", PACKS_JSON)
    account.stripe_customer_id = "cus_test_123"
    account.subscription_status = "active"
    db.commit()

    res_stripe = client.get("/api/credits/balance")
    assert res_stripe.status_code == 200
    stripe_body = res_stripe.json()
    assert stripe_body["checkout_enabled"] is True
    assert stripe_body["portal_enabled"] is True
    assert stripe_body["demo_switching_enabled"] is False
    assert stripe_body["subscription_status"] == "active"
    assert len(stripe_body["credit_packs"]) == 2
    assert stripe_body["credit_packs"][0] == {
        "id": "pack_50",
        "label": "50 Credit Pack",
        "credits": 50,
        "price_display": "$5",
    }
    # Never expose internal Stripe price IDs in the public balance response
    assert "price_id" not in stripe_body["credit_packs"][0]


def test_checkout_session_subscription_and_credit_pack(env, monkeypatch):
    client = env["client"]

    # Unconfigured returns 503
    unconfigured = client.post("/api/billing/checkout-session", json={"mode": "subscription"})
    assert unconfigured.status_code == 503

    monkeypatch.setattr(settings, "STRIPE_SECRET_KEY", "sk_test_123")
    monkeypatch.setattr(settings, "STRIPE_PRO_PRICE_ID", "price_pro_monthly")
    monkeypatch.setattr(settings, "STRIPE_CREDIT_PACKS", PACKS_JSON)

    captured: list[tuple[str, dict]] = []

    def fake_post(url, *, data, headers, timeout):
        captured.append((url, dict(data)))
        assert headers["Authorization"] == "Bearer sk_test_123"
        return httpx.Response(
            200,
            json={"id": "cs_test_123", "url": "https://checkout.stripe.com/c/pay/cs_test_123"},
        )

    monkeypatch.setattr(httpx, "post", fake_post)

    # Pro subscription checkout
    sub_res = client.post("/api/billing/checkout-session", json={"mode": "subscription"})
    assert sub_res.status_code == 200, sub_res.text
    assert sub_res.json() == {
        "url": "https://checkout.stripe.com/c/pay/cs_test_123",
        "session_id": "cs_test_123",
    }
    assert captured[-1][0].endswith("/checkout/sessions")
    assert captured[-1][1]["mode"] == "subscription"
    assert captured[-1][1]["line_items[0][price]"] == "price_pro_monthly"
    assert captured[-1][1]["metadata[purchase_type]"] == "pro_subscription"

    # Credit pack checkout
    pack_res = client.post(
        "/api/billing/checkout-session",
        json={"mode": "payment", "pack_id": "pack_50"},
    )
    assert pack_res.status_code == 200, pack_res.text
    assert captured[-1][1]["mode"] == "payment"
    assert captured[-1][1]["line_items[0][price]"] == "price_pack_50"
    assert captured[-1][1]["metadata[pack_id]"] == "pack_50"
    assert captured[-1][1]["metadata[credits]"] == "50"

    # Unknown pack returns 400
    bad_pack = client.post(
        "/api/billing/checkout-session",
        json={"mode": "payment", "pack_id": "pack_missing"},
    )
    assert bad_pack.status_code == 400


def test_portal_session_requires_customer_and_returns_url(env, monkeypatch):
    client = env["client"]
    db = env["db"]
    account = env["account"]

    monkeypatch.setattr(settings, "STRIPE_SECRET_KEY", "sk_test_123")

    # Without stripe_customer_id -> 400
    missing = client.post("/api/billing/portal-session")
    assert missing.status_code == 400

    account.stripe_customer_id = "cus_portal_999"
    db.commit()

    def fake_post(url, *, data, headers, timeout):
        assert url.endswith("/billing_portal/sessions")
        assert data["customer"] == "cus_portal_999"
        return httpx.Response(
            200,
            json={"id": "bps_123", "url": "https://billing.stripe.com/p/session/bps_123"},
        )

    monkeypatch.setattr(httpx, "post", fake_post)

    res = client.post("/api/billing/portal-session")
    assert res.status_code == 200, res.text
    assert res.json() == {
        "url": "https://billing.stripe.com/p/session/bps_123",
        "session_id": "bps_123",
    }


def test_webhook_rejects_invalid_and_expired_signatures(env, monkeypatch):
    client = env["client"]
    monkeypatch.setattr(settings, "STRIPE_WEBHOOK_SECRET", WEBHOOK_SECRET)

    payload = json.dumps(
        {"id": "evt_bad", "type": "checkout.session.completed", "data": {}}
    ).encode()

    # Missing signature
    assert client.post("/api/billing/webhook", content=payload).status_code == 400

    # Wrong secret
    bad_sig = _sign_stripe_payload(payload, secret="whsec_wrong")
    assert (
        client.post(
            "/api/billing/webhook",
            content=payload,
            headers={"Stripe-Signature": bad_sig},
        ).status_code
        == 400
    )

    # Expired timestamp (> 5 minutes old)
    stale_sig = _sign_stripe_payload(payload, ts=int(time.time()) - 1000)
    assert (
        client.post(
            "/api/billing/webhook",
            content=payload,
            headers={"Stripe-Signature": stale_sig},
        ).status_code
        == 400
    )


def test_webhook_subscription_lifecycle_and_idempotency(env, monkeypatch):
    client = env["client"]
    db = env["db"]
    applicant = env["applicant"]
    account = env["account"]

    monkeypatch.setattr(settings, "STRIPE_WEBHOOK_SECRET", WEBHOOK_SECRET)
    monkeypatch.setattr(settings, "STRIPE_CREDIT_PACKS", PACKS_JSON)

    # 1. checkout.session.completed for Practice Pro subscription
    sub_event = {
        "id": "evt_sub_checkout_1",
        "type": "checkout.session.completed",
        "data": {
            "object": {
                "id": "cs_sub_1",
                "mode": "subscription",
                "customer": "cus_pro_1",
                "subscription": "sub_pro_1",
                "client_reference_id": str(applicant.id),
                "metadata": {
                    "applicant_id": str(applicant.id),
                    "purchase_type": "pro_subscription",
                },
            }
        },
    }
    raw_sub = json.dumps(sub_event).encode()
    sig_sub = _sign_stripe_payload(raw_sub)

    first = client.post(
        "/api/billing/webhook",
        content=raw_sub,
        headers={"Stripe-Signature": sig_sub},
    )
    assert first.status_code == 200, first.text
    assert first.json()["credits_added"] == 240  # 60 -> 300

    db.expire_all()
    refreshed = db.scalars(select(CreditAccount).where(CreditAccount.id == account.id)).one()
    assert refreshed.is_premium is True
    assert refreshed.weekly_credit_limit == 300
    assert refreshed.current_credits == 300
    assert refreshed.total_earned == 300
    assert refreshed.stripe_customer_id == "cus_pro_1"
    assert refreshed.stripe_subscription_id == "sub_pro_1"
    assert refreshed.subscription_status == "active"

    # Replay same event ID -> idempotent, zero duplicate rows, no double credit
    replay = client.post(
        "/api/billing/webhook",
        content=raw_sub,
        headers={"Stripe-Signature": sig_sub},
    )
    assert replay.status_code == 200, replay.text
    assert replay.json().get("duplicate") is True
    db.expire_all()
    refreshed = db.scalars(select(CreditAccount).where(CreditAccount.id == account.id)).one()
    assert refreshed.current_credits == 300
    assert refreshed.total_earned == 300
    assert (
        db.scalar(
            select(func.count(CreditTransaction.id)).where(
                CreditTransaction.account_id == account.id
            )
        )
        == 1
    )

    # 2. One-time credit pack purchase with receipt_url
    pack_event = {
        "id": "evt_pack_1",
        "type": "checkout.session.completed",
        "data": {
            "object": {
                "id": "cs_pack_1",
                "mode": "payment",
                "customer": "cus_pro_1",
                "receipt_url": "https://pay.stripe.com/receipts/pack_1",
                "metadata": {
                    "applicant_id": str(applicant.id),
                    "purchase_type": "credit_pack",
                    "pack_id": "pack_50",
                    "credits": "50",
                },
            }
        },
    }
    raw_pack = json.dumps(pack_event).encode()
    pack_res = client.post(
        "/api/billing/webhook",
        content=raw_pack,
        headers={"Stripe-Signature": _sign_stripe_payload(raw_pack)},
    )
    assert pack_res.status_code == 200, pack_res.text
    assert pack_res.json()["credits_added"] == 50

    # Replay credit pack event -> still 350 credits, no duplicate
    pack_replay = client.post(
        "/api/billing/webhook",
        content=raw_pack,
        headers={"Stripe-Signature": _sign_stripe_payload(raw_pack)},
    )
    assert pack_replay.status_code == 200
    assert pack_replay.json().get("duplicate") is True
    db.expire_all()
    refreshed = db.scalars(select(CreditAccount).where(CreditAccount.id == account.id)).one()
    assert refreshed.current_credits == 350
    assert refreshed.total_earned == 350

    # 3. invoice.paid stores hosted_invoice_url as receipt_url without double-crediting
    invoice_event = {
        "id": "evt_inv_1",
        "type": "invoice.paid",
        "data": {
            "object": {
                "id": "in_123",
                "customer": "cus_pro_1",
                "subscription": "sub_pro_1",
                "billing_reason": "subscription_cycle",
                "hosted_invoice_url": "https://invoice.stripe.com/i/in_123",
            }
        },
    }
    raw_inv = json.dumps(invoice_event).encode()
    inv_res = client.post(
        "/api/billing/webhook",
        content=raw_inv,
        headers={"Stripe-Signature": _sign_stripe_payload(raw_inv)},
    )
    assert inv_res.status_code == 200, inv_res.text

    # 4. customer.subscription.deleted downgrades is_premium and weekly_credit_limit
    cancel_event = {
        "id": "evt_sub_del_1",
        "type": "customer.subscription.deleted",
        "data": {
            "object": {
                "id": "sub_pro_1",
                "customer": "cus_pro_1",
            }
        },
    }
    raw_cancel = json.dumps(cancel_event).encode()
    cancel_res = client.post(
        "/api/billing/webhook",
        content=raw_cancel,
        headers={"Stripe-Signature": _sign_stripe_payload(raw_cancel)},
    )
    assert cancel_res.status_code == 200, cancel_res.text

    db.expire_all()
    refreshed = db.scalars(select(CreditAccount).where(CreditAccount.id == account.id)).one()
    assert refreshed.is_premium is False
    assert refreshed.weekly_credit_limit == 60
    assert refreshed.subscription_status == "canceled"
    assert refreshed.stripe_subscription_id is None


def test_paginated_ledger_lifetime_totals_receipts_and_csv_export(env):
    client = env["client"]
    db = env["db"]
    account = env["account"]

    # Insert 75 rows (>50) across spend, refill, bonus, refund
    now = utcnow()
    rows = []
    for i in range(75):
        if i % 4 == 0:
            tx_type, amount = "spend", -10
        elif i % 4 == 1:
            tx_type, amount = "refill", 60
        elif i % 4 == 2:
            tx_type, amount = "bonus", 25
        else:
            tx_type, amount = "refund", 10
        meta = {"receipt_url": f"https://pay.stripe.com/receipts/{i}"} if i == 0 else None
        rows.append(
            {
                "account_id": account.id,
                "transaction_type": tx_type,
                "amount": amount,
                "balance_after": 100,
                "activity_type": "full_interview",
                "description": f"Tx #{i}",
                "transaction_metadata": meta,
                "created_at": now - dt.timedelta(minutes=i),
            }
        )
    db.execute(insert(CreditTransaction), rows)
    db.commit()

    # Expected lifetime totals across all 75 rows (not just first 50!)
    expected_spent = sum(abs(r["amount"]) for r in rows if r["transaction_type"] == "spend")
    expected_refilled = sum(r["amount"] for r in rows if r["transaction_type"] == "refill")
    expected_bonuses = sum(r["amount"] for r in rows if r["transaction_type"] == "bonus")
    expected_refunded = sum(r["amount"] for r in rows if r["transaction_type"] == "refund")

    page1 = client.get("/api/credits/transactions/ledger", params={"skip": 0, "limit": 50})
    assert page1.status_code == 200, page1.text
    p1 = page1.json()
    assert len(p1["items"]) == 50
    assert p1["total_count"] == 75
    assert p1["has_more"] is True
    assert p1["items"][0]["receipt_url"] == "https://pay.stripe.com/receipts/0"
    assert p1["summary"] == {
        "total_spent": expected_spent,
        "total_refilled": expected_refilled,
        "total_bonuses": expected_bonuses,
        "total_refunded": expected_refunded,
    }

    page2 = client.get("/api/credits/transactions/ledger", params={"skip": 50, "limit": 50})
    assert page2.status_code == 200, page2.text
    p2 = page2.json()
    assert len(p2["items"]) == 25
    assert p2["total_count"] == 75
    assert p2["has_more"] is False
    assert p2["summary"] == p1["summary"]
    assert {r["id"] for r in p1["items"]}.isdisjoint({r["id"] for r in p2["items"]})

    # Filtered ledger preserves lifetime summary while paginating filtered rows
    filtered = client.get(
        "/api/credits/transactions/ledger",
        params={"skip": 0, "limit": 10, "transaction_type": "spend"},
    )
    assert filtered.status_code == 200
    f_body = filtered.json()
    assert len(f_body["items"]) == 10
    assert all(r["transaction_type"] == "spend" for r in f_body["items"])
    assert f_body["total_count"] == sum(1 for r in rows if r["transaction_type"] == "spend")
    assert f_body["summary"]["total_spent"] == expected_spent

    # CSV export includes all 75 rows + header + receipt_url
    csv_res = client.get("/api/credits/transactions/export")
    assert csv_res.status_code == 200, csv_res.text
    assert csv_res.headers["content-type"].startswith("text/csv")
    assert "credit-transactions.csv" in csv_res.headers["content-disposition"]
    parsed_csv = list(csv.reader(io.StringIO(csv_res.text)))
    assert parsed_csv[0] == [
        "id",
        "created_at",
        "transaction_type",
        "activity_type",
        "amount",
        "balance_after",
        "description",
        "receipt_url",
    ]
    assert len(parsed_csv) == 76
    assert parsed_csv[1][-1] == "https://pay.stripe.com/receipts/0"
