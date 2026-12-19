"""Credential-layer hardening (C30a).

Pins the six defects in one place:

* login had no failed-attempt lockout at all;
* reset-password accepted a code-only request (no email), so the stored code
  was never bound to an account budget;
* every auth lookup compared the email case-sensitively although registration
  lowercases it, so a mixed-case signup could not verify and forgot/reset
  silently no-opped with a 200;
* change-password accepted a one-character password and had no throttle;
* verify-code answered "already verified" with a 200 oracle for a verified
  address and a 400 for an unknown one;
* the "3 per hour" per-address email cap actually counted a 15-minute window.
"""

from __future__ import annotations

import datetime as dt
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.auth import OAUTH_PASSWORD_SENTINEL, get_current_user, get_password_hash  # noqa: E402
from app.core.time import utcnow  # noqa: E402
from app.db import Base, SecurityAttempt, User  # noqa: E402
from app.main import app, get_db  # noqa: E402

PASSWORD = "correct-old-password"
PASSWORD_HASH = get_password_hash(PASSWORD)
EMAIL = "mixed@example.com"
MIXED_CASE_EMAIL = "Mixed@Example.COM"

engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


@pytest.fixture(name="env")
def fixture_env():
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()
    try:
        user = User(
            id=81,
            email=EMAIL,
            password_hash=PASSWORD_HASH,
            role="student",
            name="Mixed Case",
            is_active=True,
            is_verified=True,
            verification_token="123456-deadbeef",
            verification_token_created_at=utcnow(),
            password_reset_token="654321",
            password_reset_expires=utcnow() + dt.timedelta(minutes=30),
        )
        db.add(user)
        db.commit()
        yield {"db": db, "user": user}
    finally:
        db.close()
        Base.metadata.drop_all(bind=engine)


@pytest.fixture(name="client")
def fixture_client(env):
    def override_get_db():
        yield env["db"]

    app.dependency_overrides[get_db] = override_get_db
    try:
        yield TestClient(app)
    finally:
        app.dependency_overrides.clear()


@pytest.fixture(name="authed_client")
def fixture_authed_client(env):
    def override_get_db():
        yield env["db"]

    def override_user():
        return env["user"]

    app.dependency_overrides[get_db] = override_get_db
    app.dependency_overrides[get_current_user] = override_user
    try:
        yield TestClient(app)
    finally:
        app.dependency_overrides.clear()


@pytest.fixture(autouse=True)
def _no_smtp(monkeypatch):
    """Keep the suite off the network even when the developer's `.env` has
    Gmail credentials; the code paths under test do not depend on delivery."""
    import app.email_verification as email_verification

    monkeypatch.setattr(email_verification, "send_verification_code_email", lambda **_: True)
    monkeypatch.setattr(email_verification, "send_password_reset_code_email", lambda **_: True)


@pytest.fixture(autouse=True)
def _clear_ip_rate_limits():
    from app.routers.deps import rate_limiting_storage

    rate_limiting_storage.clear()
    yield
    rate_limiting_storage.clear()


def _login(client, email: str = EMAIL, password: str = PASSWORD):
    return client.post(
        "/api/auth/login",
        data={"username": email, "password": password},
    )


# ---------------------------------------------------------------------------
# 1. Login lockout
# ---------------------------------------------------------------------------


def test_login_locks_out_after_five_failed_passwords(client):
    for _ in range(5):
        response = _login(client, password="not-the-password")
        assert response.status_code == 401

    # The sixth attempt is refused even with the correct password.
    locked = _login(client)
    assert locked.status_code == 429
    assert locked.json()["code"] == "login_locked"


def test_login_lockout_does_not_reveal_whether_the_email_exists(client, env):
    """An unknown address and a known one hit the same lockout, so the
    counter is not an account-existence oracle."""
    from app.routers.deps import rate_limiting_storage

    for _ in range(5):
        assert _login(client, email="ghost@example.com", password="nope").status_code == 401
    unknown = _login(client, email="ghost@example.com", password="nope")
    assert unknown.status_code == 429

    # Reset the per-IP bucket between the two 6-request probes so this test
    # exercises the per-email lockout rather than the 10 req/min IP cap.
    rate_limiting_storage.clear()

    for _ in range(5):
        assert _login(client, password="nope").status_code == 401
    known = _login(client)
    assert known.status_code == 429
    assert unknown.json()["detail"] == known.json()["detail"]


def test_login_success_clears_failed_attempts(client):
    for _ in range(4):
        assert _login(client, password="nope").status_code == 401

    assert _login(client).status_code == 200

    # The counter restarted: four fresh failures are still 401, not 429.
    for _ in range(4):
        assert _login(client, password="nope").status_code == 401


