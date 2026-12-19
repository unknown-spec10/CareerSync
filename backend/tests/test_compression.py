"""HTTP response compression (GZipMiddleware) behaviour and safety guards.

Verifies that:
- JSON responses >= 500 bytes (e.g. ``GET /api/jobs``) are gzip-compressed when
  clients send ``Accept-Encoding: gzip``, with ``Vary: Accept-Encoding`` (and
  ``Origin`` appended by ``CORSMiddleware`` on cross-origin requests).
- Requests without ``Accept-Encoding: gzip`` and small payloads (< 500 bytes,
  e.g. ``GET /health``) are returned uncompressed.
- ``OPTIONS`` CORS preflight requests are handled directly by ``CORSMiddleware``.
- SSE streams (``text/event-stream`` on ``POST /api/live-interview/{id}/turn``)
  and already-compressed binary avatar images (``GET /api/media/avatar/{id}``)
  are excluded from gzip compression.
"""

from __future__ import annotations

import datetime
import gzip
import json
import tempfile
import uuid
from pathlib import Path
from urllib.parse import urlparse

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.api_deps import get_db
from app.auth import get_current_user
from app.config import settings
from app.core.llm_router import llm_router
from app.core.time import utcnow
from app.db import Applicant, Base, Employer, Job, LiveSession, User
from app.live_interview import turns as live_turns_module
from app.live_interview.seed import seed_live_problems
from app.main import allow_origins, app
from app.routers import media

SAMPLE_DESCRIPTION = (
    "We are looking for a Software Engineer to design, build, and maintain "
    "scalable backend APIs, distributed data pipelines, and cloud-native "
    "services. You will collaborate with product, design, and infrastructure "
    "teams to ship reliable features, improve observability, and mentor peers "
    "through thoughtful code reviews and architecture discussions. "
) * 6

SAMPLE_SKILLS = [
    "Python",
    "FastAPI",
    "SQL",
    "Docker",
    "Distributed Systems",
    "REST APIs",
    "Testing",
    "Cloud Run",
]


class _FakeAvatarStorage:
    def __init__(self, objects: dict[str, bytes]) -> None:
        self._objects = objects

    def signed_url(self, remote_path: str, expires_in: int = 900):
        return None

    def read_bytes(self, key: str):
        return self._objects.get(key)


@pytest.fixture()
def jobs_client():
    """TestClient against the real app with 20 seeded jobs in an in-memory DB."""
    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)
    TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)
    db = TestingSessionLocal()

    employer = Employer(company_name="Acme Engineering")
    db.add(employer)
    db.commit()
    db.refresh(employer)

    now = utcnow()
    db.add_all(
        [
            Job(
                employer_id=employer.id,
                title=f"Software Engineer {i:02d}",
                location_city="San Francisco",
                location_state="CA",
                work_type="remote",
                min_experience_years=2,
                description=f"Role #{i:02d}: {SAMPLE_DESCRIPTION}",
                required_skills=SAMPLE_SKILLS,
                status="approved",
                created_at=now - datetime.timedelta(minutes=i),
            )
            for i in range(20)
        ]
    )
    db.commit()

    previous_overrides = dict(app.dependency_overrides)

    def _override_db():
        yield db

    app.dependency_overrides[get_db] = _override_db
    try:
        yield TestClient(app)
    finally:
        app.dependency_overrides.clear()
        app.dependency_overrides.update(previous_overrides)
        db.close()
        engine.dispose()


