"""Sync HTTP client for the private cadence-runner service.

This is the Phase 2 seam: the wire contract (``POST /internal/run``) is the
only thing that changes when the local Docker runner is replaced by the
Cloud Run ``--sandbox-launcher`` executor — routes never learn the runner's
address, transport, or auth beyond this module. With ``RUNNER_URL`` unset
the routes answer 503 before ever calling here.
"""

import logging
import threading
from typing import Any

import httpx

from ..config import settings

logger = logging.getLogger(__name__)

_RUNNER_LIMITS = httpx.Limits(
    max_connections=20,
    max_keepalive_connections=10,
    keepalive_expiry=30.0,
)

_client: httpx.Client | None = None
_client_lock = threading.Lock()


class RunnerError(RuntimeError):
    pass


def _get_client() -> httpx.Client:
    """Return the shared pooled httpx.Client, initializing it lazily on first use."""
    global _client
    if _client is None or _client.is_closed:
        with _client_lock:
            if _client is None or _client.is_closed:
                _client = httpx.Client(
                    limits=_RUNNER_LIMITS,
                    timeout=httpx.Timeout(settings.RUNNER_TIMEOUT_SECONDS, connect=5.0),
                )
    return _client


def close_runner_client() -> None:
    """Close and reset the shared runner HTTP client (called on app shutdown)."""
    global _client
    with _client_lock:
        client = _client
        _client = None
    if client is not None:
        client.close()


def run_code(
    language: str,
    code: str,
    test_harness: str,
    timeout_ms: int | None = None,
    expected_case_ids: list[str] | None = None,
) -> dict[str, Any]:
    """Run candidate code + harness on the runner; never trusts its totals
    beyond the per-case booleans the runner itself validated."""
    headers = {"X-Runner-Token": settings.RUNNER_TOKEN} if settings.RUNNER_TOKEN else {}
    payload = {
        "language": language,
        "code": code,
        "test_harness": test_harness,
        "timeout_ms": timeout_ms,
        "expected_case_ids": expected_case_ids or [],
    }
    try:
        client = _get_client()
        resp = client.post(
            f"{settings.RUNNER_URL.rstrip('/')}/internal/run",
            json=payload,
            headers=headers,
        )
    except httpx.HTTPError as exc:
        logger.warning("cadence-runner unreachable at %s: %s", settings.RUNNER_URL, exc)
        raise RunnerError("cadence-runner unreachable") from exc
    if resp.status_code != 200:
        logger.warning("cadence-runner HTTP %s: %s", resp.status_code, resp.text[:200])
        raise RunnerError(f"cadence-runner returned HTTP {resp.status_code}")
    return resp.json()
