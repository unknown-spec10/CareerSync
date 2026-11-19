"""The upload lifecycle behind ``POST /api/upload/resume``.

``routers/resume.py::upload_resume`` used to carry the whole lifecycle inline: storage
writes, sha256, duplicate policy, applicant/upload upsert, credit bootstrap and parse
dispatch. Those paths were never exercised directly — the duplicate policy in particular
had one regression test at the ORM level (``test_uploads_dedup.py``) but nothing drove the
route. This file drives the extracted ``resume.uploads.store_upload`` through the route:

* an accepted duplicate (same applicant, same bytes) answers ``duplicate`` and writes no
  second ``uploads`` row;
* the same bytes from a *different* applicant are stored (the P0-2 cross-account fix);
* a marksheet upload stores both files.

Private in-memory engine, dependency overrides, and a temp storage root: no
``SessionLocal``, no ``with TestClient(...)`` (which fires app startup), and nothing
written into the repository.
"""
from __future__ import annotations

import hashlib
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
from app.db import Applicant, Base, LLMParsedRecord, Upload, User  # noqa: E402
from app.main import app, get_current_user_optional, get_db  # noqa: E402
from app.resume import uploads  # noqa: E402
from app.routers.deps import rate_limiting_storage  # noqa: E402

STUDENT_A = 1
STUDENT_B = 2
PDF_BYTES = b"%PDF-1.4\n% local test fixture\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n"
MARKSHEET_BYTES = b"%PDF-1.4\n% marksheet fixture\n1 0 obj\n<<>>\nendobj\n%%EOF\n"
PDF_HASH = hashlib.sha256(PDF_BYTES).hexdigest()

engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


@pytest.fixture()
def env(monkeypatch, tmp_path):
    """Private engine + storage root; the logged-in student is switched per test."""
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()
    for user_id, email in ((STUDENT_A, "a@example.com"), (STUDENT_B, "b@example.com")):
        db.add(User(
            id=user_id, email=email, password_hash="x", role="student",
            name=f"Student {user_id}", is_active=True, is_verified=True,
        ))
    db.commit()

    storage_root = tmp_path / "raw_files"
    monkeypatch.setattr(settings, "STORAGE_BACKEND", "local")
    monkeypatch.setattr(settings, "FILE_STORAGE_PATH", str(storage_root))
    monkeypatch.setattr(settings, "ASYNC_PARSE_ENABLED", False)
    monkeypatch.setattr(
        storage_module, "get_storage_client", lambda: LocalFileStorage(str(storage_root))
    )
    # The route hands its DATA_ROOT to the service; point it at the temp root too so the
    # stored paths and the bytes on disk agree.
    monkeypatch.setattr(resume_router, "DATA_ROOT", storage_root)

    state = {"user_id": STUDENT_A}

    def override_db():
        yield db

    def override_user():
        return db.query(User).filter(User.id == state["user_id"]).first()

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user
    app.dependency_overrides[get_current_user_optional] = override_user
    rate_limiting_storage.clear()
    client = TestClient(app)
    try:
        yield {"client": client, "db": db, "state": state, "storage_root": storage_root}
    finally:
        app.dependency_overrides.clear()
        rate_limiting_storage.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)


def _as(env, user_id: int) -> None:
    env["state"]["user_id"] = user_id


def _upload(env, marksheets=None):
    # A list of (field, file) pairs, so the repeated ``marksheets`` key arrives as
    # multiple multipart parts (a dict value would be JSON-encoded by httpx).
    files = [("resume", ("cv.pdf", PDF_BYTES, "application/pdf"))]
    for name, content in marksheets or []:
        files.append(("marksheets", (name, content, "application/pdf")))
    return env["client"].post("/api/upload/resume", files=files)


def _applicant_dir(env, applicant_id: str) -> Path:
    return env["storage_root"] / "resumes" / applicant_id


def test_an_accepted_duplicate_answers_duplicate_and_writes_no_second_row(env):
    _as(env, STUDENT_A)
    first = _upload(env)
    assert first.status_code == 200, first.text
    body = first.json()
    assert body["status"] == "ok"
    assert body["resume_hash"] == PDF_HASH

    db = env["db"]
    applicant = db.query(Applicant).filter_by(applicant_id=body["applicant_id"]).one()
    db.add(LLMParsedRecord(
        applicant_id=applicant.id,
        raw_llm_output={"canned": True},
        normalized={"skills": []},
        parse_status="accepted",
    ))
    db.commit()

    second = _upload(env)
    assert second.status_code == 200, second.text
    duplicate = second.json()
    assert duplicate["status"] == "duplicate"
    assert duplicate["message"] == "This resume has already been uploaded"
    assert duplicate["applicant_id"] == body["applicant_id"]
    assert duplicate["db_id"] == body["db_id"]
    assert duplicate["resume_hash"] == PDF_HASH
    assert duplicate["existing_created_at"]

    db.expire_all()
    assert (
        db.query(Upload).filter(Upload.applicant_id == applicant.id).count() == 1
    ), "a duplicate must not create a second uploads row"