def test_jobs_list_is_gzip_compressed_and_reduces_wire_size(jobs_client):
    """20-job GET /api/jobs compresses with gzip and sets Vary: Accept-Encoding."""
    with jobs_client.stream(
        "GET", "/api/jobs?skip=0&limit=20", headers={"Accept-Encoding": "identity"}
    ) as plain_resp:
        assert plain_resp.status_code == 200
        plain_wire_bytes = b"".join(plain_resp.iter_raw())
        assert "content-encoding" not in plain_resp.headers

    with jobs_client.stream(
        "GET", "/api/jobs?skip=0&limit=20", headers={"Accept-Encoding": "gzip"}
    ) as gz_resp:
        assert gz_resp.status_code == 200
        gz_wire_bytes = b"".join(gz_resp.iter_raw())
        assert gz_resp.headers.get("content-encoding") == "gzip"
        vary_tokens = {
            token.strip().lower()
            for token in gz_resp.headers.get("vary", "").split(",")
            if token.strip()
        }
        assert "accept-encoding" in vary_tokens
        assert gz_resp.headers.get("x-request-id")
        assert gz_resp.headers.get("cache-control") == "no-cache, no-store, must-revalidate"

    assert 5_000 < len(plain_wire_bytes) < 16_500
    assert len(gz_wire_bytes) < 2_100
    assert len(gz_wire_bytes) < len(plain_wire_bytes) * 0.25
    assert gzip.decompress(gz_wire_bytes) == plain_wire_bytes

    payload = json.loads(plain_wire_bytes)
    assert payload["total"] == 20
    assert len(payload["jobs"]) == 20


def test_cors_appends_origin_to_vary_and_handles_preflight_without_gzip(jobs_client):
    """GZipMiddleware sits inside CORSMiddleware so Vary has both tokens and OPTIONS bypasses gzip."""
    origin = allow_origins[0] if allow_origins else "http://localhost:3000"

    resp = jobs_client.get(
        "/api/jobs?skip=0&limit=20",
        headers={"Accept-Encoding": "gzip", "Origin": origin},
    )
    assert resp.status_code == 200
    assert resp.headers.get("content-encoding") == "gzip"
    assert resp.headers.get("access-control-allow-origin") == origin
    vary_tokens = {
        token.strip().lower() for token in resp.headers.get("vary", "").split(",") if token.strip()
    }
    assert {"accept-encoding", "origin"}.issubset(vary_tokens)

    preflight = jobs_client.options(
        "/api/jobs",
        headers={
            "Origin": origin,
            "Access-Control-Request-Method": "GET",
            "Accept-Encoding": "gzip",
        },
    )
    assert preflight.status_code == 200
    assert "content-encoding" not in preflight.headers
    assert preflight.headers.get("access-control-allow-origin") == origin


def test_small_health_response_is_not_compressed(jobs_client):
    """Responses smaller than minimum_size=500 (like /health) stay uncompressed."""
    resp = jobs_client.get("/health", headers={"Accept-Encoding": "gzip"})
    assert resp.status_code == 200
    assert resp.json() == {"status": "ok"}
    assert "content-encoding" not in resp.headers


@pytest.mark.parametrize(
    ("filename", "media_type", "magic"),
    [
        ("me.png", "image/png", b"\x89PNG\r\n\x1a\n"),
        ("me.jpg", "image/jpeg", b"\xff\xd8\xff\xe0"),
        ("me.webp", "image/webp", b"RIFF\x00\x00\x00\x00WEBP"),
        ("me.gif", "image/gif", b"GIF89a"),
    ],
)
def test_binary_avatar_images_are_not_gzip_compressed(
    monkeypatch, filename: str, media_type: str, magic: bytes
):
    """Already-compressed image avatars >= 500 bytes are excluded from GZipMiddleware."""
    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)
    TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)
    db = TestingSessionLocal()

    user_id = 901
    key = f"avatars/{user_id}/{filename}"
    image_bytes = magic + (b"\x01\x02\x03\x04" * 256)
    assert len(image_bytes) > 500

    db.add(
        User(
            id=user_id,
            email="avatar-gzip@example.com",
            password_hash="x",
            role="student",
            name="Avatar Gzip",
            profile_picture_url=key,
            is_active=True,
            is_verified=True,
        )
    )
    db.commit()

    monkeypatch.setattr(media, "get_storage_client", lambda: _FakeAvatarStorage({key: image_bytes}))
    previous_overrides = dict(app.dependency_overrides)

    def _override_db():
        yield db

    app.dependency_overrides[get_db] = _override_db
    try:
        client = TestClient(app)
        parsed = urlparse(media.avatar_public_url(user_id))
        signed_path = f"{parsed.path}?{parsed.query}" if parsed.query else parsed.path
        resp = client.get(
            signed_path,
            headers={"Accept-Encoding": "gzip"},
        )
        assert resp.status_code == 200
        assert resp.headers.get("content-type") == media_type
        assert "content-encoding" not in resp.headers
        assert resp.content == image_bytes
        assert resp.headers.get("cache-control") == "public, max-age=300"
    finally:
        app.dependency_overrides.clear()
        app.dependency_overrides.update(previous_overrides)
        db.close()
        engine.dispose()


