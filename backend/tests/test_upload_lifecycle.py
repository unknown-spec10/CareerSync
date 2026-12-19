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

import asyncio
import hashlib
import io
import json
import sys
import threading
import time
import zipfile
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, select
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
        db.add(
            User(
                id=user_id,
                email=email,
                password_hash="x",
                role="student",
                name=f"Student {user_id}",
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
    # The route hands its DATA_ROOT to the service; point it at the temp root too so the
    # stored paths and the bytes on disk agree.
    monkeypatch.setattr(resume_router, "DATA_ROOT", storage_root)

    state = {"user_id": STUDENT_A}

    def override_db():
        yield db

    def override_user():
        return db.scalars(select(User).where(User.id == state["user_id"])).first()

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
    applicant = db.scalars(select(Applicant).filter_by(applicant_id=body["applicant_id"])).one()
    db.add(
        LLMParsedRecord(
            applicant_id=applicant.id,
            raw_llm_output={"canned": True},
            normalized={"skills": []},
            parse_status="accepted",
        )
    )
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
        db.scalar(
            select(func.count()).select_from(Upload).where(Upload.applicant_id == applicant.id)
        )
        == 1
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
    rows = db.scalars(select(Upload).where(Upload.file_hash == PDF_HASH)).all()
    assert len(rows) == 2
    assert {row.applicant_id for row in rows} == {
        first_body["db_id"],
        second_body["db_id"],
    }

    second_applicant = db.scalars(
        select(Applicant).where(Applicant.id == second_body["db_id"])
    ).one()
    assert second_applicant.user_id == STUDENT_B

    # Both copies exist on disk, one per applicant directory.
    for applicant_id in (first_body["applicant_id"], second_body["applicant_id"]):
        stored = _applicant_dir(env, applicant_id) / "cv.pdf"
        assert stored.is_file()
        assert stored.read_bytes() == PDF_BYTES


def test_lost_first_upload_race_reuses_the_winning_applicant(env, monkeypatch):
    """Two first uploads for one user: the unique-index loser must not 500."""
    db = env["db"]
    winner = Applicant(user_id=STUDENT_A, applicant_id="app_" + "9" * 32, display_name="Winner")
    real_write = uploads._write_applicant

    def rival_commits_then_loser_collides(**kwargs):
        db.add(winner)
        db.commit()
        db.refresh(winner)
        return real_write(**kwargs)  # flush hits uq_applicants_user_id

    monkeypatch.setattr(uploads, "_write_applicant", rival_commits_then_loser_collides)
    files = uploads._StoredFiles(
        file_name="cv.pdf",
        storage_path="resumes/race/cv.pdf",
        resume_hash="b" * 64,
    )
    applicant, upload, _superseded = uploads._upsert_applicant(
        db=db,
        user_id=STUDENT_A,
        applicant_id="app_" + "8" * 32,
        existing_applicant=None,
        files=files,
        location=None,
        preferences=None,
    )

    assert applicant.id == winner.id
    assert upload.applicant_id == winner.id
    assert db.scalar(select(func.count()).select_from(Applicant).filter_by(user_id=STUDENT_A)) == 1


def test_repeated_pending_review_parses_update_one_review_row(env):
    """A retry of a NEEDS_REVIEW parse must not pile up stale review rows."""
    from app.config import PARSE_STATUS_PENDING_REVIEW
    from app.db import HumanReview

    db = env["db"]
    _as(env, STUDENT_A)
    first = _upload(env)
    assert first.status_code == 200, first.text
    applicant = db.scalars(
        select(Applicant).filter_by(applicant_id=first.json()["applicant_id"])
    ).one()

    def pending_result(skills_score):
        return {
            "normalized": {"skills": [{"name": "Python"}]},
            "parse_status": PARSE_STATUS_PENDING_REVIEW,
            "needs_review": True,
            "per_section_confidence": {"overall": 0.4, "skills": skills_score},
        }

    uploads.persist_parse_result(applicant, pending_result(0.55), db)
    uploads.persist_parse_result(applicant, pending_result(0.35), db)

    rows = db.scalars(select(HumanReview).where(HumanReview.applicant_id == applicant.id)).all()
    assert len(rows) == 1, "one parse-confidence review per applicant, not one per parse"
    assert rows[0].field == "parse_confidence"
    assert json.loads(rows[0].original_value)["low_confidence_sections"] == {"skills": 0.35}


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
    assert (
        env["db"].scalar(
            select(func.count()).select_from(Upload).where(Upload.applicant_id == body["db_id"])
        )
        == 1
    )


def test_a_failed_reupload_restores_the_prior_resume_metadata_and_marksheet(env, monkeypatch):
    """Compensation must not delete the live resume.

    A same-filename re-upload overwrites ``cv.pdf``, ``marksheet.pdf`` and
    ``metadata.json`` in place before the DB write; when that write fails, the
    restored prior bytes are what the previous uploads row still references.
    Deleting them (the old compensation) stranded the row on a missing object.
    """
    _as(env, STUDENT_A)
    first = _upload(env, marksheets=[("marksheet.pdf", MARKSHEET_BYTES)])
    assert first.status_code == 200, first.text
    directory = _applicant_dir(env, first.json()["applicant_id"])
    assert (directory / "metadata.json").exists()

    def _db_failure(**_kwargs):
        raise uploads.UploadError(500, "Upload could not be saved. Please try again.")

    monkeypatch.setattr(uploads, "_upsert_applicant", _db_failure)
    replacement_pdf = b"%PDF-1.4\n% replacement attempt\n%%EOF\n"
    replacement_marksheet = b"%PDF-1.4\n% replacement marksheet\n%%EOF\n"
    second = env["client"].post(
        "/api/upload/resume",
        files=[
            ("resume", ("cv.pdf", replacement_pdf, "application/pdf")),
            ("marksheets", ("marksheet.pdf", replacement_marksheet, "application/pdf")),
        ],
    )
    assert second.status_code == 500, second.text

    assert (directory / "cv.pdf").read_bytes() == PDF_BYTES
    assert (directory / "marksheet.pdf").read_bytes() == MARKSHEET_BYTES
    metadata = json.loads((directory / "metadata.json").read_text(encoding="utf-8"))
    assert metadata["resume_hash"] == PDF_HASH
    assert env["db"].scalar(select(func.count()).select_from(Upload)) == 1


def test_a_storage_failure_maps_to_the_historical_500(env, monkeypatch):
    """The service raises UploadError; the route must turn it into the same 500 body."""

    class _BrokenStorage:
        def upload_fileobj(self, *_args, **_kwargs):
            raise OSError("disk full")

    monkeypatch.setattr(storage_module, "get_storage_client", lambda: _BrokenStorage())

    response = _upload(env)
    assert response.status_code == 500
    assert response.json()["detail"] == "Failed to save uploaded file"


def test_the_hash_and_the_storage_write_run_off_the_event_loop(monkeypatch, tmp_path):
    """The sha256 + storage write are blocking bytes I/O and must not stall the loop.

    ``_store_files`` used to hash a max-size resume and write it to storage inline in
    the async route: ~15 ms on this workstation, all of it with the event loop parked.
    The hash, the write, and the duplicate check now run in worker threads.

    The hasher and the storage client sleep, so a loop that is blocked scores zero
    ticks no matter how fast or slow the machine is; a free loop ticks steadily. The
    thread ids prove *where* each step ran, and the recorded bytes prove the hash still
    covers exactly what was stored.
    """
    loop_thread = threading.get_ident()
    payload = b"%PDF-1.4\n" + b"x" * (1024 * 1024)
    hash_threads: list[int] = []
    storage_threads: list[int] = []
    duplicate_threads: list[int] = []
    writes: list[tuple[str, bytes]] = []

    class _SlowHasher:
        @staticmethod
        def sha256(data: bytes):
            time.sleep(0.2)
            hash_threads.append(threading.get_ident())
            return hashlib.sha256(data)  # the real module, not the patched attribute

    class _SlowStorage:
        def upload_fileobj(self, fileobj, remote_path, is_public=False):
            if not remote_path.endswith("cv.pdf"):
                return remote_path  # the small metadata sidecar is not what this pins
            time.sleep(0.2)
            storage_threads.append(threading.get_ident())
            writes.append((remote_path, fileobj.read()))
            return remote_path

    class _BytesUpload:
        filename = "cv.pdf"

        async def read(self):
            return payload

    monkeypatch.setattr(uploads, "hashlib", _SlowHasher)

    async def scenario():
        ticks = 0
        done = False

        async def ticker():
            nonlocal ticks
            while not done:
                await asyncio.sleep(0.002)
                if not done:
                    ticks += 1

        task = asyncio.create_task(ticker())
        try:
            stored, duplicate = await uploads._store_files(
                resume=_BytesUpload(),
                marksheets=None,
                applicant_id="app_loop_offload",
                data_root=tmp_path,
                jee_rank=None,
                location=None,
                preferences=None,
                storage_client=_SlowStorage(),
                resolve_duplicate=lambda resume_hash: (
                    duplicate_threads.append(threading.get_ident()) or None
                ),
            )
        finally:
            done = True
            await asyncio.gather(task, return_exceptions=True)
        return stored, duplicate, ticks

    stored, duplicate, ticks = asyncio.run(scenario())

    assert ticks >= 3, (
        f"the event loop only ran {ticks} tick(s) while 0.4 s of hash/store work ran: "
        "that work is still on the loop"
    )
    assert hash_threads and all(thread != loop_thread for thread in hash_threads), (
        "sha256 ran on the event-loop thread"
    )
    assert storage_threads and all(thread != loop_thread for thread in storage_threads), (
        "the storage write ran on the event-loop thread"
    )
    assert duplicate_threads and all(thread != loop_thread for thread in duplicate_threads), (
        "the duplicate check ran on the event-loop thread"
    )
    assert stored.resume_hash == hashlib.sha256(payload).hexdigest()
    assert writes == [("resumes/app_loop_offload/cv.pdf", payload)]
    assert duplicate is None


def test_the_marksheet_write_runs_off_the_event_loop(tmp_path):
    """A marksheet write is blocking storage I/O too, so it must not run on the loop.

    ``_store_marksheets`` used to call ``storage_client.upload_fileobj`` inline in the
    async upload route. The write now runs in a worker thread; only the file object and
    the storage client cross (no session, no ORM row). The slow client plus a ticker
    scores zero loop turns if the write is back on the loop.
    """
    loop_thread = threading.get_ident()
    write_threads: list[int] = []
    written: list[tuple[str, bytes]] = []

    class _SlowStorage:
        def upload_fileobj(self, fileobj, remote_path, is_public=False):
            time.sleep(0.2)
            write_threads.append(threading.get_ident())
            written.append((remote_path, fileobj.read()))
            return remote_path

    class _Marksheet:
        filename = "marksheet.pdf"

        def __init__(self):
            self.file = io.BytesIO(MARKSHEET_BYTES)

        async def seek(self, offset):
            self.file.seek(offset)

    async def scenario():
        ticks = 0
        done = False

        async def ticker():
            nonlocal ticks
            while not done:
                await asyncio.sleep(0.002)
                if not done:
                    ticks += 1

        task = asyncio.create_task(ticker())
        try:
            paths = await uploads._store_marksheets(
                marksheets=[_Marksheet()],
                applicant_id="app_marksheet_offload",
                data_root=tmp_path,
                storage_client=_SlowStorage(),
            )
        finally:
            done = True
            await asyncio.gather(task, return_exceptions=True)
        return paths, ticks

    paths, ticks = asyncio.run(scenario())

    assert ticks >= 3, (
        f"the event loop only ran {ticks} tick(s) while 0.2 s of marksheet storage "
        "work ran: that write is still on the loop"
    )
    assert write_threads and all(thread != loop_thread for thread in write_threads), (
        "the marksheet write ran on the event-loop thread"
    )
    assert written == [("resumes/app_marksheet_offload/marksheet.pdf", MARKSHEET_BYTES)]
    assert paths == [str(tmp_path / "resumes" / "app_marksheet_offload" / "marksheet.pdf")]


# ---------------------------------------------------------------------------
# The parsing steps ``_upsert_applicant`` is composed from are pure functions, so
# their edge cases are pinned here directly: no route, no session, no storage root.
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "location, expected",
    [
        ("Pune, Maharashtra", ("Pune", "Maharashtra")),
        ("Pune", ("Pune", None)),  # no comma: city only
        ("  Pune  ,   Maharashtra  ", ("Pune", "Maharashtra")),  # extra whitespace
        ("Pune, Maharashtra, India", ("Pune", "Maharashtra")),  # third part ignored
        ("Pune,", ("Pune", "")),
        (", Maharashtra", ("", "Maharashtra")),
        ("", ("", None)),  # empty string
        ("   ", ("", None)),
        (None, ("", None)),  # omitted location
        (123, (None, None)),  # non-string: ignored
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


def _upload_named(env, name, content, content_type="application/octet-stream"):
    return env["client"].post(
        "/api/upload/resume",
        files=[("resume", (name, content, content_type))],
    )


def test_a_pdf_extension_without_pdf_bytes_is_rejected(env):
    """A renamed executable must not reach storage just because it is named .pdf."""
    _as(env, STUDENT_A)
    response = _upload_named(env, "cv.pdf", b"MZ\x90\x00 definitely not a pdf")
    assert response.status_code == 400, response.text
    assert "Invalid file content" in response.json()["detail"]
    assert list(env["storage_root"].rglob("*.pdf")) == []


def test_a_docx_zip_bomb_is_rejected_before_decompression(env, monkeypatch):
    monkeypatch.setattr(resume_router, "MAX_DOCX_UNCOMPRESSED_BYTES", 100)
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr(
            "word/document.xml",
            b"<w:document>" + (b"A" * 1000) + b"</w:document>",
        )
    response = _upload_named(
        env,
        "cv.docx",
        buffer.getvalue(),
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    )
    assert response.status_code == 400, response.text
    assert "expands" in response.json()["detail"]


def test_a_structurally_valid_docx_is_accepted(env):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr(
            "word/document.xml",
            b"<w:document><w:body><w:p><w:r><w:t>Python</w:t></w:r></w:p></w:body></w:document>",
        )
    response = _upload_named(
        env,
        "cv.docx",
        buffer.getvalue(),
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    )
    assert response.status_code == 200, response.text
    assert response.json()["status"] == "ok"


def test_txt_must_be_valid_utf8(env):
    _as(env, STUDENT_A)
    response = _upload_named(env, "cv.txt", b"\xff\xfeA")
    assert response.status_code == 400, response.text
    assert "UTF-8" in response.json()["detail"]


def test_reupload_with_a_new_filename_retains_prior_object_in_library(env):
    _as(env, STUDENT_A)
    first = _upload_named(env, "old.pdf", PDF_BYTES)
    assert first.status_code == 200, first.text
    applicant_id = first.json()["applicant_id"]

    second = _upload_named(env, "new.pdf", PDF_BYTES + b" ")
    assert second.status_code == 200, second.text
    assert second.json()["applicant_id"] == applicant_id

    directory = env["storage_root"] / "resumes" / applicant_id
    assert (directory / "old.pdf").exists(), "prior resume object must be retained in library"
    assert (directory / "new.pdf").exists()


def test_store_upload_offloads_prior_upload_and_short_circuits_duplicate(env, monkeypatch):
    """store_upload must run _prior_upload on a worker thread and skip marksheets/metadata on duplicate."""
    _as(env, STUDENT_A)
    first = _upload(env)
    assert first.status_code == 200, first.text
    first_body = first.json()

    db = env["db"]
    applicant = db.scalars(
        select(Applicant).filter_by(applicant_id=first_body["applicant_id"])
    ).one()
    db.add(
        LLMParsedRecord(
            applicant_id=applicant.id,
            raw_llm_output={"canned": True},
            normalized={"skills": []},
            parse_status="accepted",
        )
    )
    db.commit()

    loop_thread = threading.get_ident()
    prior_threads: list[int] = []
    real_prior_upload = uploads._prior_upload

    def slow_prior_upload(session, app_row, resume_hash):
        time.sleep(0.15)
        prior_threads.append(threading.get_ident())
        return real_prior_upload(session, app_row, resume_hash)

    marksheets_called = False
    metadata_called = False

    async def fail_marksheets(*args, **kwargs):
        nonlocal marksheets_called
        marksheets_called = True
        raise AssertionError("_store_marksheets must not run for an accepted duplicate")

    def fail_metadata(*args, **kwargs):
        nonlocal metadata_called
        metadata_called = True
        raise AssertionError("_store_metadata must not run for an accepted duplicate")

    monkeypatch.setattr(uploads, "_prior_upload", slow_prior_upload)
    monkeypatch.setattr(uploads, "_store_marksheets", fail_marksheets)
    monkeypatch.setattr(uploads, "_store_metadata", fail_metadata)

    class _MemoryUpload:
        def __init__(self, filename: str, payload: bytes):
            self.filename = filename
            self._payload = payload

        async def read(self):
            return self._payload

    async def scenario():
        ticks = 0
        done = False

        async def ticker():
            nonlocal ticks
            while not done:
                await asyncio.sleep(0.005)
                if not done:
                    ticks += 1

        task = asyncio.create_task(ticker())
        try:
            stored = await uploads.store_upload(
                db=db,
                user_id=STUDENT_A,
                resume=_MemoryUpload("cv.pdf", PDF_BYTES),
                marksheets=[_MemoryUpload("marksheet.pdf", MARKSHEET_BYTES)],
                data_root=env["storage_root"],
            )
        finally:
            done = True
            await asyncio.gather(task, return_exceptions=True)
        return stored, ticks

    stored, ticks = asyncio.run(scenario())

    assert stored.duplicate is True
    assert stored.applicant.applicant_id == first_body["applicant_id"]
    assert stored.resume_hash == PDF_HASH
    assert prior_threads and all(tid != loop_thread for tid in prior_threads), (
        "_prior_upload ran on the event-loop thread"
    )
    assert ticks >= 5, f"event loop stalled during _prior_upload (only {ticks} ticks)"
    assert not marksheets_called
    assert not metadata_called


def test_reupload_without_location_or_preferences_preserves_saved_values(env):
    """Omitting location/preferences on re-upload must never clear saved profile values."""
    _as(env, STUDENT_A)
    first = env["client"].post(
        "/api/upload/resume",
        files=[("resume", ("v1.pdf", PDF_BYTES, "application/pdf"))],
        data={"location": "Bengaluru, Karnataka", "preferences": '["Bengaluru", "Pune"]'},
    )
    assert first.status_code == 200, first.text
    applicant_id = first.json()["applicant_id"]

    # Re-upload a new resume without location or preferences (e.g. from My Profile).
    second = env["client"].post(
        "/api/upload/resume",
        files=[("resume", ("v2.pdf", PDF_BYTES + b" ", "application/pdf"))],
    )
    assert second.status_code == 200, second.text
    assert second.json()["applicant_id"] == applicant_id

    db = env["db"]
    db.expire_all()
    applicant = db.scalars(select(Applicant).filter_by(applicant_id=applicant_id)).one()
    assert applicant.location_city == "Bengaluru"
    assert applicant.location_state == "Karnataka"
    assert applicant.preferred_locations == ["Bengaluru", "Pune"]


def test_reupload_with_new_location_updates_only_location_and_keeps_preferences(env):
    """Providing a new location updates location_city/state while keeping preferred_locations."""
    _as(env, STUDENT_A)
    first = env["client"].post(
        "/api/upload/resume",
        files=[("resume", ("v1.pdf", PDF_BYTES, "application/pdf"))],
        data={"location": "Bengaluru, Karnataka", "preferences": '["Bengaluru", "Remote"]'},
    )
    assert first.status_code == 200, first.text
    applicant_id = first.json()["applicant_id"]

    second = env["client"].post(
        "/api/upload/resume",
        files=[("resume", ("v2.pdf", PDF_BYTES + b" ", "application/pdf"))],
        data={"location": "Hyderabad, Telangana"},
    )
    assert second.status_code == 200, second.text

    db = env["db"]
    db.expire_all()
    applicant = db.scalars(select(Applicant).filter_by(applicant_id=applicant_id)).one()
    assert applicant.location_city == "Hyderabad"
    assert applicant.location_state == "Telangana"
    assert applicant.preferred_locations == ["Bengaluru", "Remote"]


def test_persist_parse_result_without_location_preserves_saved_location_and_preferences(env):
    """Parsing a resume with no location must keep saved location and preferred_locations."""
    _as(env, STUDENT_A)
    first = env["client"].post(
        "/api/upload/resume",
        files=[("resume", ("v1.pdf", PDF_BYTES, "application/pdf"))],
        data={"location": "Bengaluru, Karnataka", "preferences": '["Bengaluru", "Pune"]'},
    )
    assert first.status_code == 200, first.text
    db = env["db"]
    applicant = db.scalars(
        select(Applicant).filter_by(applicant_id=first.json()["applicant_id"])
    ).one()

    uploads.persist_parse_result(
        applicant,
        {
            "normalized": {
                "personal": {"name": "Priya Sharma", "location": "   "},
                "skills": ["Python"],
            },
            "parse_status": "accepted",
            "needs_review": False,
        },
        db,
    )

    db.expire_all()
    applicant = db.scalars(select(Applicant).filter_by(id=applicant.id)).one()
    assert applicant.display_name == "Priya Sharma"
    assert applicant.location_city == "Bengaluru"
    assert applicant.location_state == "Karnataka"
    assert applicant.preferred_locations == ["Bengaluru", "Pune"]


def test_reupload_marks_parse_processing_before_returning_and_exposes_parse_updated_at(env):
    """Re-upload flips existing LLMParsedRecord to processing while keeping prior normalized data."""
    _as(env, STUDENT_A)
    first = _upload_named(env, "v1.pdf", PDF_BYTES)
    assert first.status_code == 200, first.text
    db = env["db"]
    applicant = db.scalars(
        select(Applicant).filter_by(applicant_id=first.json()["applicant_id"])
    ).one()

    uploads.persist_parse_result(
        applicant,
        {
            "normalized": {"summary": "Prior summary", "skills": ["Python"]},
            "parse_status": "accepted",
            "needs_review": False,
        },
        db,
    )

    before_profile = env["client"].get("/api/student/profile")
    assert before_profile.status_code == 200
    before_body = before_profile.json()
    assert before_body["parse_status"] == "accepted"
    assert before_body["parse_updated_at"] is not None

    # Re-upload new bytes with sync_profile=true: parse_status must immediately be 'processing' while summary stays.
    second = env["client"].post(
        "/api/upload/resume",
        files={"resume": ("v2.pdf", PDF_BYTES + b" updated", "application/pdf")},
        data={"sync_profile": "true"},
    )
    assert second.status_code == 200, second.text
    assert second.json()["profile_synced"] is True

    during_profile = env["client"].get("/api/student/profile")
    assert during_profile.status_code == 200
    during_body = during_profile.json()
    assert during_body["parse_status"] == "processing"
    assert during_body["parse_updated_at"] is not None
    assert during_body["summary"] == "Prior summary"


def test_async_upload_creates_processing_record_and_dispatches_one_parse_task(env, monkeypatch):
    """When ASYNC_PARSE_ENABLED is true, upload marks processing and queues exactly one task."""
    import app.embedding_tasks as embedding_tasks

    queued: list[str] = []

    def fake_parse_task(applicant_id: str):
        queued.append(applicant_id)
        return {"ok": True, "applicant_id": applicant_id}

    monkeypatch.setattr(settings, "ASYNC_PARSE_ENABLED", True)
    monkeypatch.setattr(embedding_tasks, "parse_resume_task", fake_parse_task)

    _as(env, STUDENT_A)
    resp = _upload_named(env, "async.pdf", PDF_BYTES)
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["parse_task_id"] == body["applicant_id"]
    assert len(queued) == 1

    profile = env["client"].get("/api/student/profile")
    assert profile.status_code == 200
    profile_body = profile.json()
    assert profile_body["parse_status"] == "processing"
    assert profile_body["parse_updated_at"] is not None


def _multipart_form_properties(openapi_schema: dict, path: str) -> set[str]:
    schema = openapi_schema["paths"][path]["post"]["requestBody"]["content"]["multipart/form-data"][
        "schema"
    ]
    if "$ref" in schema:
        schema_name = schema["$ref"].rsplit("/", 1)[-1]
        schema = openapi_schema["components"]["schemas"][schema_name]
    return set(schema["properties"].keys())


def test_upload_openapi_schema_omits_removed_legacy_form_fields():
    """OpenAPI schemas for both upload routes must omit the four removed unused form fields."""
    removed_fields = {
        "upload_type",
        "twelfth_percentage",
        "twelfth_board",
        "twelfth_subjects",
    }
    expected_active_fields = {
        "resume",
        "jee_rank",
        "location",
        "preferences",
        "marksheets",
        "label",
        "sync_profile",
        "set_as_primary",
    }
    openapi_schema = app.openapi()

    for path in ("/api/upload/resume", "/upload"):
        props = _multipart_form_properties(openapi_schema, path)
        assert removed_fields.isdisjoint(props), (
            f"{path} still advertises removed fields: {removed_fields & props}"
        )
        assert expected_active_fields.issubset(props), (
            f"{path} is missing active fields: {expected_active_fields - props}"
        )


def test_upload_ignores_legacy_form_fields_and_returns_200(env):
    """Legacy callers still sending the removed multipart fields keep receiving HTTP 200."""
    legacy_fields = {
        "upload_type": "marksheet",
        "twelfth_percentage": "not-a-number",
        "twelfth_board": "CBSE",
        "twelfth_subjects": '["Physics", "Mathematics"]',
    }

    for user_id, path in ((STUDENT_A, "/api/upload/resume"), (STUDENT_B, "/upload")):
        _as(env, user_id)
        resp = env["client"].post(
            path,
            files=[("resume", ("legacy.pdf", PDF_BYTES, "application/pdf"))],
            data=legacy_fields,
        )
        assert resp.status_code == 200, resp.text
        body = resp.json()
        assert body["status"] == "ok"
        assert body["resume_hash"] == PDF_HASH


def test_store_upload_releases_db_tx_before_storage_io(env, monkeypatch):
    """DB transaction must be closed during snapshot, upload, marksheets, and metadata I/O."""
    db = env["db"]
    observed: dict[str, list[bool]] = {
        "_snapshot_objects": [],
        "upload_fileobj": [],
        "_store_marksheets": [],
        "_store_metadata": [],
    }

    real_snapshot = uploads._snapshot_objects
    real_store_marksheets = uploads._store_marksheets
    real_store_metadata = uploads._store_metadata
    real_storage = LocalFileStorage(str(env["storage_root"]))
    real_upload_fileobj = real_storage.upload_fileobj

    def _wrapped_snapshot(*args, **kwargs):
        observed["_snapshot_objects"].append(db.in_transaction())
        return real_snapshot(*args, **kwargs)

    def _wrapped_upload_fileobj(*args, **kwargs):
        observed["upload_fileobj"].append(db.in_transaction())
        return real_upload_fileobj(*args, **kwargs)

    async def _wrapped_store_marksheets(*args, **kwargs):
        observed["_store_marksheets"].append(db.in_transaction())
        return await real_store_marksheets(*args, **kwargs)

    def _wrapped_store_metadata(*args, **kwargs):
        observed["_store_metadata"].append(db.in_transaction())
        return real_store_metadata(*args, **kwargs)

    monkeypatch.setattr(uploads, "_snapshot_objects", _wrapped_snapshot)
    monkeypatch.setattr(uploads, "_store_marksheets", _wrapped_store_marksheets)
    monkeypatch.setattr(uploads, "_store_metadata", _wrapped_store_metadata)
    monkeypatch.setattr(real_storage, "upload_fileobj", _wrapped_upload_fileobj)
    monkeypatch.setattr(storage_module, "get_storage_client", lambda: real_storage)

    # First upload (existing_applicant is None) with a marksheet
    _as(env, STUDENT_A)
    first = _upload(env, marksheets=[("m1.pdf", MARKSHEET_BYTES)])
    assert first.status_code == 200, first.text
    assert first.json()["status"] == "ok"

    # Re-upload different bytes with sync_profile=true (existing_applicant is not None)
    second = env["client"].post(
        "/api/upload/resume",
        files=[
            ("resume", ("cv_v2.pdf", PDF_BYTES + b" v2", "application/pdf")),
            ("marksheets", ("m2.pdf", MARKSHEET_BYTES, "application/pdf")),
        ],
        data={"sync_profile": "true"},
    )
    assert second.status_code == 200, second.text
    assert second.json()["status"] == "ok"

    for stage, states in observed.items():
        assert len(states) >= 2, f"expected {stage} to run for both uploads, got {states}"
        assert all(in_tx is False for in_tx in states), (
            f"{stage} executed with an open DB transaction: {states}"
        )

    # Mark parse accepted and verify duplicate branch still serializes cleanly without
    # DetachedInstanceError.
    applicant = db.scalars(
        select(Applicant).filter_by(applicant_id=first.json()["applicant_id"])
    ).one()
    db.add(
        LLMParsedRecord(
            applicant_id=applicant.id,
            raw_llm_output={"canned": True},
            normalized={"skills": []},
            parse_status="accepted",
        )
    )
    db.commit()

    dup = env["client"].post(
        "/api/upload/resume",
        files=[("resume", ("cv_v2_retry.pdf", PDF_BYTES + b" v2", "application/pdf"))],
    )
    assert dup.status_code == 200, dup.text
    dup_body = dup.json()
    assert dup_body["status"] == "duplicate"
    assert dup_body["applicant_id"] == first.json()["applicant_id"]
    assert dup_body["upload_id"] is not None
    assert dup_body["existing_created_at"] is not None


def test_duplicate_upload_releases_db_tx_before_storage_delete(env, monkeypatch):
    """The duplicate branch must not hold a DB transaction across delete I/O."""
    db = env["db"]
    observed: list[bool] = []
    real_delete = uploads._delete_objects

    def _wrapped_delete(*args, **kwargs):
        observed.append(db.in_transaction())
        return real_delete(*args, **kwargs)

    monkeypatch.setattr(uploads, "_delete_objects", _wrapped_delete)
    _as(env, STUDENT_A)
    first = _upload_named(env, "cv_dup.pdf", PDF_BYTES)
    assert first.status_code == 200, first.text
    body = first.json()
    assert body["status"] == "ok"

    applicant = db.scalars(select(Applicant).filter_by(applicant_id=body["applicant_id"])).one()
    db.add(
        LLMParsedRecord(
            applicant_id=applicant.id,
            raw_llm_output={"canned": True},
            normalized={"skills": []},
            parse_status="accepted",
        )
    )
    db.commit()

    # Same bytes under a new filename: storage writes a second object, then the
    # duplicate shortcut deletes that aborted copy.
    duplicate = _upload_named(env, "cv_dup_retry.pdf", PDF_BYTES)
    assert duplicate.status_code == 200, duplicate.text
    assert duplicate.json()["status"] == "duplicate"
    assert observed, "_delete_objects was not invoked for the duplicate upload"
    assert all(in_tx is False for in_tx in observed), (
        f"_delete_objects ran with an open DB transaction: {observed}"
    )


def test_concurrent_store_upload_does_not_exhaust_bounded_pool(tmp_path, monkeypatch):
    """A 1-connection pool must not time out while another upload performs storage I/O."""
    from fastapi import UploadFile
    from sqlalchemy.pool import QueuePool

    db_path = tmp_path / "bounded_upload_pool.db"
    bounded_engine = create_engine(
        f"sqlite:///{db_path}",
        connect_args={"check_same_thread": False, "timeout": 10},
        poolclass=QueuePool,
        pool_size=1,
        max_overflow=0,
        pool_timeout=1.5,
    )
    BoundedSession = sessionmaker(autocommit=False, autoflush=False, bind=bounded_engine)
    Base.metadata.create_all(bind=bounded_engine)

    storage_root = tmp_path / "storage"
    monkeypatch.setattr(settings, "STORAGE_BACKEND", "local")
    monkeypatch.setattr(settings, "FILE_STORAGE_PATH", str(storage_root))
    monkeypatch.setattr(settings, "ASYNC_PARSE_ENABLED", False)

    with BoundedSession() as seed_db:
        for uid, email in ((STUDENT_A, "a_pool@example.com"), (STUDENT_B, "b_pool@example.com")):
            seed_db.add(
                User(
                    id=uid,
                    email=email,
                    password_hash="x",
                    role="student",
                    name=f"Pool Student {uid}",
                    is_active=True,
                    is_verified=True,
                )
            )
        seed_db.commit()

    entered_storage = threading.Event()
    allow_storage_finish = threading.Event()

    real_storage = LocalFileStorage(str(storage_root))
    real_upload_fileobj = real_storage.upload_fileobj

    def _blocking_upload_fileobj(fileobj, key):
        if key.endswith("/cv_a.pdf"):
            entered_storage.set()
            assert allow_storage_finish.wait(timeout=5.0), "timed out waiting for storage gate"
        return real_upload_fileobj(fileobj, key)

    monkeypatch.setattr(real_storage, "upload_fileobj", _blocking_upload_fileobj)
    monkeypatch.setattr(storage_module, "get_storage_client", lambda: real_storage)

    errors: list[BaseException] = []
    results: dict[int, uploads.StoredUpload] = {}

    def _run_upload(user_id: int, filename: str, payload: bytes):
        with BoundedSession() as db:
            resume_file = UploadFile(filename=filename, file=io.BytesIO(payload))
            marksheet_file = UploadFile(filename="ms.pdf", file=io.BytesIO(MARKSHEET_BYTES))
            return asyncio.run(
                uploads.store_upload(
                    db=db,
                    user_id=user_id,
                    resume=resume_file,
                    marksheets=[marksheet_file],
                    data_root=storage_root,
                )
            )

    def _worker_a():
        try:
            results[STUDENT_A] = _run_upload(STUDENT_A, "cv_a.pdf", PDF_BYTES)
        except BaseException as exc:  # noqa: BLE001
            errors.append(exc)

    t1 = threading.Thread(target=_worker_a)
    t1.start()
    try:
        assert entered_storage.wait(timeout=5.0)
        # While Student A is blocked in storage I/O, Student B must complete a full
        # upload using the sole pooled connection without raising TimeoutError.
        results[STUDENT_B] = _run_upload(STUDENT_B, "cv_b.pdf", PDF_BYTES + b" b")
    finally:
        allow_storage_finish.set()
        t1.join(timeout=5.0)

    assert not errors, f"Student A upload failed: {errors!r}"
    assert results[STUDENT_A].duplicate is False
    assert results[STUDENT_B].duplicate is False

    with BoundedSession() as verify_db:
        assert verify_db.scalar(select(func.count()).select_from(Applicant)) == 2
        assert verify_db.scalar(select(func.count()).select_from(Upload)) == 2
    bounded_engine.dispose()
