"""``GET /api/media/avatar/{user_id}`` is public and serves avatars only.

The SPA renders ``profile_picture_url`` straight into an ``<img>`` tag
(``DashboardLayout``, ``ProfileHeader``), and an ``<img>`` cannot send the bearer
header. When the route required ``get_current_user`` every avatar in the live UI
answered 401, so the request is now unauthenticated by design — while the route
keeps resolving only ``avatars/<user_id>/…`` keys, never a resume or any other
private object. The signed-URL redirect keeps its own (private, short) cache
policy; streamed avatar bytes and the placeholder are publicly cacheable.
"""

from __future__ import annotations

import sys
from pathlib import Path
from urllib.parse import urlparse

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.api_deps import get_db  # noqa: E402
from app.auth import create_access_token  # noqa: E402
from app.config import settings  # noqa: E402
from app.db import Base, User  # noqa: E402
from app.main import app  # noqa: E402
from app.routers import media  # noqa: E402

AVATAR_USER_ID = 17
PLACEHOLDER_USER_ID = 18
RESUME_URL_USER_ID = 19
FOREIGN_AVATAR_USER_ID = 20
SECRET = "test_secret_key_at_least_32_characters_long_for_signing_jwt"

PNG = b"\x89PNG\r\n\x1a\n" + b"stored-avatar-bytes"
RESUME = b"%PDF-1.4 secret resume bytes"

engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


class FakeStorage:
    """Storage double that records every key the route asks for."""

    def __init__(self, objects=None, signed=None):
        self.objects = objects or {}
        self.signed = signed
        self.reads = []
        self.signed_requests = []

    def read_bytes(self, key):
        self.reads.append(key)
        return self.objects.get(key)

    def signed_url(self, remote_path, expires_in=900):
        self.signed_requests.append(remote_path)
        return self.signed


def _user(user_id: int, name: str, picture_url: str = "") -> User:
    return User(
        id=user_id,
        email=f"avatar{user_id}@example.com",
        password_hash="x",
        role="student",
        name=name,
        profile_picture_url=picture_url,
        is_active=True,
        is_verified=True,
    )


@pytest.fixture()
def env(monkeypatch):
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()
    db.add_all(
        [
            _user(AVATAR_USER_ID, "Avatar User", "avatars/17/me.png"),
            _user(PLACEHOLDER_USER_ID, "No Photo"),
            # A stored value that is not this user's avatar must never be streamed.
            _user(RESUME_URL_USER_ID, "Resume Row", "resumes/app_secret/cv.pdf"),
            _user(FOREIGN_AVATAR_USER_ID, "Foreign Row", f"avatars/{PLACEHOLDER_USER_ID}/x.png"),
        ]
    )
    db.commit()

    monkeypatch.setattr(settings, "SECRET_KEY", SECRET)

    def override_db():
        yield db

    app.dependency_overrides[get_db] = override_db
    try:
        yield {"db": db, "client": TestClient(app)}
    finally:
        app.dependency_overrides.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)


def _signed_avatar_path(user_id: int) -> str:
    parsed = urlparse(media.avatar_public_url(user_id))
    return f"{parsed.path}?{parsed.query}" if parsed.query else parsed.path


def test_avatar_without_a_token_is_public_and_streams_stored_bytes(env, monkeypatch):
    storage = FakeStorage({f"avatars/{AVATAR_USER_ID}/me.png": PNG})
    monkeypatch.setattr(media, "get_storage_client", lambda: storage)

    resp = env["client"].get(_signed_avatar_path(AVATAR_USER_ID))

    assert resp.status_code == 200
    assert resp.content == PNG
    assert resp.headers["content-type"] == "image/png"
    cache = resp.headers["cache-control"]
    assert cache.startswith("public,") and "max-age=" in cache
    assert "no-store" not in cache


def test_avatar_falls_back_to_the_public_placeholder(env, monkeypatch):
    monkeypatch.setattr(media, "get_storage_client", lambda: FakeStorage())

    resp = env["client"].get(_signed_avatar_path(PLACEHOLDER_USER_ID))

    assert resp.status_code == 200
    assert resp.headers["content-type"] == "image/svg+xml"
    assert b"<svg" in resp.content and b">NP<" in resp.content  # "No Photo" initials
    assert resp.headers["cache-control"].startswith("public,")


def test_unknown_user_gets_neutral_placeholder_without_a_token(env, monkeypatch):
    """Unknown ids must not be distinguishable from users without an avatar."""
    monkeypatch.setattr(media, "get_storage_client", lambda: FakeStorage())

    resp = env["client"].get("/api/media/avatar/9999")

    assert resp.status_code == 200
    assert resp.headers["content-type"] == "image/svg+xml"
    assert b"<svg" in resp.content and b">?<" in resp.content
    assert resp.headers["cache-control"].startswith("public,")


