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
