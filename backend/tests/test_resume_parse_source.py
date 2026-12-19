"""C17b: the parse input is explicit, and ``POST /parse`` is throttled.

Two defects shared one route:

1. ``RuleBasedParserService._find_resume_file()`` returned the first parseable
   directory entry. Nothing deletes an earlier upload, marksheets share the
   applicant directory, and directory order is alphabetical — so
   ``resume.pdf`` + ``resume_v2.pdf`` parsed the *stale* first file. The parser
   now follows the ``resume_file`` pointer ``uploads.store_upload()`` writes to
   ``metadata.json``, and only falls back to a directory listing (newest
   parseable file, marksheets excluded) for folders that predate the pointer.
2. ``POST /parse/{applicant_id}`` was not rate limited while ``/upload`` was
   (5 / 300 s), so an authenticated student could loop OCR-heavy sync parses.
   The 6th call in the window now answers 429.

The route tests drive the queued branch (``ASYNC_PARSE_ENABLED=true``) with the
worker patched, so the throttle is proven without running a parse: a 200 here
means the request reached dispatch, a 429 means it did not.
"""

from __future__ import annotations

import json
import os
import sys
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

import app.embedding_tasks as embedding_tasks  # noqa: E402
from app.auth import get_current_user  # noqa: E402
from app.config import settings  # noqa: E402
from app.db import Applicant, Base, User  # noqa: E402
from app.main import app, get_db  # noqa: E402
from app.resume.parse_service import ResumeParserService  # noqa: E402
from app.routers import resume as resume_router  # noqa: E402
from app.routers.deps import rate_limiting_storage  # noqa: E402

STUDENT_ID = 1
APPLICANT_KEY = "app_parse_input"
STALE_RESUME = "Anita Stale\nanita.stale@example.com\n\nSKILLS\nPython, SQL\n"
CURRENT_RESUME = "Vikram Current\nvikram.current@example.com\n\nSKILLS\nPython, SQL\n"

engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


# ---------------------------------------------------------------- file pointer


def test_the_metadata_pointer_wins_over_a_stale_file(tmp_path):
    """The upload's own pointer decides, even when the stale file is newer."""
    stale = tmp_path / "resume.txt"
    current = tmp_path / "resume_v2.txt"
    stale.write_text(STALE_RESUME, encoding="utf-8")
    current.write_text(CURRENT_RESUME, encoding="utf-8")
    (tmp_path / "metadata.json").write_text(
        json.dumps({"resume_file": str(current)}), encoding="utf-8"
    )
    # The stale upload is the newest file on disk, so mtime alone would pick it.
    future = time.time() + 60
    os.utime(stale, (future, future))

    parser = ResumeParserService()
    assert Path(parser._find_resume_file(tmp_path)).name == "resume_v2.txt"

    result = parser.run_parse(str(tmp_path), "app_pointer")

    assert "no_resume_file" not in result["flags"]
    assert result["normalized"]["personal"]["name"] == "Vikram Current"


def test_the_legacy_fallback_takes_the_newest_file_and_skips_marksheets(tmp_path):
    """Pre-metadata folders still parse, but deterministically and never a marksheet."""
    now = time.time()
    stale = tmp_path / "a_old_resume.txt"
    current = tmp_path / "z_current_resume.txt"
    marksheet = tmp_path / "10th_marksheet.txt"
    stale.write_text(STALE_RESUME, encoding="utf-8")
    current.write_text(CURRENT_RESUME, encoding="utf-8")
    marksheet.write_text("Board marksheet\nCOBOL, Fortran\n", encoding="utf-8")
    os.utime(stale, (now - 120, now - 120))
    os.utime(current, (now, now))
    os.utime(marksheet, (now + 60, now + 60))  # newest, and alphabetically first

    parser = ResumeParserService()
    chosen = parser._find_resume_file(tmp_path)

    assert Path(chosen).name == "z_current_resume.txt"
    assert "Anita Stale" not in Path(chosen).read_text(encoding="utf-8")


# ---------------------------------------------------------------- rate limit


@pytest.fixture()
def parse_env(monkeypatch, tmp_path):
    """Private engine + storage root; the parse is queued, never executed."""
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()
    db.add(
        User(
            id=STUDENT_ID,
            email="parse@example.com",
            password_hash="x",
            role="student",
            name="Parse Student",
            is_active=True,
            is_verified=True,
        )
    )
    applicant = Applicant(
        user_id=STUDENT_ID, applicant_id=APPLICANT_KEY, display_name="Parse Student"
    )
    db.add(applicant)
    db.commit()
    db.refresh(applicant)

    data_root = tmp_path / "data"
    applicant_dir = data_root / "resumes" / APPLICANT_KEY
    applicant_dir.mkdir(parents=True)
    (applicant_dir / "resume.txt").write_text(CURRENT_RESUME, encoding="utf-8")

    monkeypatch.setattr(settings, "STORAGE_BACKEND", "local")
    monkeypatch.setattr(settings, "FILE_STORAGE_PATH", str(data_root))
    monkeypatch.setattr(settings, "ASYNC_PARSE_ENABLED", True)
    monkeypatch.setattr(resume_router, "DATA_ROOT", data_root)

    queued: list[str] = []
    monkeypatch.setattr(
        embedding_tasks,
        "parse_resume_task",
        lambda applicant_id, _dir: queued.append(applicant_id) or {"ok": True},
    )

    def override_db():
        yield db

    def override_user():
        return db.scalars(select(User).where(User.id == STUDENT_ID)).first()

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user
    rate_limiting_storage.clear()
    client = TestClient(app)
    try:
        yield {"client": client, "queued": queued, "applicant_id": APPLICANT_KEY}
    finally:
        app.dependency_overrides.clear()
        rate_limiting_storage.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)


def test_parse_of_an_unknown_applicant_is_404_not_403(parse_env):
    """A missing row is not an ownership denial (previously authorize() answered 403)."""
    response = parse_env["client"].post("/parse/app_that_does_not_exist")
    assert response.status_code == 404, response.text
    assert response.json()["detail"] == "Applicant not found"
    assert parse_env["queued"] == []


def test_parse_is_throttled_to_five_requests_per_window(parse_env):
    client = parse_env["client"]
    url = f"/parse/{parse_env['applicant_id']}"

    for _ in range(5):
        response = client.post(url)
        assert response.status_code == 200, response.text
        assert response.json()["status"] == "queued"

    sixth = client.post(url)

    assert sixth.status_code == 429
    assert "Rate limit exceeded" in sixth.json()["detail"]
    # The refused request never reached dispatch.
    assert len(parse_env["queued"]) == 5
