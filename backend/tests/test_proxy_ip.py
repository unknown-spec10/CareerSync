"""Client-IP extraction behind Cloud Run/nginx.

The leftmost X-Forwarded-For entry is client-controlled. Only the rightmost
entries, added by our trusted hops, may be stripped; a spoofed prefix must not
choose the rate-limit bucket.
"""

from __future__ import annotations

from starlette.requests import Request

from app.config import settings
from app.routers.deps import _client_ip


def _request(headers=None, client=("10.0.0.1", 1234)) -> Request:
    raw_headers = [
        (name.lower().encode("latin-1"), value.encode("latin-1"))
        for name, value in (headers or {}).items()
    ]
    return Request(
        {
            "type": "http",
            "method": "GET",
            "path": "/api/jobs",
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


def test_single_forwarded_entry_is_the_client():
    assert _client_ip(_request({"x-forwarded-for": "203.0.113.9"})) == "203.0.113.9"


def test_zero_hops_cloud_run_ingress_uses_rightmost_entry(monkeypatch):
    """Cloud Run profile (default hops=0): GFE appends the real client IP as
    the rightmost entry, so a client-supplied spoofed prefix must never win."""
    monkeypatch.setattr(settings, "TRUSTED_PROXY_HOPS", 0)
    request = _request({"x-forwarded-for": "1.2.3.4, 203.0.113.9"})
    assert _client_ip(request) == "203.0.113.9"


def test_rightmost_untrusted_hop_wins(monkeypatch):
    monkeypatch.setattr(settings, "TRUSTED_PROXY_HOPS", 1)
    request = _request({"x-forwarded-for": "203.0.113.9, 198.51.100.4"})
    assert _client_ip(request) == "203.0.113.9"


def test_a_spoofed_leftmost_entry_is_not_used(monkeypatch):
    monkeypatch.setattr(settings, "TRUSTED_PROXY_HOPS", 1)
    request = _request(
        {
            "x-forwarded-for": "1.2.3.4, 203.0.113.9, 198.51.100.4",
        }
    )
    assert _client_ip(request) == "203.0.113.9"


def test_more_trusted_hops_strip_more_of_the_right(monkeypatch):
    monkeypatch.setattr(settings, "TRUSTED_PROXY_HOPS", 2)
    request = _request(
        {
            "x-forwarded-for": "1.2.3.4, 203.0.113.9, 198.51.100.4",
        }
    )
    assert _client_ip(request) == "1.2.3.4"


def test_a_chain_shorter_than_the_configured_hops_falls_back_to_the_first(monkeypatch):
    monkeypatch.setattr(settings, "TRUSTED_PROXY_HOPS", 5)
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
    from app.routers.deps import rate_limiting_storage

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
