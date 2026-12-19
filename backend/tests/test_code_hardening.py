"""
P1.4 verification/reset-code hardening regression tests.

Covers:
- verify-code brute-force lockout (5 failed attempts -> 429 + code invalidated)
- uniform responses on /api/auth/resend-verification (no account enumeration)
- uniform responses on /api/auth/forgot-password
- reset-password brute-force lockout
"""

import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.core.time import utcnow
from app.db import Base, User
from app.main import app, get_db

engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)

import datetime as dt


@pytest.fixture(name="env")
def fixture_env():
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()
    try:
        user = User(
            id=41,
            email="codes@example.com",
            password_hash="x",
            role="student",
            name="Codes",
            is_active=True,
            is_verified=False,
            verification_token="123456-deadbeef",
            verification_token_created_at=utcnow(),
            password_reset_token="654321",
            password_reset_expires=utcnow() + dt.timedelta(minutes=30),
        )
        db.add(user)
        db.commit()
        yield {"db": db}
    finally:
        db.close()
        Base.metadata.drop_all(bind=engine)


@pytest.fixture(name="client", autouse=True)
def fixture_client(env):
    def override_get_db():
        try:
            yield env["db"]
        finally:
            pass

    app.dependency_overrides[get_db] = override_get_db
    yield TestClient(app)
    app.dependency_overrides.clear()


def test_verify_code_success(env):
    from app.routers.deps import rate_limiting_storage

    rate_limiting_storage.clear()
    client = TestClient(app)
    r = client.post("/api/auth/verify-code", json={"email": "codes@example.com", "code": "123456"})
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "success"
    assert body["message"] == "Email verified successfully"
    assert body["token_type"] == "bearer"
    assert isinstance(body["access_token"], str) and body["access_token"]
    assert body["user"] == {
        "id": 41,
        "email": "codes@example.com",
        "name": "Codes",
        "role": "student",
        "is_verified": True,
    }

    # The issued token authenticates protected endpoints immediately.
    me = client.get("/api/auth/me", headers={"Authorization": f"Bearer {body['access_token']}"})
    assert me.status_code == 200
    assert me.json()["email"] == "codes@example.com"


def test_verify_code_deactivated_user_omits_token(env):
    from app.routers.deps import rate_limiting_storage

    rate_limiting_storage.clear()
    user = env["db"].scalars(select(User).where(User.email == "codes@example.com")).first()
    user.is_active = False
    env["db"].commit()

    client = TestClient(app)
    r = client.post("/api/auth/verify-code", json={"email": "codes@example.com", "code": "123456"})
    assert r.status_code == 200
    body = r.json()
    assert body == {"status": "success", "message": "Email verified successfully"}
    assert "access_token" not in body
    assert "user" not in body


def test_verify_code_expired_and_already_verified_return_uniform_400(env):
    from app.routers.deps import rate_limiting_storage

    rate_limiting_storage.clear()
    user = env["db"].scalars(select(User).where(User.email == "codes@example.com")).first()
    user.verification_token_created_at = utcnow() - dt.timedelta(hours=2)
    env["db"].commit()

    client = TestClient(app)
    expired = client.post(
        "/api/auth/verify-code", json={"email": "codes@example.com", "code": "123456"}
    )
    assert expired.status_code == 400
    assert expired.json()["detail"] == "Invalid or expired verification code"
    assert "access_token" not in expired.json()

    user.is_verified = True
    user.verification_token_created_at = utcnow()
    env["db"].commit()

    already = client.post(
        "/api/auth/verify-code", json={"email": "codes@example.com", "code": "123456"}
    )
    assert already.status_code == 400
    assert already.json()["detail"] == "Invalid or expired verification code"
    assert "access_token" not in already.json()


def test_verify_code_lockout_after_five_failures(env):
    from app.routers.deps import rate_limiting_storage

    rate_limiting_storage.clear()
    client = TestClient(app)
    for i in range(5):
        r = client.post(
            "/api/auth/verify-code", json={"email": "codes@example.com", "code": "000000"}
        )
        if i < 4:
            assert r.status_code == 400
        else:
            assert r.status_code == 400  # 5th failure recorded normally

    # 6th attempt hits the lockout (429), even with the CORRECT code
    r = client.post("/api/auth/verify-code", json={"email": "codes@example.com", "code": "123456"})
    assert r.status_code == 429

    # The stored code must have been invalidated by the lockout.
    user = env["db"].scalars(select(User).where(User.email == "codes@example.com")).first()
    env["db"].refresh(user)
    assert user.verification_token is None


