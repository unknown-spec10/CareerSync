import io
import sys
from pathlib import Path
from unittest.mock import MagicMock, patch
from urllib.parse import urlparse

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker

# Ensure package is importable
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

# Create memory SQLite database for testing the profile picture state
from sqlalchemy.pool import StaticPool

from app.config import settings
from app.db import Base, User
from app.main import app, get_current_user, get_current_user_optional, get_db
from app.routers.deps import rate_limiting_storage

DATABASE_URL = "sqlite:///:memory:"
engine = create_engine(
    DATABASE_URL, connect_args={"check_same_thread": False}, poolclass=StaticPool
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


@pytest.fixture(name="db_session")
def fixture_db_session():
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()
    try:
        # Create a test user in SQLite memory db
        test_user = User(
            id=999,
            email="avatar_test@example.com",
            password_hash="fakehash",
            role="student",
            name="Test User",
            is_active=True,
            is_verified=True,
        )
        db.add(test_user)
        db.commit()
        yield db
    finally:
        db.close()
        Base.metadata.drop_all(bind=engine)


@pytest.fixture(name="client")
def fixture_client(db_session):
    def override_get_db():
        try:
            yield db_session
        finally:
            pass

    def override_get_current_user():
        user = db_session.scalars(select(User).where(User.id == 999)).first()
        return user

    app.dependency_overrides[get_db] = override_get_db
    app.dependency_overrides[get_current_user] = override_get_current_user
    app.dependency_overrides[get_current_user_optional] = override_get_current_user
    rate_limiting_storage.clear()
    try:
        yield TestClient(app)
    finally:
        rate_limiting_storage.clear()
        app.dependency_overrides.clear()


@patch("app.core.storage.get_storage_client")
def test_upload_profile_picture_success(mock_get_storage, client, db_session):
    mock_storage = MagicMock()
    mock_get_storage.return_value = mock_storage

    file_content = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32  # minimal valid PNG magic bytes
    file_name = "test_avatar.png"
    file_io = io.BytesIO(file_content)

    with patch.object(settings, "STORAGE_BACKEND", "local"):
        response = client.post(
            "/api/auth/profile/picture", files={"file": (file_name, file_io, "image/png")}
        )

        assert response.status_code == 200
        data = response.json()
        assert data["status"] == "success"
        # Avatars are served through the media proxy, not the retired
        # /static/... path. avatar_public_url() builds an absolute HMAC-signed
        # URL from settings.BACKEND_URL; assert both the exact value and shape.
        from app.routers.media import avatar_public_url

        expected_url = avatar_public_url(999)
        assert data["profile_picture_url"] == expected_url
        parsed = urlparse(data["profile_picture_url"])
        assert parsed.path == "/api/media/avatar/999"
        assert parsed.query.startswith("sig=")

        # Verify database updated: the row stores the storage object key,
        # never the public URL (see the upload handler's comment).
        user = db_session.scalars(select(User).where(User.id == 999)).first()
        assert user.profile_picture_url == "avatars/999/test_avatar.png"

        # Verify storage client upload was called
        mock_storage.upload_fileobj.assert_called_once()


def test_upload_profile_picture_invalid_extension(client):
    file_content = b"fake txt bytes"
    file_name = "test_avatar.txt"
    file_io = io.BytesIO(file_content)

    response = client.post(
        "/api/auth/profile/picture", files={"file": (file_name, file_io, "text/plain")}
    )

    assert response.status_code == 400
    assert "Invalid image format" in response.json()["detail"]


def test_upload_profile_picture_too_large(client):
    large_content = b"x" * (3 * 1024 * 1024)  # 3MB (Limit is 2MB)
    file_name = "large.png"
    file_io = io.BytesIO(large_content)

    response = client.post(
        "/api/auth/profile/picture", files={"file": (file_name, file_io, "image/png")}
    )

    assert response.status_code == 400
    assert "exceeds maximum limit" in response.json()["detail"]


@patch("app.core.storage.get_storage_client")
def test_upload_replaces_old_avatar_after_a_successful_upload(mock_get_storage, client, db_session):
    """The old object is deleted last: a failed delete is only a warning."""
    storage = MagicMock()
    mock_get_storage.return_value = storage
    user = db_session.scalars(select(User).where(User.id == 999)).first()
    user.profile_picture_url = "avatars/999/old.png"
    db_session.commit()
    storage.delete_file.side_effect = OSError("bucket unavailable")

    content = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32
    response = client.post(
        "/api/auth/profile/picture",
        files={"file": ("new.png", io.BytesIO(content), "image/png")},
    )

    assert response.status_code == 200, response.text
    db_session.refresh(user)
    assert user.profile_picture_url == "avatars/999/new.png"
    storage.upload_fileobj.assert_called_once()
    storage.delete_file.assert_called_once_with("avatars/999/old.png")
    calls = [name for name, _args, _kwargs in storage.method_calls]
    assert calls.index("upload_fileobj") < calls.index("delete_file")


@patch("app.core.storage.get_storage_client")
def test_failed_upload_keeps_the_existing_avatar(mock_get_storage, client, db_session):
    """A rejected replacement must leave the old image in place and referenced."""
    storage = MagicMock()
    mock_get_storage.return_value = storage
    user = db_session.scalars(select(User).where(User.id == 999)).first()
    user.profile_picture_url = "avatars/999/old.png"
    db_session.commit()
    storage.upload_fileobj.side_effect = OSError("write failed")

    content = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32
    response = client.post(
        "/api/auth/profile/picture",
        files={"file": ("new.png", io.BytesIO(content), "image/png")},
    )

    assert response.status_code == 500
    db_session.refresh(user)
    assert user.profile_picture_url == "avatars/999/old.png"
    storage.delete_file.assert_not_called()


@patch("app.core.storage.get_storage_client")
def test_delete_profile_picture_success(mock_get_storage, client, db_session):
    mock_storage = MagicMock()
    mock_get_storage.return_value = mock_storage

    # Set user's profile picture first
    user = db_session.scalars(select(User).where(User.id == 999)).first()
    user.profile_picture_url = "/static/avatars/999/test_avatar.png"
    db_session.commit()

    response = client.delete("/api/auth/profile/picture")

    assert response.status_code == 200
    assert response.json()["status"] == "success"

    # Verify database updated to None
    user = db_session.scalars(select(User).where(User.id == 999)).first()
    assert user.profile_picture_url is None

    # Verify storage client delete was called
    mock_storage.delete_file.assert_called_once_with("avatars/999/test_avatar.png")


@patch("app.core.storage.get_storage_client")
def test_upload_profile_picture_rate_limited(mock_get_storage, client):
    """Repeated avatar uploads past the per-user threshold return HTTP 429."""
    mock_get_storage.return_value = MagicMock()
    tiny_png = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32

    statuses = [
        client.post(
            "/api/auth/profile/picture",
            files={"file": (f"avatar_{i}.png", io.BytesIO(tiny_png), "image/png")},
        ).status_code
        for i in range(7)
    ]

    assert statuses[:5] == [200] * 5
    assert statuses[5:] == [429, 429]


def test_upload_profile_picture_oversized_avoids_unbounded_read(client):
    """Oversized uploads are rejected via seek/tell without calling UploadFile.read()."""
    from starlette.datastructures import UploadFile as StarletteUploadFile

    oversized = b"\x89PNG\r\n\x1a\n" + b"\x00" * (3 * 1024 * 1024)
    original_read = StarletteUploadFile.read
    read_calls = []

    async def spy_read(self, size=-1):
        read_calls.append(size)
        return await original_read(self, size)

    with patch.object(StarletteUploadFile, "read", spy_read):
        response = client.post(
            "/api/auth/profile/picture",
            files={"file": ("oversized.png", io.BytesIO(oversized), "image/png")},
        )

    assert response.status_code == 400
    assert response.json()["detail"] == "File size exceeds maximum limit of 2MB"
    assert read_calls == []


@patch("app.core.storage.get_storage_client")
def test_upload_profile_picture_reads_only_header_and_resets_cursor(mock_get_storage, client):
    """Valid uploads only read 12 header bytes for sniffing and upload the full file."""
    from starlette.datastructures import UploadFile as StarletteUploadFile

    uploaded_payloads = []
    mock_storage = MagicMock()
    mock_storage.upload_fileobj.side_effect = lambda fobj, key, is_public=True: (
        uploaded_payloads.append(fobj.read())
    )
    mock_get_storage.return_value = mock_storage

    file_content = b"\x89PNG\r\n\x1a\n" + b"payload-body-bytes" * 4
    original_read = StarletteUploadFile.read
    read_calls = []

    async def spy_read(self, size=-1):
        read_calls.append(size)
        return await original_read(self, size)

    with patch.object(StarletteUploadFile, "read", spy_read):
        response = client.post(
            "/api/auth/profile/picture",
            files={"file": ("valid.png", io.BytesIO(file_content), "image/png")},
        )

    assert response.status_code == 200
    assert read_calls == [12]
    assert uploaded_payloads == [file_content]