def test_login_ip_rate_limit_blocks_password_spraying(client, env):
    """More than 10 rapid logins across distinct emails from one IP hit 429
    before touching the database or password verification."""
    for i in range(1, 11):
        response = _login(client, email=f"spray-{i}@example.com", password="wrong-pass-123")
        assert response.status_code == 401

    throttled = _login(client, email="spray-11@example.com", password="wrong-pass-123")
    assert throttled.status_code == 429
    assert "Rate limit exceeded" in throttled.json()["detail"]

    # The 11th request was rejected before any DB lookup or attempt recording.
    recorded = env["db"].scalar(
        select(func.count())
        .select_from(SecurityAttempt)
        .where(SecurityAttempt.attempt_key == "login:spray-11@example.com")
    )
    assert recorded == 0


def test_login_oauth_only_account_locks_out_after_five_probes(client, env):
    """Five password-login probes against an OAuth-only account return 400
    login_method_mismatch, and the sixth hits 429 login_locked."""
    oauth_email = "oauth-probe@example.com"
    env["db"].add(
        User(
            id=82,
            email=oauth_email,
            password_hash=OAUTH_PASSWORD_SENTINEL,
            role="student",
            name="OAuth Probe",
            is_active=True,
            is_verified=True,
        )
    )
    env["db"].commit()

    for _ in range(5):
        response = _login(client, email=oauth_email, password="wrong-pass-123")
        assert response.status_code == 400
        assert response.json()["code"] == "login_method_mismatch"

    locked = _login(client, email=oauth_email, password="wrong-pass-123")
    assert locked.status_code == 429
    assert locked.json()["code"] == "login_locked"


# ---------------------------------------------------------------------------
# 2. Reset must be account-bound (email required)
# ---------------------------------------------------------------------------


def test_reset_password_code_only_request_is_rejected(client, env):
    response = client.post(
        "/api/auth/reset-password",
        json={"code": "654321", "new_password": "newpassword1"},
    )
    assert response.status_code == 422

    user = env["user"]
    env["db"].refresh(user)
    # The code was not consumed by the rejected request.
    assert user.password_reset_token == "654321"


def test_reset_password_attempt_budget_invalidates_the_code(client, env):
    for _ in range(5):
        response = client.post(
            "/api/auth/reset-password",
            json={
                "email": MIXED_CASE_EMAIL,
                "code": "000000",
                "new_password": "newpassword1",
            },
        )
        assert response.status_code == 400

    response = client.post(
        "/api/auth/reset-password",
        json={
            "email": MIXED_CASE_EMAIL,
            "code": "654321",
            "new_password": "newpassword1",
        },
    )
    assert response.status_code == 429

    user = env["user"]
    env["db"].refresh(user)
    assert user.password_reset_token is None
    assert user.password_reset_expires is None


# ---------------------------------------------------------------------------
# 3. Mixed-case email lookups
# ---------------------------------------------------------------------------


def test_forgot_password_accepts_mixed_case_email(client, env):
    user = env["user"]
    user.password_reset_token = None
    user.password_reset_expires = None
    env["db"].commit()

    response = client.post("/api/auth/forgot-password", json={"email": MIXED_CASE_EMAIL})
    assert response.status_code == 200

    env["db"].refresh(user)
    assert user.password_reset_token
    assert user.password_reset_expires > utcnow()


def test_resend_verification_accepts_mixed_case_email(client, env):
    user = env["user"]
    user.is_verified = False
    user.verification_token = "OLD-code"
    user.verification_token_created_at = utcnow() - dt.timedelta(hours=1)
    env["db"].commit()

    response = client.post("/api/auth/resend-verification", json={"email": MIXED_CASE_EMAIL})
    assert response.status_code == 200

    env["db"].refresh(user)
    assert user.verification_token
    assert user.verification_token != "OLD-code"


def test_verify_code_accepts_mixed_case_email(client, env):
    user = env["user"]
    user.is_verified = False
    env["db"].commit()

    response = client.post(
        "/api/auth/verify-code",
        json={"email": MIXED_CASE_EMAIL, "code": "123456"},
    )
    assert response.status_code == 200

    env["db"].refresh(user)
    assert user.is_verified is True


# ---------------------------------------------------------------------------
# 4. Change-password minimum and throttle
# ---------------------------------------------------------------------------