def test_verify_code_uniform_lockout_across_account_states(env):
    """Six failed attempts must produce identical [400]*5 + [429] responses for
    unverified, already-verified, and nonexistent emails, without mutating
    already-verified users on lockout."""
    from app.routers.deps import rate_limiting_storage

    verified_user = User(
        id=42,
        email="verified@example.com",
        password_hash="x",
        role="student",
        name="Verified",
        is_active=True,
        is_verified=True,
        verification_token="kept-token",
        verification_token_created_at=utcnow(),
    )
    env["db"].add(verified_user)
    env["db"].commit()

    client = TestClient(app)
    for email in ("codes@example.com", "verified@example.com", "nonexistent@example.com"):
        rate_limiting_storage.clear()
        responses = [
            client.post("/api/auth/verify-code", json={"email": email, "code": "000000"})
            for _ in range(6)
        ]
        statuses = [r.status_code for r in responses]
        assert statuses == [400, 400, 400, 400, 400, 429], (email, statuses)
        assert responses[-1].json()["detail"] == (
            "Too many incorrect attempts. Request a new verification code."
        )

    env["db"].refresh(verified_user)
    assert verified_user.is_verified is True
    assert verified_user.verification_token == "kept-token"


def test_verify_code_mixed_case_and_expired_or_missing_token_lockout(env):
    """Mixed-case probes share one normalized counter, and expired or
    missing-token failure branches also count toward the per-email lockout."""
    from app.routers.deps import rate_limiting_storage

    expired_user = User(
        id=43,
        email="expired@example.com",
        password_hash="x",
        role="student",
        name="Expired",
        is_active=True,
        is_verified=False,
        verification_token="123456-expired1",
        verification_token_created_at=utcnow() - dt.timedelta(hours=2),
    )
    no_token_user = User(
        id=44,
        email="notoken@example.com",
        password_hash="x",
        role="student",
        name="NoToken",
        is_active=True,
        is_verified=False,
        verification_token=None,
        verification_token_created_at=None,
    )
    env["db"].add_all([expired_user, no_token_user])
    env["db"].commit()

    client = TestClient(app)

    # Mixed-case probes against a nonexistent email share one counter.
    rate_limiting_storage.clear()
    mixed_variants = [
        "Ghost@Example.com",
        "ghost@example.com",
        "GHOST@EXAMPLE.COM",
        "  ghost@Example.com  ",
        "gHoSt@eXaMpLe.CoM",
        "ghost@example.com",
    ]
    mixed_statuses = [
        client.post("/api/auth/verify-code", json={"email": variant, "code": "000000"}).status_code
        for variant in mixed_variants
    ]
    assert mixed_statuses == [400, 400, 400, 400, 400, 429]

    # Expired code (even with matching code string) counts toward lockout.
    rate_limiting_storage.clear()
    expired_statuses = [
        client.post(
            "/api/auth/verify-code", json={"email": "expired@example.com", "code": "123456"}
        ).status_code
        for _ in range(6)
    ]
    assert expired_statuses == [400, 400, 400, 400, 400, 429]

    # Unverified user with no stored token counts toward lockout.
    rate_limiting_storage.clear()
    no_token_statuses = [
        client.post(
            "/api/auth/verify-code", json={"email": "notoken@example.com", "code": "000000"}
        ).status_code
        for _ in range(6)
    ]
    assert no_token_statuses == [400, 400, 400, 400, 400, 429]


def test_resend_verification_no_enumeration(env):
    client = TestClient(app)
    known = client.post("/api/auth/resend-verification", json={"email": "codes@example.com"})
    unknown = client.post("/api/auth/resend-verification", json={"email": "ghost@example.com"})

    # Both return 200 with the same generic message shape.
    assert known.status_code == 200
    assert unknown.status_code == 200
    assert known.json() == unknown.json()


