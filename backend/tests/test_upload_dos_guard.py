"""A multi-megabyte plain-text resume must not reach storage or the parse worker.

Browser QA found that a 4 MB ``.txt`` passed the 10 MB byte cap, was stored and
queued an in-process ``BackgroundTask`` whose offline parse wedged the single
instance for minutes. The HTTP gate now decodes and counts text characters
*before* a storage write or a dispatch, and an explicit re-parse refuses an
oversized file already on disk. The parse task in these tests is a spy: if a
guard regresses, the queued-call assertion fails instead of burning CPU.
"""

from __future__ import annotations

import asyncio
import io
import json
import logging
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import BackgroundTasks, HTTPException, UploadFile
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import app.core.storage as storage_module  # noqa: E402
import app.embedding_tasks as embedding_tasks  # noqa: E402
import app.routers.resume as resume_router  # noqa: E402
from app.auth import get_current_user  # noqa: E402
from app.config import (  # noqa: E402
    API_MESSAGES,
    MAX_MARKSHEETS_PER_UPLOAD,
    MAX_TEXT_RESUME_CHARS,
    settings,
)
from app.core.storage import LocalFileStorage  # noqa: E402
from app.db import Applicant, Base, Upload, User  # noqa: E402
from app.main import app, get_current_user_optional, get_db  # noqa: E402
from app.routers.deps import rate_limiting_storage  # noqa: E402

STUDENT_ID = 77
FOUR_MB_TXT = b"x" * (4 * 1024 * 1024)
SMALL_TXT = b"Grace Hopper\nPython, COBOL\n"
SMALL_PDF = b"%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n"
DISPATCH_LOGGER = "app.tasks.dispatch"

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
            email="dos@example.com",
            password_hash="x",
            role="student",
            name="DoS Student",
            is_active=True,
            is_verified=True,
        )
    )
    db.commit()

    storage_root = tmp_path / "raw_files"
    monkeypatch.setattr(settings, "STORAGE_BACKEND", "local")
    monkeypatch.setattr(settings, "FILE_STORAGE_PATH", str(storage_root))
    monkeypatch.setattr(settings, "ASYNC_PARSE_ENABLED", True)
    monkeypatch.setattr(
        storage_module, "get_storage_client", lambda: LocalFileStorage(str(storage_root))
    )
    monkeypatch.setattr(resume_router, "DATA_ROOT", storage_root)

    queued: list[tuple[str, str]] = []

    def fake_parse_task(applicant_id, applicant_dir):
        queued.append((applicant_id, applicant_dir))
        return {"ok": True, "applicant_id": applicant_id}

    # Both the background task and the inline route import this at call time.
    monkeypatch.setattr(embedding_tasks, "parse_resume_task", fake_parse_task)

    def override_db():
        yield db

    def override_user():
        return db.scalars(select(User).where(User.id == STUDENT_ID)).first()

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user
    app.dependency_overrides[get_current_user_optional] = override_user
    rate_limiting_storage.clear()
    client = TestClient(app)
    try:
        yield {"client": client, "db": db, "storage_root": storage_root, "queued": queued}
    finally:
        app.dependency_overrides.clear()
        rate_limiting_storage.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)


def _assert_nothing_was_saved(env) -> None:
    db = env["db"]
    assert db.scalar(select(func.count()).select_from(Upload)) == 0, (
        "a rejected upload wrote an uploads row"
    )
    assert db.scalar(select(func.count()).select_from(Applicant)) == 0, (
        "a rejected upload created an applicant"
    )
    root: Path = env["storage_root"]
    assert not root.exists() or not any(root.rglob("*")), "a rejected upload stored bytes"
    assert env["queued"] == [], "a rejected upload still dispatched a parse"


