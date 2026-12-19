"""An upload whose database write fails must not report success.

`POST /api/upload/resume` used to catch every persistence error, roll back, and return
`200 {"status": "ok", "applicant_id": …}` with a `warning` field. The client kept an
`applicant_id` that had no `applicants` row, so every later call either 404'd or silently
created a second applicant — while the file itself was already in storage.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.auth import get_current_user  # noqa: E402
from app.config import settings  # noqa: E402
from app.db import Base, User  # noqa: E402
from app.main import app, get_current_user_optional, get_db  # noqa: E402

STUDENT_ID = 1
PDF_BYTES = b"%PDF-1.4\n% local test fixture\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n"

engine = create_engine(
    "sqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


@pytest.fixture()
def client(monkeypatch, tmp_path):
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()
    db.add(
        User(
            id=STUDENT_ID,
            email="student@example.com",
            password_hash="x",
            role="student",
            name="Student",
            is_active=True,
            is_verified=True,
        )
    )
    db.commit()

    # Keep the file write out of the repository.
    monkeypatch.setattr(settings, "STORAGE_BACKEND", "local")
    monkeypatch.setattr(settings, "FILE_STORAGE_PATH", str(tmp_path / "raw_files"))
    monkeypatch.setattr(settings, "ASYNC_PARSE_ENABLED", False)

    def override_db():
        yield db

    def override_user():
        return db.scalars(select(User).where(User.id == STUDENT_ID)).first()

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user
    app.dependency_overrides[get_current_user_optional] = override_user
    client = TestClient(app)
    try:
        yield {"client": client, "db": db}
    finally:
        app.dependency_overrides.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)


def _upload(client):
    return client.post(
        "/api/upload/resume",
        files={"resume": ("cv.pdf", PDF_BYTES, "application/pdf")},
    )


def test_a_failed_write_is_not_reported_as_success(client, monkeypatch):
    def boom():
        raise RuntimeError("simulated database failure")

    monkeypatch.setattr(client["db"], "commit", boom)

    response = _upload(client["client"])

    assert response.status_code == 500, (
        f"expected a failure status, got {response.status_code}: {response.text}"
    )
    body = response.json()
    assert body.get("status") != "ok"
    assert "applicant_id" not in body, "must not hand back an id that does not exist"


def test_a_successful_upload_still_reports_the_applicant(client):
    response = _upload(client["client"])
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["status"] == "ok"
    assert body["applicant_id"].startswith("app_")
    assert body["db_id"]
