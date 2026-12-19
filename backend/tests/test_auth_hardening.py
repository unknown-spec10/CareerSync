"""Regression tests for the auth hardening pass.

Covers the defects that let a URL-exposed credential become a login:

* the OAuth exchange code could be redeemed by anyone who saw ``?exchange=``;
* reset-code and password-hash exception text reached the logs;
* a 5-minute ``resume_preview`` token was a full session credential;
* two reset codes could collide on ``users.password_reset_token``;
* ``get_current_user_optional`` swallowed database failures and opened a second
  session; the reset email promised 30 minutes for a 10-minute code;
* an OAuth provider error was echoed verbatim into a redirect;
* unknown/verified addresses burned the per-address mail cap, and registration
  had no IP throttle.

Each test fails against the pre-fix code and pins the new behaviour.
"""

from __future__ import annotations

import datetime as dt
import logging
import sys
from pathlib import Path
from unittest.mock import MagicMock
from urllib.parse import parse_qs, urlparse

import httpx
import pytest
from fastapi.security import HTTPAuthorizationCredentials
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool
from starlette.requests import Request

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

import app.auth as auth_module  # noqa: E402
import app.db as app_db  # noqa: E402
import app.email_verification as email_verification  # noqa: E402
from app.api_deps import get_db  # noqa: E402
from app.auth import (  # noqa: E402
    create_access_token,
    decode_access_token,
    get_current_user_allow_preview,
    get_current_user_optional,
)
from app.config import settings  # noqa: E402
from app.core.time import utcnow  # noqa: E402
from app.db import Base, SecurityAttempt, User  # noqa: E402
from app.main import app  # noqa: E402
from app.routers.auth import oauth, password_reset, session  # noqa: E402
from app.routers.deps import rate_limiting_storage  # noqa: E402

SECRET = "test_secret_key_at_least_32_characters_long_for_signing_jwt"
ALICE_ID = 71
BOB_ID = 72
ALICE_EMAIL = "alice@example.com"
BOB_EMAIL = "bob@example.com"

engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


@pytest.fixture(name="env")
def fixture_env(monkeypatch):
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()
    try:
        now = utcnow()
        db.add_all(
            [
                User(
                    id=ALICE_ID,
                    email=ALICE_EMAIL,
                    password_hash="x",
                    role="student",
                    name="Alice",
                    is_active=True,
                    is_verified=True,
                    password_reset_token="123456-deadbeef",
                    password_reset_expires=now + dt.timedelta(minutes=10),
                ),
                User(
                    id=BOB_ID,
                    email=BOB_EMAIL,
                    password_hash="x",
                    role="student",
                    name="Bob",
                    is_active=True,
                    is_verified=True,
                ),
            ]
        )
        db.commit()

        monkeypatch.setattr(settings, "SECRET_KEY", SECRET)
        monkeypatch.setattr(settings, "GOOGLE_CLIENT_ID", "test-client-id")
        monkeypatch.setattr(settings, "GOOGLE_CLIENT_SECRET", "test-client-secret")
        monkeypatch.setattr(settings, "FRONTEND_URL", "http://frontend.test")
        monkeypatch.setattr(settings, "BACKEND_URL", "http://backend.test")
        # Keep mail offline, but let the real send_* helpers build their bodies
        # so the TTL text can be asserted; individual tests may override them.
        monkeypatch.setattr(email_verification, "_send", lambda *args, **kwargs: True)

        def override_db():
            yield db

        app.dependency_overrides[get_db] = override_db
        rate_limiting_storage.clear()
        oauth._OAUTH_EXCHANGE_CODES.clear()
        client = TestClient(app)
        try:
            yield {"db": db, "client": client}
        finally:
            client.close()
    finally:
        app.dependency_overrides.clear()
        rate_limiting_storage.clear()
        oauth._OAUTH_EXCHANGE_CODES.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)


def _client(env) -> TestClient:
    """A second browser (fresh cookie jar) sharing the app and request session."""
    return TestClient(app)