def test_four_megabyte_text_resume_is_rejected_before_storage_or_dispatch(env, caplog):
    with caplog.at_level(logging.INFO, logger=DISPATCH_LOGGER):
        response = env["client"].post(
            "/api/upload/resume",
            files={"resume": ("huge.txt", FOUR_MB_TXT, "text/plain")},
        )

    assert response.status_code == 400, response.text
    detail = response.json()["detail"]
    assert "characters" in detail, detail
    assert str(MAX_TEXT_RESUME_CHARS) in detail, detail
    _assert_nothing_was_saved(env)
    assert "Queued parse task" not in caplog.text


def test_a_resume_exactly_at_the_character_cap_is_accepted(env):
    response = env["client"].post(
        "/api/upload/resume",
        files={"resume": ("boundary.txt", b"a" * MAX_TEXT_RESUME_CHARS, "text/plain")},
    )

    assert response.status_code == 200, response.text
    assert response.json()["status"] == "ok"
    assert env["db"].scalar(select(func.count()).select_from(Upload)) == 1
    assert len(env["queued"]) == 1


def test_one_character_over_the_cap_is_rejected(env):
    response = env["client"].post(
        "/api/upload/resume",
        files={"resume": ("boundary.txt", b"a" * (MAX_TEXT_RESUME_CHARS + 1), "text/plain")},
    )

    assert response.status_code == 400, response.text
    _assert_nothing_was_saved(env)


def test_the_cap_counts_characters_not_encoded_bytes(env):
    """Multi-byte text is judged by decoded characters, not its byte length."""
    response = env["client"].post(
        "/api/upload/resume",
        files={
            "resume": (
                "unicode.txt",
                ("é" * MAX_TEXT_RESUME_CHARS).encode("utf-8"),
                "text/plain",
            )
        },
    )

    assert response.status_code == 200, response.text
    assert len(env["queued"]) == 1


def test_an_oversized_text_marksheet_is_rejected_with_the_resume(env):
    response = env["client"].post(
        "/api/upload/resume",
        files=[
            ("resume", ("cv.txt", SMALL_TXT, "text/plain")),
            ("marksheets", ("huge.txt", FOUR_MB_TXT, "text/plain")),
        ],
    )

    assert response.status_code == 400, response.text
    _assert_nothing_was_saved(env)


@pytest.mark.parametrize("async_enabled", [True, False])
def test_an_explicit_reparse_refuses_an_oversized_stored_text(
    env, monkeypatch, caplog, async_enabled
):
    """A legacy file that predates the gate cannot reach either parse path."""
    monkeypatch.setattr(settings, "ASYNC_PARSE_ENABLED", async_enabled)
    db = env["db"]
    applicant = Applicant(user_id=STUDENT_ID, applicant_id="app_legacy_huge", display_name="Legacy")
    db.add(applicant)
    db.commit()

    directory = env["storage_root"] / "resumes" / applicant.applicant_id
    directory.mkdir(parents=True)
    (directory / "huge.txt").write_bytes(FOUR_MB_TXT)
    (directory / "metadata.json").write_text(
        json.dumps({"resume_file": str(directory / "huge.txt")}), encoding="utf-8"
    )

    with caplog.at_level(logging.INFO, logger=DISPATCH_LOGGER):
        response = env["client"].post(f"/parse/{applicant.applicant_id}")

    assert response.status_code == 413, response.text
    assert "characters" in response.json()["detail"], response.text
    assert env["queued"] == [], "the oversized file still reached the parser"
    assert "Queued parse task" not in caplog.text


@pytest.mark.parametrize(
    ("filename", "payload", "content_type"),
    [
        ("canary.html", b"<!-- marksheet-validation-canary -->\n", "text/html"),
        ("evil.sh", b"#!/bin/sh\necho pwned\n", "application/x-sh"),
        ("marksheet", SMALL_PDF, "application/pdf"),
    ],
)
def test_disallowed_marksheet_extension_is_rejected_before_storage(
    env, filename, payload, content_type
):
    response = env["client"].post(
        "/api/upload/resume",
        files=[
            ("resume", ("resume.pdf", SMALL_PDF, "application/pdf")),
            ("marksheets", (filename, payload, content_type)),
        ],
    )

    assert response.status_code == 400, response.text
    assert response.json()["detail"] == API_MESSAGES["INVALID_FILE_TYPE"]
    _assert_nothing_was_saved(env)