def test_live_interview_sse_stream_is_not_gzip_compressed(monkeypatch):
    """SSE turn streams (text/event-stream) must bypass gzip compression."""
    db_path = Path(tempfile.gettempdir()) / f"careersync_gzip_sse_{uuid.uuid4().hex}.db"
    engine = create_engine(
        f"sqlite:///{db_path.as_posix()}",
        connect_args={"check_same_thread": False, "timeout": 30},
    )
    TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()

    user = User(
        id=501,
        email="sse-gzip@example.com",
        password_hash="x",
        role="student",
        name="SSE Student",
        is_active=True,
        is_verified=True,
    )
    db.add(user)
    db.commit()
    applicant = Applicant(
        user_id=user.id,
        applicant_id="app_sse_gzip_student",
        display_name="SSE Student",
    )
    db.add(applicant)
    db.commit()
    db.refresh(applicant)

    seed_live_problems(db)
    from app.db import LiveProblem

    problem = db.scalars(select(LiveProblem)).first()
    assert problem is not None

    session_id = f"live_gzip_{uuid.uuid4().hex[:12]}"
    live_session = LiveSession(
        id=session_id,
        applicant_id=applicant.id,
        problem_id=problem.id,
        status="active",
        mode="coding",
        duration_sec=1800,
        started_at=utcnow(),
        notepad={},
    )
    db.add(live_session)
    db.commit()

    # Emit > 500 bytes across multiple chunks so compression would definitely
    # trigger if text/event-stream were not excluded.
    long_reply = [
        "Let us walk through your algorithm step by step. " * 4,
        "Consider the time and space complexity for large inputs. " * 4,
        "How would you handle concurrent updates safely? " * 4,
    ]

    async def _fake_stream(**_kwargs):
        for chunk in long_reply:
            yield chunk

    monkeypatch.setattr(llm_router, "agenerate_chat_completion_stream", _fake_stream)
    monkeypatch.setattr(live_turns_module, "SessionLocal", TestingSessionLocal)
    monkeypatch.setattr(settings, "RUNNER_URL", "")

    previous_overrides = dict(app.dependency_overrides)

    def _override_db():
        session = TestingSessionLocal()
        try:
            yield session
        finally:
            session.close()

    def _override_user():
        return user

    app.dependency_overrides[get_db] = _override_db
    app.dependency_overrides[get_current_user] = _override_user
    try:
        client = TestClient(app)
        with client.stream(
            "POST",
            f"/api/live-interview/{session_id}/turn",
            json={
                "text": "I would use a hash map and doubly linked list.",
                "trigger": "USER_MESSAGE",
            },
            headers={"Accept-Encoding": "gzip"},
        ) as resp:
            assert resp.status_code == 200
            assert resp.headers.get("content-type", "").startswith("text/event-stream")
            assert "content-encoding" not in resp.headers
            raw_body = b"".join(resp.iter_raw()).decode("utf-8")

        assert len(raw_body) > 500
        assert "event: state_sync" in raw_body
        assert "event: token" in raw_body
        assert "event: turn_complete" in raw_body
    finally:
        app.dependency_overrides.clear()
        app.dependency_overrides.update(previous_overrides)
        db.close()
        engine.dispose()
        for suffix in ("", "-journal", "-wal", "-shm"):
            Path(str(db_path) + suffix).unlink(missing_ok=True)
