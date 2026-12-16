"""Client-IP extraction behind Cloud Run/nginx.

The leftmost X-Forwarded-For entry is client-controlled. Only the rightmost
entries, added by our trusted hops, may be stripped; a spoofed prefix must not
choose the rate-limit bucket.
"""

from __future__ import annotations

import time

import pytest
from starlette.requests import Request

from app.config import settings
from app.routers.deps import _client_ip, rate_limit, rate_limiting_storage


def _request(headers=None, client=("10.0.0.1", 1234), path="/api/jobs") -> Request:
    raw_headers = [
        (name.lower().encode("latin-1"), value.encode("latin-1"))
        for name, value in (headers or {}).items()
    ]
    return Request(
        {
            "type": "http",
            "method": "GET",
            "path": path,
            "headers": raw_headers,
            "client": client,
            "scheme": "http",
            "server": ("testserver", 80),
            "query_string": b"",
            "root_path": "",
        }
    )


def test_without_forwarding_the_socket_peer_is_used():
    assert _client_ip(_request()) == "10.0.0.1"


def test_direct_peer_ignores_x_forwarded_for_by_default(monkeypatch):
    monkeypatch.delenv("K_SERVICE", raising=False)
    monkeypatch.setattr(settings, "TRUSTED_PROXY_CIDRS", "")
    assert _client_ip(_request({"x-forwarded-for": "203.0.113.9"})) == "10.0.0.1"


def test_untrusted_peer_outside_trusted_cidrs_ignores_x_forwarded_for(monkeypatch):
    monkeypatch.delenv("K_SERVICE", raising=False)
    monkeypatch.setattr(settings, "TRUSTED_PROXY_CIDRS", "192.168.0.0/16")
    assert _client_ip(_request({"x-forwarded-for": "203.0.113.9"})) == "10.0.0.1"


def test_k_service_enables_cloud_run_proxy_trust(monkeypatch):
    monkeypatch.setenv("K_SERVICE", "careersync-api")
    monkeypatch.setattr(settings, "TRUSTED_PROXY_CIDRS", "")
    monkeypatch.setattr(settings, "TRUSTED_PROXY_HOPS", 0)
    request = _request({"x-forwarded-for": "1.2.3.4, 203.0.113.9"})
    assert _client_ip(request) == "203.0.113.9"


def test_single_forwarded_entry_is_the_client(monkeypatch):
    monkeypatch.delenv("K_SERVICE", raising=False)
    monkeypatch.setattr(settings, "TRUSTED_PROXY_CIDRS", "10.0.0.0/8")
    assert _client_ip(_request({"x-forwarded-for": "203.0.113.9"})) == "203.0.113.9"


def test_zero_hops_cloud_run_ingress_uses_rightmost_entry(monkeypatch):
    """Cloud Run profile (default hops=0): GFE appends the real client IP as
    the rightmost entry, so a client-supplied spoofed prefix must never win."""
    monkeypatch.setenv("K_SERVICE", "careersync-api")
    monkeypatch.setattr(settings, "TRUSTED_PROXY_HOPS", 0)
    request = _request({"x-forwarded-for": "1.2.3.4, 203.0.113.9"})
    assert _client_ip(request) == "203.0.113.9"


def test_rightmost_untrusted_hop_wins(monkeypatch):
    monkeypatch.delenv("K_SERVICE", raising=False)
    monkeypatch.setattr(settings, "TRUSTED_PROXY_CIDRS", "10.0.0.1/32")
    monkeypatch.setattr(settings, "TRUSTED_PROXY_HOPS", 1)
    request = _request({"x-forwarded-for": "203.0.113.9, 198.51.100.4"})
    assert _client_ip(request) == "203.0.113.9"


def test_a_spoofed_leftmost_entry_is_not_used(monkeypatch):
    monkeypatch.delenv("K_SERVICE", raising=False)
    monkeypatch.setattr(settings, "TRUSTED_PROXY_CIDRS", "10.0.0.0/8")
    monkeypatch.setattr(settings, "TRUSTED_PROXY_HOPS", 1)
    request = _request(
        {
            "x-forwarded-for": "1.2.3.4, 203.0.113.9, 198.51.100.4",
        }
    )
    assert _client_ip(request) == "203.0.113.9"