_OMIT = object()


def _mock_google(
    monkeypatch,
    *,
    email="oauth.user@example.com",
    name="OAuth User",
    sub="google-sub",
    email_verified=True,
    post_error=None,
):
    """Stub the Google token and userinfo calls; ``post_error`` forces a crash."""

    class FakeResponse:
        def __init__(self, payload):
            self.status_code = 200
            self._payload = payload

        def json(self):
            return self._payload

    class FakeClient:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def post(self, url, data=None, timeout=None):
            if post_error is not None:
                raise post_error
            return FakeResponse({"access_token": "google-access-token"})

        async def get(self, url, headers=None, timeout=None):
            payload = {"email": email, "name": name, "sub": sub}
            if email_verified is not _OMIT:
                payload["email_verified"] = email_verified
            return FakeResponse(payload)

    monkeypatch.setattr(httpx, "AsyncClient", FakeClient)


def _start_login(client: TestClient, role: str = "student") -> None:
    resp = client.get("/api/auth/google/login", params={"role": role}, follow_redirects=False)
    assert resp.status_code in (302, 303, 307)


def _exchange_code(client: TestClient) -> str:
    """Run a complete browser flow and return the code from the redirect URL."""
    resp = client.get(
        "/api/auth/google/callback",
        params={"code": "authcode123", "state": _signed_state(client)},
        follow_redirects=False,
    )
    assert resp.status_code in (302, 303, 307), resp.text
    return parse_qs(urlparse(resp.headers["location"]).query)["exchange"][0]


def _signed_state(client: TestClient) -> str:
    """The state nonce from the login redirect that set this client's cookies."""
    resp = client.get("/api/auth/google/login", params={"role": "student"}, follow_redirects=False)
    return parse_qs(urlparse(resp.headers["location"]).query)["state"][0]


# ---------------------------------------------------------------------------
# H1: the exchange code is only half a credential
# ---------------------------------------------------------------------------


def test_login_sets_an_httponly_exchange_cookie(env):
    resp = env["client"].get("/api/auth/google/login", follow_redirects=False)
    cookies = resp.headers.get_list("set-cookie")
    binding = [c for c in cookies if c.lower().startswith("careersync_oauth_exchange=")]
    assert len(binding) == 1, cookies
    line = binding[0].lower()
    assert "httponly" in line
    assert "samesite=lax" in line
    assert "path=/api/auth/google" in line
    assert env["client"].cookies.get(oauth.OAUTH_EXCHANGE_COOKIE)


def test_https_exchange_cookie_is_samenone_secure(env, monkeypatch):
    """Deployed cross-origin POST needs SameSite=None; Secure, not Lax."""
    monkeypatch.setattr(oauth.settings, "BACKEND_URL", "https://api.example.com")
    resp = env["client"].get("/api/auth/google/login", follow_redirects=False)
    binding = [
        c
        for c in resp.headers.get_list("set-cookie")
        if c.lower().startswith("careersync_oauth_exchange=")
    ]
    assert len(binding) == 1, resp.headers.get_list("set-cookie")
    line = binding[0].lower()
    assert "samesite=none" in line
    assert "secure" in line
    assert "httponly" in line


def test_exchange_code_without_browser_cookie_is_refused(env, monkeypatch):
    _mock_google(monkeypatch)
    browser = env["client"]
    code = _exchange_code(browser)

    # A third party who only saw the ?exchange= link has no binding cookie.
    thief = _client(env)
    refused = thief.post("/api/auth/google/exchange", json={"code": code})
    assert refused.status_code == 400
    assert refused.json()["code"] == "oauth_exchange_failed"
    assert "access_token" not in refused.json()

    # The refused request did not consume the real browser's code.
    ok = browser.post("/api/auth/google/exchange", json={"code": code})
    assert ok.status_code == 200, ok.text
    body = ok.json()
    assert decode_access_token(body["access_token"])["sub"] == str(body["user"]["id"])
    assert browser.cookies.get(oauth.OAUTH_EXCHANGE_COOKIE) is None