def test_the_same_bytes_from_a_different_applicant_are_stored(env):
    """P0-2: identical bytes are not a duplicate of another account's upload."""
    _as(env, STUDENT_A)
    first = _upload(env)
    assert first.status_code == 200, first.text
    first_body = first.json()

    _as(env, STUDENT_B)
    second = _upload(env)
    assert second.status_code == 200, second.text
    second_body = second.json()
    assert second_body["status"] == "ok", second_body
    assert second_body["applicant_id"] != first_body["applicant_id"]
    assert second_body["db_id"] != first_body["db_id"]

    db = env["db"]
    rows = db.query(Upload).filter(Upload.file_hash == PDF_HASH).all()
    assert len(rows) == 2
    assert {row.applicant_id for row in rows} == {
        first_body["db_id"], second_body["db_id"],
    }

    second_applicant = db.query(Applicant).filter(Applicant.id == second_body["db_id"]).one()
    assert second_applicant.user_id == STUDENT_B

    # Both copies exist on disk, one per applicant directory.
    for applicant_id in (first_body["applicant_id"], second_body["applicant_id"]):
        stored = _applicant_dir(env, applicant_id) / "cv.pdf"
        assert stored.is_file()
        assert stored.read_bytes() == PDF_BYTES


def test_a_marksheet_upload_stores_both_files(env):
    _as(env, STUDENT_A)
    response = _upload(env, marksheets=[("marksheet.pdf", MARKSHEET_BYTES)])
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["status"] == "ok"

    directory = _applicant_dir(env, body["applicant_id"])
    assert (directory / "cv.pdf").read_bytes() == PDF_BYTES
    assert (directory / "marksheet.pdf").read_bytes() == MARKSHEET_BYTES
    # The marksheet rides along with the resume; only the resume is an uploads row.
    assert env["db"].query(Upload).filter(Upload.applicant_id == body["db_id"]).count() == 1


def test_a_storage_failure_maps_to_the_historical_500(env, monkeypatch):
    """The service raises UploadError; the route must turn it into the same 500 body."""

    class _BrokenStorage:
        def upload_fileobj(self, *_args, **_kwargs):
            raise OSError("disk full")

    monkeypatch.setattr(storage_module, "get_storage_client", lambda: _BrokenStorage())

    response = _upload(env)
    assert response.status_code == 500
    assert response.json()["detail"] == "Failed to save uploaded file"


# ---------------------------------------------------------------------------
# The parsing steps ``_upsert_applicant`` is composed from are pure functions, so
# their edge cases are pinned here directly: no route, no session, no storage root.
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "location, expected",
    [
        ("Pune, Maharashtra", ("Pune", "Maharashtra")),
        ("Pune", ("Pune", None)),                                # no comma: city only
        ("  Pune  ,   Maharashtra  ", ("Pune", "Maharashtra")),  # extra whitespace
        ("Pune, Maharashtra, India", ("Pune", "Maharashtra")),   # third part ignored
        ("Pune,", ("Pune", "")),
        (", Maharashtra", ("", "Maharashtra")),
        ("", ("", None)),                                        # empty string
        ("   ", ("", None)),
        (None, ("", None)),                                      # omitted location
        (123, (None, None)),                                     # non-string: ignored
    ],
)
def test_location_fields_splits_a_city_and_state(location, expected):
    # An empty or omitted location keeps the historical empty-string city (see
    # ``_contact_fields``): this stays a pure refactor, values included.
    assert uploads._location_fields(location) == expected


@pytest.mark.parametrize(
    "preferences, expected",
    [
        (None, None),
        ("", None),
        ("Pune, Mumbai", ["Pune", "Mumbai"]),
        ("  Pune ,, Mumbai ", ["Pune", "Mumbai"]),
        ('["Pune", "Remote"]', ["Pune", "Remote"]),
        (42, None),  # non-string: ignored
    ],
)
def test_preferred_locations_accepts_json_or_a_csv_string(preferences, expected):
    assert uploads._preferred_locations(preferences) == expected


def test_contact_fields_composes_the_parsed_columns():
    assert uploads._contact_fields("Bengaluru, Karnataka", "Remote") == {
        "location_city": "Bengaluru",
        "location_state": "Karnataka",
        "preferred_locations": ["Remote"],
    }


def test_contact_fields_defaults_to_no_contact_information():
    # ``location_city`` keeps the historical "" for an upload with no location; the
    # applicant column is nullable, so this is the value existing rows already hold.
    assert uploads._contact_fields() == {
        "location_city": "",
        "location_state": None,
        "preferred_locations": None,
    }
