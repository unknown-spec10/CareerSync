"""Sync HTTP client for the private cadence-runner service.

This is the Phase 2 seam: the wire contract (``POST /internal/run``) is the
only thing that changes when the local Docker runner is replaced by the
Cloud Run ``--sandbox-launcher`` executor — routes never learn the runner's
address, transport, or auth beyond this module. With ``RUNNER_URL`` unset
the routes answer 503 before ever calling here.
"""
from typing import Any, Dict, List, Optional

import httpx

from ..config import settings


class RunnerError(RuntimeError):
    pass


def run_code(
    language: str,
    code: str,
    test_harness: str,
    timeout_ms: Optional[int] = None,
    expected_case_ids: Optional[List[str]] = None,
) -> Dict[str, Any]:
    """Run candidate code + harness on the runner; never trusts its totals
    beyond the per-case booleans the runner itself validated."""
    headers = (
        {"X-Runner-Token": settings.RUNNER_TOKEN} if settings.RUNNER_TOKEN else {}
    )
    payload = {
        "language": language,
        "code": code,
        "test_harness": test_harness,
        "timeout_ms": timeout_ms,
        "expected_case_ids": expected_case_ids or [],
    }
    try:
        with httpx.Client(
            timeout=httpx.Timeout(settings.RUNNER_TIMEOUT_SECONDS, connect=5.0)
        ) as client:
            resp = client.post(
                f"{settings.RUNNER_URL.rstrip('/')}/internal/run",
                json=payload,
                headers=headers,
            )
    except httpx.HTTPError as exc:
        raise RunnerError(
            f"cadence-runner unreachable at {settings.RUNNER_URL}: {exc}"
        ) from exc
    if resp.status_code != 200:
        raise RunnerError(f"cadence-runner HTTP {resp.status_code}: {resp.text[:200]}")
    return resp.json()