def test_change_password_rejects_a_one_character_password(authed_client, env):
    response = authed_client.patch(
        "/api/auth/change-password",
        json={"current_password": PASSWORD, "new_password": "x"},
    )
    assert response.status_code == 400
    assert response.json()["detail"] == "Password must be at least 8 characters"


def test_change_password_locks_out_after_five_wrong_current_passwords(authed_client):
    for _ in range(5):
        response = authed_client.patch(
            "/api/auth/change-password",
            json={"current_password": "wrong", "new_password": "newpassword1"},
        )
        # A wrong current password is a form credential check, not a session
        # expiry: 400 keeps the frontend's 401 interceptor out of the way.
        assert response.status_code == 400
        assert response.json()["detail"] == "Current password is incorrect"

    response = authed_client.patch(
        "/api/auth/change-password",
        json={"current_password": PASSWORD, "new_password": "newpassword1"},
    )
    assert response.status_code == 429


def test_change_password_without_a_token_is_still_401(client):
    """An actually invalid credential keeps its 401 — only the form's own
    current-password check answers 400."""
    response = client.patch(
        "/api/auth/change-password",
        json={"current_password": PASSWORD, "new_password": "newpassword1"},
    )
    assert response.status_code == 401


# ---------------------------------------------------------------------------
# 5. verify-code is uniform on an already-verified account
# ---------------------------------------------------------------------------


def test_verify_code_on_a_verified_account_is_a_generic_400(client, env):
    user = env["user"]
    user.is_verified = True
    env["db"].commit()

    response = client.post(
        "/api/auth/verify-code",
        json={"email": EMAIL, "code": "123456"},
    )
    assert response.status_code == 400
    assert response.json()["detail"] == "Invalid or expired verification code"


# ---------------------------------------------------------------------------
# 6. The per-address email cap is 3 sends per HOUR, not 3 per 15 minutes
# ---------------------------------------------------------------------------


def test_forgot_password_fourth_send_within_the_hour_is_throttled(client, env, monkeypatch):
    import app.email_verification as email_verification

    sent = []
    monkeypatch.setattr(
        email_verification,
        "send_password_reset_code_email",
        lambda **kwargs: sent.append(kwargs) or True,
    )

    for _ in range(3):
        response = client.post("/api/auth/forgot-password", json={"email": MIXED_CASE_EMAIL})
        assert response.status_code == 200

    env["db"].refresh(env["user"])
    third_token = env["user"].password_reset_token
    assert len(sent) == 3

    response = client.post("/api/auth/forgot-password", json={"email": MIXED_CASE_EMAIL})
    assert response.status_code == 200
    assert response.json() == {
        "message": "If the email exists, a password reset code has been sent"
    }
    assert len(sent) == 3
    env["db"].refresh(env["user"])
    assert env["user"].password_reset_token == third_token


def test_forgot_password_cap_uses_a_one_hour_window(client, env, monkeypatch):
    """Three sends 20 minutes ago still count: the cap is hourly."""
    import app.email_verification as email_verification

    sent = []
    monkeypatch.setattr(
        email_verification,
        "send_password_reset_code_email",
        lambda **kwargs: sent.append(kwargs) or True,
    )
    original_token = env["user"].password_reset_token

    for _ in range(3):
        env["db"].add(
            SecurityAttempt(
                attempt_key=f"forgot:{EMAIL}",
                created_at=utcnow() - dt.timedelta(minutes=20),
            )
        )
    env["db"].commit()

    response = client.post("/api/auth/forgot-password", json={"email": EMAIL})
    assert response.status_code == 200
    assert len(sent) == 0
    env["db"].refresh(env["user"])
    assert env["user"].password_reset_token == original_token


def test_resend_verification_fourth_send_within_the_hour_is_throttled(client, env, monkeypatch):
    import app.email_verification as email_verification

    sent = []
    monkeypatch.setattr(
        email_verification,
        "send_verification_code_email",
        lambda **kwargs: sent.append(kwargs) or True,
    )

    user = env["user"]
    user.is_verified = False
    env["db"].commit()

    for _ in range(3):
        response = client.post("/api/auth/resend-verification", json={"email": MIXED_CASE_EMAIL})
        assert response.status_code == 200

    env["db"].refresh(user)
    third_token = user.verification_token
    assert len(sent) == 3

    response = client.post("/api/auth/resend-verification", json={"email": MIXED_CASE_EMAIL})
    assert response.status_code == 200
    assert response.json() == {
        "status": "success",
        "message": "If the email exists and is unverified, a new code has been sent",
    }
    assert len(sent) == 3
    env["db"].refresh(user)
    assert user.verification_token == third_token