def test_exchange_code_with_mismatched_browser_cookie_is_refused(env, monkeypatch):
    _mock_google(monkeypatch)
    browser = env["client"]
    code = _exchange_code(browser)

    thief = _client(env)
    thief.cookies.set(
        oauth.OAUTH_EXCHANGE_COOKIE, "not-the-binding", path=oauth.OAUTH_STATE_COOKIE_PATH
    )
    refused = thief.post("/api/auth/google/exchange", json={"code": code})
    assert refused.status_code == 400
    assert refused.json()["code"] == "oauth_exchange_failed"
    assert browser.post("/api/auth/google/exchange", json={"code": code}).status_code == 200


def test_oauth_minted_token_authenticates_without_an_auth_override(env, monkeypatch):
    """The JWT from the exchange must work against the real Bearer dependency.

    Perimeter suites override ``get_current_user``; this one deliberately does
    not, so a token that decodes but resolves to no usable identity fails here.
    """
    _mock_google(monkeypatch)
    browser = env["client"]
    code = _exchange_code(browser)
    exchange = browser.post("/api/auth/google/exchange", json={"code": code})
    assert exchange.status_code == 200, exchange.text

    token = exchange.json()["access_token"]
    me = browser.get("/api/auth/me", headers={"Authorization": f"Bearer {token}"})
    assert me.status_code == 200, me.text
    assert me.json()["email"] == "oauth.user@example.com"


# ---------------------------------------------------------------------------
# H2: exception text never reaches auth logs
# ---------------------------------------------------------------------------


def test_forgot_password_exception_text_is_not_logged(env, monkeypatch, caplog):
    secret = "reset-code-123456-bcrypt__rounds=12"

    def boom(**_kwargs):
        raise RuntimeError(secret)

    monkeypatch.setattr(email_verification, "send_password_reset_code_email", boom)
    with caplog.at_level(logging.ERROR, logger="app.routers.auth.password_reset"):
        resp = env["client"].post("/api/auth/forgot-password", json={"email": ALICE_EMAIL})
    assert resp.status_code == 500
    assert secret not in caplog.text
    assert "123456" not in caplog.text
    assert "bcrypt__rounds" not in caplog.text
    assert "RuntimeError" in caplog.text


def test_reset_password_exception_text_is_not_logged(env, monkeypatch, caplog):
    secret = "hash-params-bcrypt__rounds=12"

    def boom(_password):
        raise RuntimeError(secret)

    monkeypatch.setattr(password_reset, "get_password_hash", boom)
    with caplog.at_level(logging.ERROR, logger="app.routers.auth.password_reset"):
        resp = env["client"].post(
            "/api/auth/reset-password",
            json={"email": ALICE_EMAIL, "code": "123456", "new_password": "newpassword1"},
        )
    assert resp.status_code == 500
    assert secret not in caplog.text
    assert "bcrypt__rounds" not in caplog.text
    assert "RuntimeError" in caplog.text


def test_registration_exception_text_is_not_logged(env, monkeypatch, caplog):
    secret = "bcrypt__rounds=12-password-secret"

    def boom(_password):
        raise RuntimeError(secret)

    monkeypatch.setattr(session, "get_password_hash", boom)
    with caplog.at_level(logging.ERROR, logger="app.routers.auth.session"):
        resp = env["client"].post(
            "/api/auth/register",
            json={
                "email": "new@example.com",
                "password": "password123",
                "name": "New",
                "role": "student",
            },
        )
    assert resp.status_code == 500
    assert secret not in caplog.text
    assert "bcrypt__rounds" not in caplog.text
    assert "RuntimeError" in caplog.text


# ---------------------------------------------------------------------------
# H3: preview tokens are not session credentials
# ---------------------------------------------------------------------------