def test_forgot_password_no_enumeration(env):
    client = TestClient(app)
    known = client.post("/api/auth/forgot-password", json={"email": "codes@example.com"})
    unknown = client.post("/api/auth/forgot-password", json={"email": "ghost@example.com"})

    assert known.status_code == unknown.status_code == 200
    assert known.json() == unknown.json()


def test_reset_password_lockout_after_five_failures(env):
    from app.routers.deps import rate_limiting_storage

    rate_limiting_storage.clear()
    client = TestClient(app)
    # A different address each time keeps the per-IP counter (not the
    # per-account one) as the gate under test.
    for i in range(6):
        r = client.post(
            "/api/auth/reset-password",
            json={
                "code": "999999",
                "new_password": "newpassword1",
                "email": f"ghost{i}@example.com",
            },
        )
        if i >= 5:
            assert r.status_code == 429  # per-IP lockout
        else:
            assert r.status_code == 400


def test_reset_password_per_account_lockout_invalidates_code(env):
    """Guesses bound to an account (via email) trip a per-account lockout that
    invalidates the live code — a resend is required even with the right code."""
    from app.routers.deps import rate_limiting_storage

    rate_limiting_storage.clear()
    client = TestClient(app)

    for i in range(5):
        r = client.post(
            "/api/auth/reset-password",
            json={
                "code": "000000",
                "new_password": "newpassword1",
                "email": "codes@example.com",
            },
        )
        assert r.status_code == 400

    # 6th attempt hits the per-account lockout and the code is invalidated.
    r = client.post(
        "/api/auth/reset-password",
        json={
            "code": "000000",
            "new_password": "newpassword1",
            "email": "codes@example.com",
        },
    )
    assert r.status_code == 429

    user = env["db"].scalars(select(User).where(User.email == "codes@example.com")).first()
    env["db"].refresh(user)
    assert user.password_reset_token is None

    # Even the previously-correct code is now dead.
    r = client.post(
        "/api/auth/reset-password",
        json={
            "code": "654321",
            "new_password": "newpassword1",
            "email": "codes@example.com",
        },
    )
    assert r.status_code in (400, 429)


def test_reset_password_success_with_email(env):
    """The documented account-bound flow still resets the password and clears
    the code (invalidate-on-success)."""
    from app.auth import verify_password
    from app.routers.deps import rate_limiting_storage

    rate_limiting_storage.clear()
    client = TestClient(app)

    r = client.post(
        "/api/auth/reset-password",
        json={
            "code": "654321",
            "new_password": "newpassword1",
            "email": "codes@example.com",
        },
    )
    assert r.status_code == 200

    user = env["db"].scalars(select(User).where(User.email == "codes@example.com")).first()
    env["db"].refresh(user)
    assert user.password_reset_token is None
    assert user.password_reset_expires is None
    assert verify_password("newpassword1", user.password_hash)


def test_reset_password_unknown_email_uniform(env):
    """Account-bound guesses for unknown emails return the same uniform 400
    (no enumeration oracle)."""
    from app.routers.deps import rate_limiting_storage

    rate_limiting_storage.clear()
    client = TestClient(app)

    r = client.post(
        "/api/auth/reset-password",
        json={
            "code": "000000",
            "new_password": "newpassword1",
            "email": "ghost@example.com",
        },
    )
    assert r.status_code == 400
    assert r.json()["detail"] == "Invalid or expired reset code"


def test_forgot_password_short_reset_ttl(env):
    """Reset codes carry the shortened TTL (10 min), not the 30-min default."""
    import datetime as dt

    from app.routers.deps import rate_limiting_storage

    rate_limiting_storage.clear()
    client = TestClient(app)

    r = client.post("/api/auth/forgot-password", json={"email": "codes@example.com"})
    assert r.status_code == 200

    user = env["db"].scalars(select(User).where(User.email == "codes@example.com")).first()
    env["db"].refresh(user)
    assert user.password_reset_token
    remaining = user.password_reset_expires - utcnow()
    assert remaining <= dt.timedelta(minutes=11)
    assert remaining > dt.timedelta(minutes=0)
