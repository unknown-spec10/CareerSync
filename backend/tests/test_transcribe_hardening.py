"""Regression tests for POST /api/interview/transcribe hardening.

Covers:
  - Upload size cap (HTTP 413) enforced before buffering audio or invoking STT.
  - Per-user rate limiting (HTTP 429) on rapid bursts without affecting other users.
  - Safe HTTP 500 error responses that log raw provider errors server-side without
    leaking exception details to clients.
  - Preservation of HTTPException status codes (400, 413, 429, 503) and normal 200
    transcription responses.
"""

from __future__ import annotations

import logging
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.auth import get_current_user  # noqa: E402
from app.config import settings  # noqa: E402
from app.core.llm_router import llm_router  # noqa: E402
from app.main import app  # noqa: E402
from app.routers.deps import rate_limiting_storage  # noqa: E402

pytestmark = pytest.mark.filterwarnings("ignore:'HTTP_413_REQUEST_ENTITY_TOO_LARGE' is deprecated")

STUDENT_ONE = SimpleNamespace(id=101, role="student", is_active=True, is_verified=True)
STUDENT_TWO = SimpleNamespace(id=102, role="student", is_active=True, is_verified=True)


@pytest.fixture()
def env(monkeypatch):
    holder = {"user": STUDENT_ONE}
    previous_overrides = dict(app.dependency_overrides)

    def override_user():
        return holder["user"]

    app.dependency_overrides[get_current_user] = override_user
    monkeypatch.setattr(settings, "GROQ_API_KEY", "test-groq-key")
    rate_limiting_storage.clear()

    client = TestClient(app)
    try:
        yield {"client": client, "holder": holder}
    finally:
        app.dependency_overrides.clear()
        app.dependency_overrides.update(previous_overrides)
        rate_limiting_storage.clear()


def test_normal_audio_chunk_returns_transcript(env, monkeypatch):
    captured = {}

    def fake_transcribe(audio_bytes: bytes, filename: str) -> str:
        captured["size"] = len(audio_bytes)
        captured["filename"] = filename
        return "Hello from voice interview"

    monkeypatch.setattr(llm_router, "transcribe_audio", fake_transcribe)

    response = env["client"].post(
        "/api/interview/transcribe",
        files={"audio": ("answer.webm", b"\x00" * 1024, "audio/webm")},
    )

    assert response.status_code == 200, response.text
    assert response.json() == {"transcript": "Hello from voice interview", "mock": False}
    assert captured == {"size": 1024, "filename": "audio.webm"}


def test_empty_audio_returns_400(env):
    response = env["client"].post(
        "/api/interview/transcribe",
        files={"audio": ("empty.webm", b"", "audio/webm")},
    )

    assert response.status_code == 400, response.text
    assert response.json()["detail"] == "Empty audio file uploaded."


def test_missing_groq_key_returns_503(env, monkeypatch, caplog):
    monkeypatch.setattr(settings, "GROQ_API_KEY", "")

    with caplog.at_level(logging.WARNING, logger="app.live_interview.transcribe"):
        response = env["client"].post(
            "/api/interview/transcribe",
            files={"audio": ("answer.webm", b"\x00" * 1024, "audio/webm")},
        )

    assert response.status_code == 503, response.text
    detail = response.json()["detail"]
    assert "not configured" in detail.lower()
    assert (
        detail
        == "Voice transcription is not configured right now. Please type your response instead."
    )
    assert "GROQ_API_KEY" not in detail
    assert any("GROQ_API_KEY" in record.getMessage() for record in caplog.records)


def test_oversized_audio_returns_413_without_calling_provider(env, monkeypatch):
    called = False

    def fail_if_called(audio_bytes: bytes, filename: str) -> str:
        nonlocal called
        called = True
        return "should not run"

    monkeypatch.setattr(llm_router, "transcribe_audio", fail_if_called)

    oversized_bytes = b"\x00" * (12 * 1024 * 1024)
    response = env["client"].post(
        "/api/interview/transcribe",
        files={"audio": ("oversized.webm", oversized_bytes, "audio/webm")},
    )

    assert response.status_code == 413, response.text
    assert "exceeds maximum" in response.json()["detail"]
    assert not called


def test_rapid_burst_from_same_student_returns_429_and_is_per_user(env, monkeypatch):
    monkeypatch.setattr(llm_router, "transcribe_audio", lambda audio_bytes, filename: "ok")

    burst_statuses = [
        env["client"]
        .post(
            "/api/interview/transcribe",
            files={"audio": (f"chunk_{i}.webm", b"\x00" * 1024, "audio/webm")},
        )
        .status_code
        for i in range(10)
    ]

    assert 200 in burst_statuses
    assert 429 in burst_statuses

    # Another student must have an independent rate-limit bucket.
    env["holder"]["user"] = STUDENT_TWO
    other_response = env["client"].post(
        "/api/interview/transcribe",
        files={"audio": ("other.webm", b"\x00" * 1024, "audio/webm")},
    )
    assert other_response.status_code == 200, other_response.text


def test_provider_exception_returns_safe_500_and_logs_details(env, monkeypatch, caplog):
    secret_error = "Groq upstream error: api_key=gsk_secret_token_12345 internal stack"

    def raise_provider_error(audio_bytes: bytes, filename: str) -> str:
        raise RuntimeError(secret_error)

    monkeypatch.setattr(llm_router, "transcribe_audio", raise_provider_error)

    with caplog.at_level(logging.ERROR, logger="app.live_interview.transcribe"):
        response = env["client"].post(
            "/api/interview/transcribe",
            files={"audio": ("answer.webm", b"\x00" * 1024, "audio/webm")},
        )

    assert response.status_code == 500, response.text
    detail = response.json()["detail"]
    assert detail == "Transcription failed. Please try again."
    assert "gsk_secret_token_12345" not in detail
    assert "Groq upstream error" not in detail
    assert any(secret_error in record.getMessage() for record in caplog.records)


def test_http_exception_inside_try_is_reraised_untouched(env, monkeypatch):
    def raise_http_error(audio_bytes: bytes, filename: str) -> str:
        raise HTTPException(status_code=503, detail="STT provider temporarily unavailable")

    monkeypatch.setattr(llm_router, "transcribe_audio", raise_http_error)

    response = env["client"].post(
        "/api/interview/transcribe",
        files={"audio": ("answer.webm", b"\x00" * 1024, "audio/webm")},
    )

    assert response.status_code == 503, response.text
    assert response.json()["detail"] == "STT provider temporarily unavailable"