def _request() -> Request:
    return Request(
        {
            "type": "http",
            "method": "GET",
            "path": "/api/auth/me",
            "headers": [],
            "client": ("testclient", 1),
            "scheme": "http",
            "server": ("testserver", 80),
            "query_string": b"",
            "root_path": "",
        }
    )


def _creds(token: str) -> HTTPAuthorizationCredentials:
    return HTTPAuthorizationCredentials(scheme="Bearer", credentials=token)


def test_preview_token_cannot_call_a_bearer_route(env):
    preview = create_access_token({"sub": str(ALICE_ID), "purpose": "resume_preview"})
    resp = env["client"].get("/api/auth/me", headers={"Authorization": f"Bearer {preview}"})
    assert resp.status_code == 401

    # The generic optional-user dependency rejects it too.
    import asyncio

    assert asyncio.run(get_current_user_optional(_request(), _creds(preview), env["db"])) is None


def test_expired_token_cannot_call_a_bearer_route(env):
    """An expired JWT is unauthenticated, not merely stale metadata."""
    expired = create_access_token({"sub": str(ALICE_ID)}, expires_delta=dt.timedelta(seconds=-1))
    resp = env["client"].get("/api/auth/me", headers={"Authorization": f"Bearer {expired}"})
    assert resp.status_code == 401, resp.text


def test_expired_preview_url_token_is_401(env):
    """The short-lived URL grant expires too — neither dependency revives it."""
    expired = create_access_token(
        {"sub": str(ALICE_ID), "purpose": "resume_preview"},
        expires_delta=dt.timedelta(seconds=-1),
    )
    resp = env["client"].get("/api/student/resume/preview", params={"token": expired})
    assert resp.status_code == 401, resp.text


def test_preview_dependency_accepts_only_the_preview_purpose(env):
    import asyncio

    preview = create_access_token({"sub": str(ALICE_ID), "purpose": "resume_preview"})
    user = asyncio.run(get_current_user_allow_preview(_request(), _creds(preview), env["db"]))
    assert user is not None and user.id == ALICE_ID

    # A purpose-bearing token for a different feature is still refused.
    other = create_access_token({"sub": str(ALICE_ID), "purpose": "something_else"})
    assert asyncio.run(get_current_user_allow_preview(_request(), _creds(other), env["db"])) is None

    # A normal session token remains valid on the preview dependency.
    session_token = create_access_token({"sub": str(ALICE_ID)})
    assert (
        asyncio.run(get_current_user_allow_preview(_request(), _creds(session_token), env["db"]))
        is not None
    )


def test_optional_user_never_exposes_allow_purpose_to_query_params():
    import inspect

    names = list(inspect.signature(get_current_user_optional).parameters)
    assert "allow_purpose" not in names, "a client could opt into preview tokens"
    assert "allow_purpose" in inspect.signature(auth_module._resolve_optional_user).parameters


def test_optional_user_logs_and_reraises_database_failures(env, monkeypatch, caplog):
    import asyncio

    token = create_access_token({"sub": str(ALICE_ID)})
    broken = MagicMock()
    broken.scalars.side_effect = RuntimeError("database is down")
    with caplog.at_level(logging.ERROR, logger="app.auth"):
        with pytest.raises(RuntimeError, match="database is down"):
            asyncio.run(get_current_user_optional(_request(), _creds(token), broken))
    assert "RuntimeError" in caplog.text


def test_optional_user_does_not_open_a_second_session(env, monkeypatch):
    import asyncio

    def forbidden(*_args, **_kwargs):
        raise AssertionError("get_current_user_optional must use Depends(get_db)")

    monkeypatch.setattr(app_db, "SessionLocal", forbidden)
    token = create_access_token({"sub": str(ALICE_ID)})
    assert (
        asyncio.run(get_current_user_optional(_request(), _creds(token), env["db"])).id == ALICE_ID
    )


# ---------------------------------------------------------------------------
# M4: reset codes must not collide on the UNIQUE column
# ---------------------------------------------------------------------------


