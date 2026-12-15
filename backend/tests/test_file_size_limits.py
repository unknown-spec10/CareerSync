"""The upload size gate is enforced before storage or any database write.

``deps.validate_file_size`` answers 413 past ``MAX_FILE_SIZE_MB`` (10 in the demo
profile), and ``routers/resume.py`` calls it for the resume and for every
marksheet *before* ``store_upload`` runs. This file drives the HTTP route with
an 11 MB resume on its own and with an 11 MB marksheet alongside a valid resume,
and checks both times that nothing reached storage or the ``uploads`` table.

Private engine, temp storage root, no ``with TestClient(...)`` (startup is not
under test here).
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

import app.core.storage as storage_module  # noqa: E402
import app.routers.resume as resume_router  # noqa: E402
from app.auth import get_current_user  # noqa: E402
from app.config import settings  # noqa: E402
from app.core.storage import LocalFileStorage  # noqa: E402
from app.db import Applicant, Base, Upload, User  # noqa: E402
from app.main import app, get_current_user_optional, get_db  # noqa: E402
from app.routers.deps import rate_limiting_storage  # noqa: E402

# The app still raises the deprecated Starlette HTTP_413 constant; fixing that
# lives in production code, outside this test-only change. Keep the gate's
# "0 warnings" property without hiding any other warning.
pytestmark = pytest.mark.filterwarnings("ignore:'HTTP_413_REQUEST_ENTITY_TOO_LARGE' is deprecated")

STUDENT_ID = 41
VALID_PDF = b"%PDF-1.4\n% small fixture\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n"
OVERSIZED = b"%PDF-1.4\n" + (b"x" * (11 * 1024 * 1024))

engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


@pytest.fixture()
def env(monkeypatch, tmp_path):
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()
    db.add(
        User(
            id=STUDENT_ID,
            email="limits@example.com",
            password_hash="x",
            role="student",
            name="Size Student",
            is_active=True,
            is_verified=True,
        )
    )
    db.commit()

    storage_root = tmp_path / "raw_files"
    monkeypatch.setattr(settings, "STORAGE_BACKEND", "local")
    monkeypatch.setattr(settings, "FILE_STORAGE_PATH", str(storage_root))
    monkeypatch.setattr(settings, "ASYNC_PARSE_ENABLED", False)
    monkeypatch.setattr(
        storage_module, "get_storage_client", lambda: LocalFileStorage(str(storage_root))
    )
    monkeypatch.setattr(resume_router, "DATA_ROOT", storage_root)

    def override_db():
        yield db

    def override_user():
        return db.query(User).filter(User.id == STUDENT_ID).first()

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user
    app.dependency_overrides[get_current_user_optional] = override_user
    rate_limiting_storage.clear()
    client = TestClient(app)
    try:
        yield {"client": client, "db": db, "storage_root": storage_root}
    finally:
        app.dependency_overrides.clear()
        rate_limiting_storage.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)


def _assert_nothing_was_saved(env) -> None:
    db = env["db"]
    assert db.query(Upload).count() == 0, "the 413 still wrote an uploads row"
    assert db.query(Applicant).count() == 0, "the 413 still created an applicant"
    root: Path = env["storage_root"]
    assert not root.exists() or not any(root.rglob("*")), "the 413 still stored bytes"


def test_eleven_megabyte_resume_is_413_with_no_storage_or_row(env):
    response = env["client"].post(
        "/api/upload/resume",
        files=[("resume", ("huge.pdf", OVERSIZED, "application/pdf"))],
    )

    assert response.status_code == 413, response.text
    assert "exceeds maximum" in response.json()["detail"]
    _assert_nothing_was_saved(env)


def test_eleven_megabyte_marksheet_is_413_with_no_storage_or_row(env):
    response = env["client"].post(
        "/api/upload/resume",
        files=[
            ("resume", ("cv.pdf", VALID_PDF, "application/pdf")),
            ("marksheets", ("huge.pdf", OVERSIZED, "application/pdf")),
        ],
    )

    assert response.status_code == 413, response.text
    assert "exceeds maximum" in response.json()["detail"]
    _assert_nothing_was_saved(env)