def test_more_trusted_hops_strip_more_of_the_right(monkeypatch):
    monkeypatch.delenv("K_SERVICE", raising=False)
    monkeypatch.setattr(settings, "TRUSTED_PROXY_CIDRS", "10.0.0.0/8")
    monkeypatch.setattr(settings, "TRUSTED_PROXY_HOPS", 2)
    request = _request(
        {
            "x-forwarded-for": "1.2.3.4, 203.0.113.9, 198.51.100.4",
        }
    )
    assert _client_ip(request) == "1.2.3.4"


def test_a_chain_shorter_than_the_configured_hops_falls_back_to_the_first(monkeypatch):
    monkeypatch.delenv("K_SERVICE", raising=False)
    monkeypatch.setattr(settings, "TRUSTED_PROXY_CIDRS", "10.0.0.0/8")
    monkeypatch.setattr(settings, "TRUSTED_PROXY_HOPS", 5)
    assert _client_ip(_request({"x-forwarded-for": "203.0.113.9"})) == "203.0.113.9"


def test_ipv6_trusted_proxy_and_normalized_client_address(monkeypatch):
    monkeypatch.delenv("K_SERVICE", raising=False)
    monkeypatch.setattr(settings, "TRUSTED_PROXY_CIDRS", "fd00::/8")
    monkeypatch.setattr(settings, "TRUSTED_PROXY_HOPS", 0)
    request = _request({"x-forwarded-for": "2001:0db8:0000::1"}, client=("fd00::1", 1234))
    assert _client_ip(request) == "2001:db8::1"


@pytest.mark.parametrize(
    "bad_xff",
    [
        "not-an-ip",
        "203.0.113.9:8080",
        "203.0.113.999",
        "1.2.3.4, bogus-value",
        "a" * 100,
        ", ".join(["203.0.113.1"] * 400),
    ],
)
def test_malformed_or_oversized_xff_falls_back_to_socket_peer(monkeypatch, bad_xff):
    monkeypatch.delenv("K_SERVICE", raising=False)
    monkeypatch.setattr(settings, "TRUSTED_PROXY_CIDRS", "10.0.0.0/8")
    monkeypatch.setattr(settings, "TRUSTED_PROXY_HOPS", 0)
    assert _client_ip(_request({"x-forwarded-for": bad_xff})) == "10.0.0.1"


def test_invalid_trusted_proxy_cidr_entries_are_ignored(monkeypatch):
    monkeypatch.delenv("K_SERVICE", raising=False)
    monkeypatch.setattr(settings, "TRUSTED_PROXY_CIDRS", "not-a-cidr, 10.0.0.0/8")
    monkeypatch.setattr(settings, "TRUSTED_PROXY_HOPS", 0)
    assert _client_ip(_request({"x-forwarded-for": "203.0.113.9"})) == "203.0.113.9"


def test_reset_password_lockout_isolates_visitors_behind_proxy(monkeypatch):
    """Five failed reset attempts from one X-Forwarded-For visitor lock out
    that visitor without blocking another visitor sharing the same proxy peer."""
    from fastapi.testclient import TestClient
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    from sqlalchemy.pool import StaticPool

    from app.db import Base
    from app.main import app, get_db

    monkeypatch.setenv("K_SERVICE", "careersync-api")
    monkeypatch.setattr(settings, "TRUSTED_PROXY_HOPS", 0)

    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()

    def override_get_db():
        yield db

    rate_limiting_storage.clear()
    app.dependency_overrides[get_db] = override_get_db
    try:
        client = TestClient(app)

        # Five failed attempts from visitor A (distinct emails so only the
        # per-IP counter is exercised).
        for i in range(5):
            resp = client.post(
                "/api/auth/reset-password",
                headers={"X-Forwarded-For": "203.0.113.10"},
                json={
                    "code": "000000",
                    "new_password": "newpassword1",
                    "email": f"visitor-a-{i}@example.com",
                },
            )
            assert resp.status_code == 400

        # Visitor B behind the same proxy peer must not be locked out.
        other_resp = client.post(
            "/api/auth/reset-password",
            headers={"X-Forwarded-For": "198.51.100.20"},
            json={
                "code": "000000",
                "new_password": "newpassword1",
                "email": "visitor-b@example.com",
            },
        )
        assert other_resp.status_code == 400

        # Visitor A's sixth attempt is still locked out with HTTP 429.
        locked_resp = client.post(
            "/api/auth/reset-password",
            headers={"X-Forwarded-For": "203.0.113.10"},
            json={
                "code": "000000",
                "new_password": "newpassword1",
                "email": "visitor-a-6@example.com",
            },
        )
        assert locked_resp.status_code == 429

        # A spoofed leftmost X-Forwarded-For prefix cannot bypass Visitor A's lockout.
        spoofed_resp = client.post(
            "/api/auth/reset-password",
            headers={"X-Forwarded-For": "1.2.3.4, 203.0.113.10"},
            json={
                "code": "000000",
                "new_password": "newpassword1",
                "email": "visitor-a-7@example.com",
            },
        )
        assert spoofed_resp.status_code == 429
    finally:
        app.dependency_overrides.clear()
        rate_limiting_storage.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)