def test_two_accounts_can_draw_the_same_reset_code(env, monkeypatch):
    monkeypatch.setattr(email_verification, "generate_verification_code", lambda **_: "123456")
    client = env["client"]
    assert client.post("/api/auth/forgot-password", json={"email": ALICE_EMAIL}).status_code == 200
    assert client.post("/api/auth/forgot-password", json={"email": BOB_EMAIL}).status_code == 200

    db = env["db"]
    alice = db.scalars(select(User).where(User.id == ALICE_ID)).one()
    bob = db.scalars(select(User).where(User.id == BOB_ID)).one()
    assert alice.password_reset_token.startswith("123456-")
    assert bob.password_reset_token.startswith("123456-")
    assert alice.password_reset_token != bob.password_reset_token

    # Both users can redeem their own mailed 6-digit prefix.
    for email in (ALICE_EMAIL, BOB_EMAIL):
        resp = client.post(
            "/api/auth/reset-password",
            json={"email": email, "code": "123456", "new_password": "newpassword1"},
        )
        assert resp.status_code == 200, resp.text


# ---------------------------------------------------------------------------
# #7 #8 #9 #10: remaining follow-ups
# ---------------------------------------------------------------------------


def test_reset_email_states_the_actual_reset_ttl(env, monkeypatch):
    captured = {}

    def capture(subject, html, *, to_email, text, what):
        captured["text"] = text
        captured["html"] = html
        return True

    monkeypatch.setattr(email_verification, "_send", capture)
    assert email_verification.send_password_reset_code_email(
        "alice@example.com", "123456", "Alice", ttl_minutes=10
    )
    assert "expires in 10 minutes" in captured["text"]
    assert "expires in 10 minutes" in captured["html"]
    assert "30 minutes" not in captured["text"]

    # The forgot-password handler passes the configured TTL in explicitly.
    seen = {}

    def record(**kwargs):
        seen.update(kwargs)
        return True

    monkeypatch.setattr(email_verification, "send_password_reset_code_email", record)
    env["client"].post("/api/auth/forgot-password", json={"email": ALICE_EMAIL})
    assert seen["ttl_minutes"] == settings.PASSWORD_RESET_CODE_TTL_MINUTES == 10


def test_oauth_callback_failure_does_not_echo_exception_text(env, monkeypatch, caplog):
    secret = "provider-access-token-was-here"
    _mock_google(monkeypatch, post_error=RuntimeError(secret))
    _start_login(env["client"])
    with caplog.at_level(logging.ERROR, logger="app.routers.auth.oauth"):
        resp = env["client"].get(
            "/api/auth/google/callback",
            params={"code": "authcode123", "state": _signed_state(env["client"])},
            follow_redirects=False,
        )
    assert resp.status_code in (302, 303, 307)
    query = parse_qs(urlparse(resp.headers["location"]).query)
    assert query["code"] == ["oauth_callback_failed"]
    assert secret not in resp.headers["location"]
    assert secret not in caplog.text


def test_no_email_refusal_is_a_redirect_not_a_crash(env, monkeypatch):
    _mock_google(monkeypatch, email=None, name=None)
    _start_login(env["client"])
    resp = env["client"].get(
        "/api/auth/google/callback",
        params={"code": "authcode123", "state": _signed_state(env["client"])},
        follow_redirects=False,
    )
    assert resp.status_code in (302, 303, 307)
    query = parse_qs(urlparse(resp.headers["location"]).query)
    assert query["code"] == ["oauth_no_email"]
    assert "exchange=" not in resp.headers["location"]