def test_missing_marksheet_filename_is_rejected_before_storage(env):
    # Whitespace-only filename passes multipart parsing and reaches upload_resume.
    response = env["client"].post(
        "/api/upload/resume",
        files=[
            ("resume", ("resume.pdf", SMALL_PDF, "application/pdf")),
            ("marksheets", ("   ", SMALL_PDF, "application/pdf")),
        ],
    )

    assert response.status_code == 400, response.text
    assert response.json()["detail"] == "No filename provided"
    _assert_nothing_was_saved(env)

    # Also verify empty/None UploadFile.filename directly against upload_resume.
    fake_request = SimpleNamespace(
        client=SimpleNamespace(host="127.0.0.1"),
        headers={},
        url=SimpleNamespace(path="/api/upload/resume"),
    )
    user = env["db"].scalars(select(User).where(User.id == STUDENT_ID)).first()
    with pytest.raises(HTTPException) as exc_info:
        asyncio.run(
            resume_router.upload_resume(
                request=fake_request,
                background_tasks=BackgroundTasks(),
                resume=UploadFile(filename="resume.pdf", file=io.BytesIO(SMALL_PDF)),
                marksheets=[UploadFile(filename="", file=io.BytesIO(SMALL_PDF))],
                current_user=user,
                db=env["db"],
            )
        )

    assert exc_info.value.status_code == 400
    assert exc_info.value.detail == "No filename provided"
    _assert_nothing_was_saved(env)


@pytest.mark.parametrize(
    ("filename", "payload", "content_type"),
    [
        ("fake.pdf", b"<html>not a pdf</html>", "application/pdf"),
        (
            "fake.docx",
            b"not a zip archive",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        ),
    ],
)
def test_marksheet_with_mismatched_magic_bytes_is_rejected_before_storage(
    env, filename, payload, content_type
):
    response = env["client"].post(
        "/api/upload/resume",
        files=[
            ("resume", ("resume.pdf", SMALL_PDF, "application/pdf")),
            ("marksheets", (filename, payload, content_type)),
        ],
    )

    assert response.status_code == 400, response.text
    assert API_MESSAGES["INVALID_FILE_CONTENT"] in response.json()["detail"]
    _assert_nothing_was_saved(env)


def test_marksheet_count_above_cap_is_rejected_before_storage(env):
    files = [("resume", ("resume.pdf", SMALL_PDF, "application/pdf"))]
    for i in range(MAX_MARKSHEETS_PER_UPLOAD + 1):
        files.append(("marksheets", (f"marksheet_{i}.pdf", SMALL_PDF, "application/pdf")))

    response = env["client"].post("/api/upload/resume", files=files)

    assert response.status_code == 400, response.text
    assert str(MAX_MARKSHEETS_PER_UPLOAD) in response.json()["detail"]
    _assert_nothing_was_saved(env)


def test_marksheet_count_at_cap_and_uppercase_extension_are_accepted(env):
    files = [("resume", ("resume.pdf", SMALL_PDF, "application/pdf"))]
    for i in range(MAX_MARKSHEETS_PER_UPLOAD):
        ext = "PDF" if i == 0 else "pdf"
        files.append(("marksheets", (f"MARKSHEET_{i}.{ext}", SMALL_PDF, "application/pdf")))

    response = env["client"].post("/api/upload/resume", files=files)

    assert response.status_code == 200, response.text
    assert response.json()["status"] == "ok"
    assert env["db"].scalar(select(func.count()).select_from(Upload)) == 1
    assert len(env["queued"]) == 1