def test_forgot_password_per_email_throttle_is_uniform_across_known_and_unknown(env, monkeypatch):
    import app.email_verification as email_verification

    sent = []
    monkeypatch.setattr(
        email_verification,
        "send_password_reset_code_email",
        lambda **kwargs: sent.append(kwargs) or True,
    )

    def override_get_db():
        yield env["db"]

    app.dependency_overrides[get_db] = override_get_db
    try:
        client1 = TestClient(app, client=("10.0.0.1", 50000))
        client2 = TestClient(app, client=("10.0.0.2", 50000))

        registered_resps = [
            client1.post("/api/auth/forgot-password", json={"email": EMAIL}) for _ in range(4)
        ]
        unknown_resps = [
            client2.post("/api/auth/forgot-password", json={"email": "unknown@example.com"})
            for _ in range(4)
        ]

        assert [r.status_code for r in registered_resps] == [200, 200, 200, 200]
        assert [r.status_code for r in unknown_resps] == [200, 200, 200, 200]
        assert [r.json() for r in registered_resps] == [r.json() for r in unknown_resps]
        assert len(sent) == 3
        assert all(call["to_email"] == EMAIL for call in sent)
    finally:
        app.dependency_overrides.clear()


def test_resend_verification_per_email_throttle_is_uniform_across_known_and_unknown(
    env, monkeypatch
):
    import app.email_verification as email_verification

    sent = []
    monkeypatch.setattr(
        email_verification,
        "send_verification_code_email",
        lambda **kwargs: sent.append(kwargs) or True,
    )

    user = env["user"]
    user.is_verified = False
    env["db"].commit()

    def override_get_db():
        yield env["db"]

    app.dependency_overrides[get_db] = override_get_db
    try:
        client1 = TestClient(app, client=("10.0.0.11", 50000))
        client2 = TestClient(app, client=("10.0.0.12", 50000))

        unverified_resps = [
            client1.post("/api/auth/resend-verification", json={"email": EMAIL}) for _ in range(4)
        ]
        unknown_resps = [
            client2.post("/api/auth/resend-verification", json={"email": "unknown@example.com"})
            for _ in range(4)
        ]

        assert [r.status_code for r in unverified_resps] == [200, 200, 200, 200]
        assert [r.status_code for r in unknown_resps] == [200, 200, 200, 200]
        assert [r.json() for r in unverified_resps] == [r.json() for r in unknown_resps]
        assert len(sent) == 3
        assert all(call["to_email"] == EMAIL for call in sent)
    finally:
        app.dependency_overrides.clear()


# ---------------------------------------------------------------------------
# 7. Registration surfaces verification_email_sent without blocking signup
# ---------------------------------------------------------------------------


def test_register_reports_verification_email_sent_true(client):
    response = client.post(
        "/api/auth/register",
        json={
            "email": "delivered@example.com",
            "password": "strongpassword123",
            "name": "Delivered User",
            "role": "student",
        },
    )
    assert response.status_code == 200
    body = response.json()
    assert body["email"] == "delivered@example.com"
    assert body["is_verified"] is False
    assert body["verification_email_sent"] is True


def test_register_reports_verification_email_sent_false_on_smtp_failure(client, env, monkeypatch):
    import app.email_verification as email_verification

    monkeypatch.setattr(email_verification, "send_verification_code_email", lambda **_: False)

    response = client.post(
        "/api/auth/register",
        json={
            "email": "failed-smtp@example.com",
            "password": "strongpassword123",
            "name": "Failed SMTP User",
            "role": "student",
        },
    )
    assert response.status_code == 200
    body = response.json()
    assert body["email"] == "failed-smtp@example.com"
    assert body["verification_email_sent"] is False
    assert (
        env["db"].scalars(select(User).where(User.email == "failed-smtp@example.com")).first()
        is not None
    )


def test_register_reports_verification_email_sent_false_on_smtp_exception(client, env, monkeypatch):
    import app.email_verification as email_verification

    def _boom(**_):
        raise RuntimeError("SMTP unavailable")

    monkeypatch.setattr(email_verification, "send_verification_code_email", _boom)

    response = client.post(
        "/api/auth/register",
        json={
            "email": "exception-smtp@example.com",
            "password": "strongpassword123",
            "name": "Exception SMTP User",
            "role": "student",
        },
    )
    assert response.status_code == 200
    body = response.json()
    assert body["email"] == "exception-smtp@example.com"
    assert body["verification_email_sent"] is False
    assert (
        env["db"].scalars(select(User).where(User.email == "exception-smtp@example.com")).first()
        is not None
    )