@pytest.mark.parametrize("email_verified", [False, "true", _OMIT])
def test_unverified_google_email_is_rejected_without_creating_user(
    env, monkeypatch, caplog, email_verified
):
    _mock_google(
        monkeypatch,
        email="unverified@example.test",
        name="Unverified User",
        sub="inert-sub-unverified-001",
        email_verified=email_verified,
    )
    users_before = env["db"].scalar(select(func.count()).select_from(User))
    with caplog.at_level(logging.WARNING, logger="app.routers.auth.oauth"):
        resp = env["client"].get(
            "/api/auth/google/callback",
            params={"code": "inert-auth-code", "state": _signed_state(env["client"])},
            follow_redirects=False,
        )
    assert resp.status_code in (302, 303, 307)
    query = parse_qs(urlparse(resp.headers["location"]).query)
    assert query["code"] == ["oauth_email_unverified"]
    assert "exchange=" not in resp.headers["location"]
    assert env["db"].scalar(select(func.count()).select_from(User)) == users_before
    assert (
        env["db"].scalars(select(User).where(User.email == "unverified@example.test")).first()
        is None
    )
    assert "google-access-token" not in caplog.text


def test_unverified_google_email_cannot_claim_legacy_oauth_user(env, monkeypatch):
    from app.auth import OAUTH_PASSWORD_SENTINEL

    legacy_user = User(
        email="legacy.oauth@example.test",
        password_hash=OAUTH_PASSWORD_SENTINEL,
        name="Legacy OAuth",
        role="student",
        is_active=True,
        is_verified=False,
        login_method="google",
        login_subject=None,
    )
    env["db"].add(legacy_user)
    env["db"].commit()
    env["db"].refresh(legacy_user)

    _mock_google(
        monkeypatch,
        email="legacy.oauth@example.test",
        name="Attacker",
        sub="attacker-sub-001",
        email_verified=False,
    )
    resp = env["client"].get(
        "/api/auth/google/callback",
        params={"code": "inert-auth-code", "state": _signed_state(env["client"])},
        follow_redirects=False,
    )
    assert resp.status_code in (302, 303, 307)
    query = parse_qs(urlparse(resp.headers["location"]).query)
    assert query["code"] == ["oauth_email_unverified"]
    assert "exchange=" not in resp.headers["location"]

    env["db"].expire_all()
    refreshed = env["db"].scalars(select(User).where(User.id == legacy_user.id)).one()
    assert refreshed.login_subject is None
    assert refreshed.is_verified is False


def test_verified_and_unknown_addresses_do_not_burn_the_mail_cap(env):
    client = env["client"]
    # No verification code can go out for a verified or unknown address; those
    # attempts must not spend its hourly resend budget.
    for address in (ALICE_EMAIL, "ghost@example.com"):
        for _ in range(2):
            assert (
                client.post("/api/auth/resend-verification", json={"email": address}).status_code
                == 200
            )
    # An unknown address cannot receive a reset code either.
    for _ in range(2):
        assert (
            client.post(
                "/api/auth/forgot-password", json={"email": "ghost@example.com"}
            ).status_code
            == 200
        )
    assert env["db"].scalar(select(func.count()).select_from(SecurityAttempt)) == 0

    # Alice is verified: make her unverified and confirm a real first resend
    # is still allowed, not throttled by the attacker's attempts.
    alice = env["db"].scalars(select(User).where(User.id == ALICE_ID)).one()
    alice.is_verified = False
    env["db"].commit()
    resp = client.post("/api/auth/resend-verification", json={"email": ALICE_EMAIL})
    assert resp.status_code == 200
    assert env["db"].scalars(select(User).where(User.id == ALICE_ID)).one().verification_token

    # Likewise, unknown-address forgot attempts cannot block a real reset.
    assert client.post("/api/auth/forgot-password", json={"email": ALICE_EMAIL}).status_code == 200


def test_registration_is_throttled_per_ip(env):
    client = env["client"]
    for index in range(5):
        resp = client.post(
            "/api/auth/register",
            json={
                "email": f"new{index}@example.com",
                "password": "password123",
                "name": "New",
                "role": "student",
            },
        )
        assert resp.status_code == 200, resp.text
    throttled = client.post(
        "/api/auth/register",
        json={
            "email": "last@example.com",
            "password": "password123",
            "name": "New",
            "role": "student",
        },
    )
    assert throttled.status_code == 429