def test_login_rate_limit_blocks_direct_peer_rotating_xff(monkeypatch):
    """Direct peers cannot bypass /api/auth/login rate limits by rotating X-Forwarded-For."""
    from fastapi.testclient import TestClient
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    from sqlalchemy.pool import StaticPool

    from app.db import Base
    from app.main import app, get_db

    monkeypatch.delenv("K_SERVICE", raising=False)
    monkeypatch.setattr(settings, "TRUSTED_PROXY_CIDRS", "")

    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()

    def override_get_db():
        yield db

    rate_limiting_storage.clear()
    app.dependency_overrides[get_db] = override_get_db
    try:
        client = TestClient(app)

        def post_login(email: str, xff: str | None = None) -> int:
            headers = {"X-Forwarded-For": xff} if xff else {}
            resp = client.post(
                "/api/auth/login",
                headers=headers,
                data={"username": email, "password": "wrong-password"},
            )
            return resp.status_code

        # 1. Baseline 11th request without X-Forwarded-For returns 429
        baseline = [post_login(f"base-{i}@example.invalid") for i in range(1, 12)]
        assert baseline[-1] == 429

        # 2. Direct-peer requests with rotating RFC 5737 X-Forwarded-For must also return 429
        header_codes = [
            post_login(f"hdr-{i}@example.invalid", xff=f"198.51.100.{i}") for i in range(1, 16)
        ]
        assert all(code == 429 for code in header_codes)
    finally:
        app.dependency_overrides.clear()
        rate_limiting_storage.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)


def test_rate_limiting_storage_evicts_expired_keys():
    """Expired keys are evicted once their window elapses and a new request arrives."""
    rate_limiting_storage.clear()
    try:
        for i in range(40):
            rate_limit(
                _request(path="/api/auth/login"),
                max_requests=5,
                window=0.05,
                key=f"198.51.100.{i}",
            )
        assert len(rate_limiting_storage) == 40

        time.sleep(0.07)
        rate_limit(
            _request(path="/api/auth/login"),
            max_requests=5,
            window=0.05,
            key="203.0.113.1",
        )
        assert len(rate_limiting_storage) < 25
        assert len(rate_limiting_storage) == 1
    finally:
        rate_limiting_storage.clear()


def test_rate_limiting_storage_enforces_max_keys_cap(monkeypatch):
    """High key churn never grows rate_limiting_storage past RATE_LIMIT_MAX_KEYS."""
    monkeypatch.setattr(settings, "RATE_LIMIT_MAX_KEYS", 50)
    rate_limiting_storage.clear()
    try:
        for i in range(120):
            rate_limit(
                _request(path="/api/auth/login"),
                max_requests=5,
                window=60,
                key=f"key-{i}",
            )
        assert len(rate_limiting_storage) == 50
        assert "key-0:/api/auth/login" not in rate_limiting_storage
        assert "key-119:/api/auth/login" in rate_limiting_storage
    finally:
        rate_limiting_storage.clear()