def test_unsigned_requests_for_existing_and_unknown_users_are_byte_identical(env, monkeypatch):
    """Unsigned probes cannot distinguish existing users from unknown ids."""
    storage = FakeStorage({f"avatars/{AVATAR_USER_ID}/me.png": PNG})
    monkeypatch.setattr(media, "get_storage_client", lambda: storage)

    resp_with_avatar = env["client"].get(f"/api/media/avatar/{AVATAR_USER_ID}")
    resp_placeholder = env["client"].get(f"/api/media/avatar/{PLACEHOLDER_USER_ID}")
    resp_unknown = env["client"].get("/api/media/avatar/9999")

    for resp in (resp_with_avatar, resp_placeholder, resp_unknown):
        assert resp.status_code == 200
        assert resp.headers["content-type"] == "image/svg+xml"
        assert resp.headers["cache-control"] == "public, max-age=60"
        assert b">?<" in resp.content
        assert b">NP<" not in resp.content
        assert b">AU<" not in resp.content

    assert resp_with_avatar.content == resp_unknown.content
    assert resp_placeholder.content == resp_unknown.content
    assert storage.reads == []
    assert storage.signed_requests == []


def test_invalid_or_cross_user_signature_returns_neutral_placeholder(env, monkeypatch):
    storage = FakeStorage({f"avatars/{AVATAR_USER_ID}/me.png": PNG})
    monkeypatch.setattr(media, "get_storage_client", lambda: storage)

    other_sig = urlparse(media.avatar_public_url(PLACEHOLDER_USER_ID)).query
    resp_tampered = env["client"].get(f"/api/media/avatar/{AVATAR_USER_ID}?sig=not-a-valid-sig")
    resp_cross_user = env["client"].get(f"/api/media/avatar/{AVATAR_USER_ID}?{other_sig}")
    resp_unknown = env["client"].get("/api/media/avatar/9999")

    assert resp_tampered.status_code == 200
    assert resp_cross_user.status_code == 200
    assert resp_tampered.content == resp_unknown.content
    assert resp_cross_user.content == resp_unknown.content
    assert storage.reads == []
    assert storage.signed_requests == []


def test_secret_rotation_degrades_old_signed_url_to_neutral_placeholder(env, monkeypatch):
    storage = FakeStorage({f"avatars/{AVATAR_USER_ID}/me.png": PNG})
    monkeypatch.setattr(media, "get_storage_client", lambda: storage)

    old_signed_path = _signed_avatar_path(AVATAR_USER_ID)
    monkeypatch.setattr(
        settings,
        "SECRET_KEY",
        "rotated_secret_key_at_least_32_characters_long_for_signing",
    )

    resp = env["client"].get(old_signed_path)

    assert resp.status_code == 200
    assert resp.headers["content-type"] == "image/svg+xml"
    assert b">?<" in resp.content
    assert storage.reads == []


def test_avatar_never_streams_a_private_object(env, monkeypatch):
    """A row pointing at a resume still yields this user's placeholder."""
    storage = FakeStorage({"resumes/app_secret/cv.pdf": RESUME})
    monkeypatch.setattr(media, "get_storage_client", lambda: storage)

    resp = env["client"].get(_signed_avatar_path(RESUME_URL_USER_ID))

    assert resp.status_code == 200
    assert resp.headers["content-type"] == "image/svg+xml"
    assert RESUME not in resp.content
    assert "resumes/app_secret/cv.pdf" not in storage.reads
    assert storage.reads == [f"avatars/{RESUME_URL_USER_ID}/me.jpg"]
    # The stored resume value is never offered to the signer either: only the
    # confined avatar key may be turned into a URL.
    assert storage.signed_requests == [f"avatars/{RESUME_URL_USER_ID}/me.jpg"]
    assert all(not key.startswith("resumes/") for key in storage.signed_requests)


def test_avatar_never_streams_another_users_avatar(env, monkeypatch):
    storage = FakeStorage({f"avatars/{PLACEHOLDER_USER_ID}/x.png": PNG})
    monkeypatch.setattr(media, "get_storage_client", lambda: storage)

    resp = env["client"].get(_signed_avatar_path(FOREIGN_AVATAR_USER_ID))

    assert resp.status_code == 200
    assert PNG not in resp.content
    assert f"avatars/{PLACEHOLDER_USER_ID}/x.png" not in storage.reads
    assert storage.signed_requests == [f"avatars/{FOREIGN_AVATAR_USER_ID}/me.jpg"]


def test_signed_redirect_keeps_its_own_cache_policy(env, monkeypatch):
    storage = FakeStorage(signed="https://storage.example/avatars/17/me.png?sig=x")
    monkeypatch.setattr(media, "get_storage_client", lambda: storage)

    resp = env["client"].get(_signed_avatar_path(AVATAR_USER_ID), follow_redirects=False)

    assert resp.status_code == 302
    assert resp.headers["location"] == storage.signed
    assert resp.headers["cache-control"] == "private, max-age=600"
    assert storage.reads == []
    # The redirect signs the confined key derived from the row, not the raw
    # stored value and not a shared placeholder.
    assert storage.signed_requests == [f"avatars/{AVATAR_USER_ID}/me.png"]


def test_authenticated_avatar_request_still_works(env, monkeypatch):
    storage = FakeStorage({f"avatars/{AVATAR_USER_ID}/me.png": PNG})
    monkeypatch.setattr(media, "get_storage_client", lambda: storage)
    token = create_access_token({"sub": str(AVATAR_USER_ID)})

    resp = env["client"].get(
        _signed_avatar_path(AVATAR_USER_ID),
        headers={"Authorization": f"Bearer {token}"},
    )

    assert resp.status_code == 200
    assert resp.content == PNG
