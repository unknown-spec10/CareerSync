"""The applicant storage layout has one owner, and the profile serves live confidences.

``routers/resume.py`` used to re-derive ``DATA_ROOT/resumes/<applicant_id>`` and the legacy
``DATA_ROOT/<applicant_id>`` path itself. That resolution now lives in
``resume.uploads.resolve_applicant_dir``; these tests pin the order (canonical directory,
then legacy) and that the parse route actually calls it.

The second half pins ``GET /api/applicant/{applicant_id}`` to ``per_section_confidence`` —
the column the parse pipeline writes — instead of the never-written
``llm_parsed_records.field_confidences``.

Private in-memory engine; the route coroutine is awaited directly (no app startup, no
``SessionLocal``).
"""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool
from starlette.requests import Request

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app import embedding_tasks  # noqa: E402
from app.config import settings  # noqa: E402
from app.db import Applicant, Base, LLMParsedRecord, User  # noqa: E402
from app.resume import uploads  # noqa: E402
from app.routers import resume as resume_router  # noqa: E402

STUDENT_ID = 1
APPLICANT_KEY = "app_layouttest"
SECTION_SCORES = {"skills": 0.55, "experience": 0.91, "overall": 0.62}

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
            email="layout@example.com",
            password_hash="x",
            role="student",
            name="Layout Student",
            is_active=True,
            is_verified=True,
        )
    )
    applicant = Applicant(
        user_id=STUDENT_ID, applicant_id=APPLICANT_KEY, display_name="Layout Student"
    )
    db.add(applicant)
    db.commit()
    db.refresh(applicant)

    monkeypatch.setattr(settings, "STORAGE_BACKEND", "local")
    monkeypatch.setattr(settings, "ASYNC_PARSE_ENABLED", False)
    monkeypatch.setattr(resume_router, "DATA_ROOT", tmp_path)
    try:
        yield {
            "db": db,
            "applicant": applicant,
            "root": tmp_path,
            "user": db.query(User).filter(User.id == STUDENT_ID).one(),
        }
    finally:
        db.close()
        Base.metadata.drop_all(bind=engine)


def _parse_request(applicant_id: str) -> Request:
    path = f"/parse/{applicant_id}"
    return Request(
        {
            "type": "http",
            "http_version": "1.1",
            "method": "POST",
            "scheme": "http",
            "path": path,
            "raw_path": path.encode(),
            "query_string": b"",
            "root_path": "",
            "headers": [],
            "client": ("127.0.0.1", 12345),
            "server": ("testserver", 80),
        }
    )


def test_canonical_directory_wins_over_the_legacy_one(env):
    canonical = env["root"] / "resumes" / APPLICANT_KEY
    legacy = env["root"] / APPLICANT_KEY
    canonical.mkdir(parents=True)
    legacy.mkdir()

    assert uploads.resolve_applicant_dir(APPLICANT_KEY, env["root"]) == str(canonical)


def test_legacy_directory_is_still_found(env):
    legacy = env["root"] / APPLICANT_KEY
    legacy.mkdir()

    assert uploads.resolve_applicant_dir(APPLICANT_KEY, env["root"]) == str(legacy)


def test_a_missing_directory_raises_a_domain_error_not_an_http_code(env):
    with pytest.raises(uploads.ApplicantStorageMissing) as excinfo:
        uploads.resolve_applicant_dir(APPLICANT_KEY, env["root"])

    assert excinfo.value.applicant_id == APPLICANT_KEY
    assert not hasattr(excinfo.value, "status_code")


def test_parse_route_maps_missing_storage_to_its_historical_404(env):
    with pytest.raises(HTTPException) as excinfo:
        asyncio.run(
            resume_router.parse_applicant(
                APPLICANT_KEY,
                request=_parse_request(APPLICANT_KEY),
                background_tasks=None,
                sync=True,
                db=env["db"],
                current_user=env["user"],
            )
        )

    assert excinfo.value.status_code == 404
    assert excinfo.value.detail == "applicant_id not found"


def test_gcs_resolution_lists_the_prefix_instead_of_a_local_path(env, monkeypatch):
    calls = []

    class _Storage:
        def __init__(self, files):
            self._files = files

        def list_files(self, prefix):
            calls.append(prefix)
            return self._files

    monkeypatch.setattr(settings, "STORAGE_BACKEND", "gcs")
    monkeypatch.setattr(uploads.storage, "get_storage_client", lambda: _Storage(["a.pdf"]))

    assert uploads.resolve_applicant_dir(APPLICANT_KEY, env["root"]) == f"resumes/{APPLICANT_KEY}"
    assert calls == [f"resumes/{APPLICANT_KEY}/"]

    monkeypatch.setattr(uploads.storage, "get_storage_client", lambda: _Storage([]))
    with pytest.raises(uploads.ApplicantStorageMissing):
        uploads.resolve_applicant_dir(APPLICANT_KEY, env["root"])


def test_parse_route_hands_the_resolved_legacy_layout_to_the_pipeline(env, monkeypatch):
    legacy = env["root"] / APPLICANT_KEY
    legacy.mkdir()
    seen = []

    def fake_parse(applicant_id: str, applicant_dir: str):
        seen.append((applicant_id, applicant_dir))
        return {"ok": False, "reason": "canned", "applicant_id": applicant_id}

    monkeypatch.setattr(embedding_tasks, "parse_resume_task", fake_parse)

    response = asyncio.run(
        resume_router.parse_applicant(
            APPLICANT_KEY,
            request=_parse_request(APPLICANT_KEY),
            background_tasks=None,
            sync=True,
            db=env["db"],
            current_user=env["user"],
        )
    )

    assert response.status_code == 200
    assert seen == [(APPLICANT_KEY, str(legacy))]


def test_profile_serves_the_column_the_pipeline_writes(env):
    db = env["db"]
    db.add(
        LLMParsedRecord(
            applicant_id=env["applicant"].id,
            raw_llm_output={"canned": True},
            normalized={"skills": []},
            per_section_confidence=SECTION_SCORES,
        )
    )
    db.commit()

    body = asyncio.run(
        resume_router.get_applicant_details(APPLICANT_KEY, db=db, current_user=env["user"])
    )

    assert body["per_section_confidence"] == SECTION_SCORES
    assert "field_confidences" not in body
