"""Secfix regression tests: static traversal and media safety.

(The abandon-beacon HMAC tests retired with the written-interview flow at
the Phase 5 cutover; live abandon uses normal Bearer auth.)"""

import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.api_deps import get_db
from app.api_deps import get_db as interview_get_db
from app.auth import get_current_user
from app.config import settings
from app.db import Applicant, Base, User
from app.main import app

DATABASE_URL = "sqlite:///:memory:"
engine = create_engine(
    DATABASE_URL,
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


@pytest.fixture(name="db_session")
def fixture_db_session(tmp_path):
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()
    try:
        user = User(
            id=1,
            email="secfix@example.com",
            password_hash="x",
            role="student",
            name="Secfix",
            is_active=True,
            is_verified=True,
        )
        db.add(user)
        db.flush()
        applicant = Applicant(
            user_id=1,
            applicant_id="app_secfix",
            display_name="Secfix",
        )
        db.add(applicant)
        db.commit()
        yield {"db": db, "storage": tmp_path}
    finally:
        db.close()
        Base.metadata.drop_all(bind=engine)


def _client(db_session, user=None):
    def override_db():
        try:
            yield db_session["db"]
        finally:
            pass

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[interview_get_db] = override_db
    if user is not None:
        app.dependency_overrides[get_current_user] = lambda: user
    else:
        app.dependency_overrides.pop(get_current_user, None)
    client = TestClient(app, raise_server_exceptions=False)
    return client


@pytest.fixture(name="teardown_overrides")
def fixture_teardown():
    yield
    app.dependency_overrides.clear()


# --- 1. Static path traversal -------------------------------------------


def test_static_rejects_unauthenticated(db_session, teardown_overrides):
    client = _client(db_session)
    resp = client.get("/static/avatars/1/x.png")
    assert resp.status_code == 401


def test_static_blocks_traversal_and_absolute(db_session, teardown_overrides, monkeypatch):
    user = db_session["db"].scalars(select(User).filter_by(id=1)).first()
    client = _client(db_session, user=user)
    storage = db_session["storage"]
    monkeypatch.setattr(settings, "STORAGE_BACKEND", "local")
    monkeypatch.setattr(settings, "FILE_STORAGE_PATH", str(storage))
    # Secret outside the storage root must never be served.
    outside = storage.parent / "outside_secret.txt"
    outside.write_text("top-secret")
    for evil in ("../outside_secret.txt", "..%2Foutside_secret.txt", "/etc/passwd"):
        resp = client.get(f"/static/{evil}")
        assert resp.status_code in (403, 404)
        assert "top-secret" not in resp.text


def test_static_serves_file_inside_root(db_session, teardown_overrides, monkeypatch):
    user = db_session["db"].scalars(select(User).filter_by(id=1)).first()
    client = _client(db_session, user=user)
    storage = db_session["storage"]
    monkeypatch.setattr(settings, "STORAGE_BACKEND", "local")
    monkeypatch.setattr(settings, "FILE_STORAGE_PATH", str(storage))
    target = storage / "avatars" / "1"
    target.mkdir(parents=True)
    (target / "x.png").write_bytes(b"\x89PNG\r\n\x1a\nfakepng")
    resp = client.get("/static/avatars/1/x.png")
    assert resp.status_code == 200


def test_static_serves_public_prefix_only(db_session, teardown_overrides, monkeypatch):
    """A student must not fetch another applicant's resume or metadata via /static.

    The storage root holds both the public avatar tree and ``resumes/<applicant_id>/``
    (plus the legacy ``<applicant_id>/`` layout). Logging in as the ``app_secfix``
    student and asking for another applicant's files must be a 404, not a 403:
    a 403 would confirm the object exists.
    """
    user = db_session["db"].scalars(select(User).filter_by(id=1)).first()
    client = _client(db_session, user=user)
    storage = db_session["storage"]
    monkeypatch.setattr(settings, "STORAGE_BACKEND", "local")
    monkeypatch.setattr(settings, "FILE_STORAGE_PATH", str(storage))

    avatar = storage / "avatars" / "1" / "x.png"
    avatar.parent.mkdir(parents=True)
    avatar.write_bytes(b"\x89PNG\r\n\x1a\nfakepng")

    private = storage / "resumes" / "app_other"
    private.mkdir(parents=True)
    (private / "cv.pdf").write_bytes(b"%PDF-1.4 victim resume")
    (private / "metadata.json").write_text('{"email": "victim@example.com"}')
    legacy = storage / "app_legacy"
    legacy.mkdir()
    (legacy / "cv.pdf").write_bytes(b"%PDF-1.4 legacy resume")
    (storage / "metadata.json").write_text('{"email": "victim@example.com"}')

    assert client.get("/static/avatars/1/x.png").status_code == 200
    for private_path in (
        "resumes/app_other/cv.pdf",
        "resumes/app_other/metadata.json",
        "app_legacy/cv.pdf",
        "metadata.json",
    ):
        resp = client.get(f"/static/{private_path}")
        assert resp.status_code == 404, private_path
        assert "victim" not in resp.text
        assert "resume" not in resp.text


def test_static_gcs_denies_private_prefix_before_redirect(
    db_session, teardown_overrides, monkeypatch
):
    """The allowlist runs before the GCS signed-URL branch, so no URL is minted."""
    from unittest.mock import patch

    user = db_session["db"].scalars(select(User).filter_by(id=1)).first()
    client = _client(db_session, user=user)
    monkeypatch.setattr(settings, "STORAGE_BACKEND", "gcs")
    with patch("app.core.storage.get_storage_client") as get_storage_client:
        resp = client.get("/static/resumes/app_other/cv.pdf")
    assert resp.status_code == 404
    get_storage_client.assert_not_called()


# --- media safety ---------------------------------------------------------


def test_avatar_rejects_mislabeled_executable(db_session, teardown_overrides):
    import io
    from unittest.mock import MagicMock, patch

    from app.api_deps import get_db as deps_get_db

    user = db_session["db"].scalars(select(User).filter_by(id=1)).first()

    def override_db():
        try:
            yield db_session["db"]
        finally:
            pass

    app.dependency_overrides[deps_get_db] = override_db
    app.dependency_overrides[get_current_user] = lambda: user
    client = TestClient(app, raise_server_exceptions=False)
    with patch("app.core.storage.get_storage_client") as mock_gs:
        mock_gs.return_value = MagicMock()
        resp = client.post(
            "/api/auth/profile/picture",
            files={"file": ("evil.png", io.BytesIO(b"MZ" + b"\x00" * 64), "image/png")},
        )
    assert resp.status_code == 400
    assert "Invalid image format" in resp.json()["detail"]
