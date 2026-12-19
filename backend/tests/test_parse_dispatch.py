"""The async parse branch (P1-21): dispatch, persistence, and the upload gate.

Nothing exercised ``dispatch_parse_task`` or ``parse_resume_task`` before this file,
and the only production call site wraps the dispatch in ``try/except Exception`` — a
break there is silent. These tests pin the three things that matter:

1. ``dispatch_parse_task`` refuses to pretend when there is nowhere to queue work.
2. With a real ``BackgroundTasks`` it queues exactly the parse task and returns the
   applicant id the client is told to poll.
3. ``parse_resume_task`` runs the async parser and persists an ``accepted`` record,
   without touching the credit ledger or the human-review queue.
4. ``ASYNC_PARSE_ENABLED`` actually gates whether an upload queues a parse.

All database access goes through a private in-memory engine handed to the task by
patching ``app.embedding_tasks.SessionLocal``; the task imports it by module attribute,
so the patch is what it sees.
"""

from __future__ import annotations

import contextlib
import json
import logging
import sys
from pathlib import Path

import pytest
from fastapi import BackgroundTasks
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

import app.core.storage as storage_module  # noqa: E402
import app.embedding_tasks as embedding_tasks  # noqa: E402
import app.recommendation.precompute as precompute_module  # noqa: E402
from app.auth import get_current_user  # noqa: E402
from app.config import MAX_TEXT_RESUME_CHARS, settings  # noqa: E402
from app.db import (  # noqa: E402
    Applicant,
    Base,
    CreditAccount,
    CreditTransaction,
    CreditUsageStats,
    HumanReview,
    LLMParsedRecord,
    Upload,
    User,
)
from app.main import app, get_db  # noqa: E402
from app.resume.parse_service import ResumeParserService  # noqa: E402
from app.resume.pointer import resolve_pointed_resume  # noqa: E402
from app.resume.rule_parser import RuleBasedParserService  # noqa: E402
from app.routers.deps import rate_limiting_storage  # noqa: E402
from app.tasks.dispatch import (  # noqa: E402
    ParseInputTooLarge,
    dispatch_parse_task,
    text_resume_over_limit,
)

engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)

ACCEPTED_RESULT = {
    "applicant_id": "app_parse_task",
    "normalized": {
        "personal": {"name": "Grace Hopper", "location": "Pune, MH"},
        "skills": [{"name": "Python", "level": "advanced"}, {"name": "COBOL"}],
        "education": [{"degree": "B.Tech", "field": "Computer Science"}],
        "experience": [],
        "projects": [],
        "certifications": [],
    },
    "flags": [],
    "needs_review": False,
    "parse_status": "accepted",
    "per_section_confidence": {"overall": 0.95},
    "overall_confidence": 0.95,
    "unrecognized_skills": [],
    "llm_provenance": {"provider": "canned-test-double"},
}


# ------------------------------------------------------------------ dispatch


def test_dispatch_without_background_tasks_raises():
    """No queue available is an error, never a fabricated task id."""
    with pytest.raises(RuntimeError, match="no BackgroundTasks"):
        dispatch_parse_task("app_whatever", "/tmp/whatever", None)


def test_dispatch_queues_the_parse_task_on_real_background_tasks():
    background_tasks = BackgroundTasks()

    task_id = dispatch_parse_task("app_queued", "/tmp/app_queued", background_tasks)

    assert task_id == "app_queued"
    assert len(background_tasks.tasks) == 1
    task = background_tasks.tasks[0]
    assert task.func is embedding_tasks.parse_resume_task
    assert task.args == ("app_queued", "/tmp/app_queued")


def _stored_text_resume(tmp_path: Path, text: str, name: str = "cv.txt") -> str:
    """An applicant directory with a metadata pointer to one text resume."""
    directory = tmp_path / "applicant"
    directory.mkdir()
    (directory / name).write_text(text, encoding="utf-8")
    (directory / "metadata.json").write_text(
        json.dumps({"resume_file": f"resumes/app_stored/{name}"}), encoding="utf-8"
    )
    return str(directory)


def test_dispatch_refuses_an_oversized_stored_text_resume(tmp_path):
    """A file past the cap is never queued, so the worker cannot be wedged by it."""
    applicant_dir = _stored_text_resume(tmp_path, "x" * (MAX_TEXT_RESUME_CHARS + 1))
    background_tasks = BackgroundTasks()

    with pytest.raises(ParseInputTooLarge, match="parse limit"):
        dispatch_parse_task("app_stored", applicant_dir, background_tasks)

    assert background_tasks.tasks == []


def test_dispatch_queues_a_small_stored_text_resume(tmp_path):
    applicant_dir = _stored_text_resume(tmp_path, "Grace Hopper\nPython, COBOL\n")
    background_tasks = BackgroundTasks()

    task_id = dispatch_parse_task("app_stored", applicant_dir, background_tasks)

    assert task_id == "app_stored"
    assert len(background_tasks.tasks) == 1
    assert background_tasks.tasks[0].func is embedding_tasks.parse_resume_task
    assert background_tasks.tasks[0].args == ("app_stored", applicant_dir)


def test_dispatch_follows_the_pointer_past_a_stale_oversized_file(tmp_path):
    """Old uploads are never deleted; only the pointed file decides the input size."""
    directory = tmp_path / "applicant"
    directory.mkdir()
    (directory / "old-huge.txt").write_text("x" * (MAX_TEXT_RESUME_CHARS + 1), encoding="utf-8")
    (directory / "cv.pdf").write_bytes(b"%PDF-1.4\n")
    (directory / "metadata.json").write_text(
        json.dumps({"resume_file": r"C:\resumes\app_stored\cv.pdf"}), encoding="utf-8"
    )

    assert text_resume_over_limit(str(directory)) is None
    background_tasks = BackgroundTasks()
    dispatch_parse_task("app_stored", str(directory), background_tasks)
    assert len(background_tasks.tasks) == 1


def test_a_legacy_directory_without_a_pointer_is_checked(tmp_path):
    directory = tmp_path / "legacy"
    directory.mkdir()
    (directory / "legacy.txt").write_text("x" * (MAX_TEXT_RESUME_CHARS + 1), encoding="utf-8")

    assert text_resume_over_limit(str(directory)) == MAX_TEXT_RESUME_CHARS + 1


def test_the_stored_guard_counts_multi_byte_characters(tmp_path):
    applicant_dir = _stored_text_resume(tmp_path, "é" * (MAX_TEXT_RESUME_CHARS + 1))

    assert text_resume_over_limit(applicant_dir) == MAX_TEXT_RESUME_CHARS + 1


@pytest.mark.parametrize(
    ("pointed_file", "resume_file_value"),
    [
        ("10th_marksheet.pdf", "resumes/app_parity/10th_marksheet.pdf"),
        ("marks-card.txt", "resumes/app_parity/marks-card.txt"),
        ("notes.csv", "resumes/app_parity/notes.csv"),
        (None, "   "),
    ],
)
def test_dispatch_and_parser_reject_invalid_pointers_identically(
    tmp_path, pointed_file, resume_file_value
):
    """Auxiliary, non-parseable, and whitespace pointers are rejected by both paths."""
    directory = tmp_path / "applicant"
    directory.mkdir()
    stale = directory / "stale_oversized.txt"
    stale.write_text("x" * (MAX_TEXT_RESUME_CHARS + 1), encoding="utf-8")
    if pointed_file is not None:
        (directory / pointed_file).write_bytes(b"placeholder")
    (directory / "metadata.json").write_text(
        json.dumps({"resume_file": resume_file_value}), encoding="utf-8"
    )

    parser = RuleBasedParserService()
    assert resolve_pointed_resume(directory) is None
    assert parser._pointed_resume(directory) is None
    # Both paths fall back to the directory scan instead of trusting the invalid pointer.
    assert Path(parser._find_resume_file(directory)) == stale
    assert text_resume_over_limit(str(directory)) == MAX_TEXT_RESUME_CHARS + 1


def test_missing_metadata_sidecar_returns_none_without_warning(tmp_path, caplog):
    directory = tmp_path / "legacy_no_meta"
    directory.mkdir()
    (directory / "cv.txt").write_text("Grace Hopper\nPython\n", encoding="utf-8")

    with caplog.at_level(logging.WARNING, logger="app.resume.pointer"):
        assert resolve_pointed_resume(directory) is None
        assert RuleBasedParserService()._pointed_resume(directory) is None
        assert text_resume_over_limit(str(directory)) is None

    assert caplog.records == []


# ------------------------------------------------------------------ parse_resume_task


@pytest.fixture()
def parse_env(monkeypatch, tmp_path):
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()
    applicant = Applicant(applicant_id="app_parse_task", display_name="Old Name")
    db.add(applicant)
    db.commit()
    db.refresh(applicant)
    applicant_id = applicant.applicant_id
    applicant_db_id = applicant.id
    db.close()

    calls = {"parser": [], "embedding": [], "recommendations": [], "precompute": []}

    async def fake_run_parse_async(self, applicant_root, applicant_id_arg, db_session=None):
        calls["parser"].append((applicant_root, applicant_id_arg, db_session is not None))
        return dict(ACCEPTED_RESULT)

    @contextlib.contextmanager
    def fake_local_directory(applicant_id_arg):
        calls["precompute"].append(("local_directory", applicant_id_arg))
        yield str(tmp_path)

    def fake_ensure_applicant_embeddings(applicant_obj, session):
        calls["precompute"].append((applicant_obj.id, session is not None))
        return {"skills": "skipped", "document": "skipped"}

    def _must_not_run(applicant_db_id_arg):
        raise AssertionError(
            "generate_resume_embedding_task delegates to ensure_applicant_embeddings; "
            "calling both writes the same two variants twice"
        )

    def fake_generate_recommendations(embedding_result, applicant_db_id_arg):
        calls["recommendations"].append((embedding_result, applicant_db_id_arg))
        return {"ok": True, "status": "recommendations_generated"}

    # The task looks all three of these up at call time (module attribute / local import),
    # so patching the attributes is enough and keeps this test offline and instant.
    monkeypatch.setattr(embedding_tasks, "SessionLocal", TestingSessionLocal)
    monkeypatch.setattr(ResumeParserService, "run_parse_async", fake_run_parse_async)
    monkeypatch.setattr(storage_module, "get_local_directory", fake_local_directory)
    monkeypatch.setattr(
        precompute_module, "ensure_applicant_embeddings", fake_ensure_applicant_embeddings
    )
    monkeypatch.setattr(embedding_tasks, "generate_resume_embedding_task", _must_not_run)
    monkeypatch.setattr(
        embedding_tasks, "generate_recommendations_task", fake_generate_recommendations
    )

    try:
        yield {
            "applicant_id": applicant_id,
            "applicant_db_id": applicant_db_id,
            "calls": calls,
            "tmp_path": tmp_path,
        }
    finally:
        Base.metadata.drop_all(bind=engine)


def test_parse_resume_task_persists_an_accepted_record(parse_env):
    db_applicant_id = parse_env["applicant_db_id"]

    result = embedding_tasks.parse_resume_task(
        parse_env["applicant_id"], str(parse_env["tmp_path"])
    )

    assert result["ok"] is True, result
    assert result["status"] == "accepted"
    assert result["db_applicant_id"] == db_applicant_id
    assert result["overall_confidence"] == 0.95

    # The async parser was actually awaited with a DB session (two-pass normalisation).
    assert len(parse_env["calls"]["parser"]) == 1
    _, parser_applicant_id, had_session = parse_env["calls"]["parser"][0]
    assert parser_applicant_id == parse_env["applicant_id"]
    assert had_session is True

    db = TestingSessionLocal()
    try:
        record = db.scalars(
            select(LLMParsedRecord).where(LLMParsedRecord.applicant_id == db_applicant_id)
        ).one()
        assert record.parse_status == "accepted"
        assert record.needs_review is False
        assert record.normalized["personal"]["name"] == "Grace Hopper"
        assert record.raw_llm_output["llm_provenance"]["provider"] == "canned-test-double"

        applicant = db.scalars(select(Applicant).where(Applicant.id == db_applicant_id)).one()
        assert applicant.display_name == "Grace Hopper"
        assert applicant.location_city == "Pune"
        assert applicant.location_state == "MH"

        # An accepted parse must not leave review or credit side effects behind.
        assert db.scalar(select(func.count()).select_from(HumanReview)) == 0
        assert db.scalar(select(func.count()).select_from(CreditTransaction)) == 0
        assert db.scalar(select(func.count()).select_from(CreditAccount)) == 0
        assert db.scalar(select(func.count()).select_from(CreditUsageStats)) == 0
    finally:
        db.close()

    # AUTO_ACCEPT embeds once (through the precompute owner) and then recommends.
    # `generate_resume_embedding_task` is not called: it delegates to the same
    # precompute, so the old chain wrote both variants twice.
    assert parse_env["calls"]["embedding"] == []
    assert len(parse_env["calls"]["precompute"]) == 2  # local_directory + embed
    assert [entry[1] for entry in parse_env["calls"]["recommendations"]] == [db_applicant_id]


def test_parse_resume_task_reports_a_missing_applicant(parse_env):
    """The placeholder row is only written for an applicant that exists."""
    result = embedding_tasks.parse_resume_task("app_does_not_exist", str(parse_env["tmp_path"]))
    assert result == {
        "ok": False,
        "reason": "applicant_not_found",
        "applicant_id": "app_does_not_exist",
    }
    db = TestingSessionLocal()
    try:
        assert db.scalar(select(func.count()).select_from(LLMParsedRecord)) == 0
    finally:
        db.close()


# ------------------------------------------------------------------ upload route gate


class _FakeStorage:
    """Captures uploads instead of writing into the repository's data directory."""

    def __init__(self):
        self.uploaded: list[str] = []

    def upload_fileobj(self, fileobj, remote_path, is_public=False):
        self.uploaded.append(remote_path)
        return remote_path


@pytest.fixture()
def upload_env(monkeypatch, tmp_path):
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()
    db.add(
        User(
            id=1,
            email="uploader@example.com",
            password_hash="x",
            role="student",
            name="Uploader",
            is_active=True,
            is_verified=True,
        )
    )
    db.commit()

    fake_storage = _FakeStorage()
    queued: list[tuple[str, str]] = []

    def fake_parse_task(applicant_id, applicant_dir):
        queued.append((applicant_id, applicant_dir))
        return {"ok": True, "applicant_id": applicant_id}

    monkeypatch.setattr(settings, "STORAGE_BACKEND", "local")
    monkeypatch.setattr(settings, "FILE_STORAGE_PATH", str(tmp_path / "raw_files"))
    monkeypatch.setattr(storage_module, "get_storage_client", lambda: fake_storage)
    # dispatch imports this at call time, so the spy is what gets scheduled.
    monkeypatch.setattr(embedding_tasks, "parse_resume_task", fake_parse_task)

    def override_db():
        yield db

    def override_user():
        return db.scalars(select(User).where(User.id == 1)).first()

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user

    rate_limiting_storage.clear()
    client = TestClient(app)
    try:
        yield {"client": client, "db": db, "queued": queued, "storage": fake_storage}
    finally:
        app.dependency_overrides.clear()
        rate_limiting_storage.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)


@pytest.mark.parametrize("async_enabled", [False, True])
def test_upload_queues_a_parse_only_when_async_parse_is_enabled(
    upload_env, monkeypatch, async_enabled
):
    monkeypatch.setattr(settings, "ASYNC_PARSE_ENABLED", async_enabled)

    response = upload_env["client"].post(
        "/api/upload/resume",
        files={"resume": ("cv.txt", b"Grace Hopper\nPython, COBOL\n", "text/plain")},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["status"] == "ok"
    assert body["applicant_id"].startswith("app_")

    if async_enabled:
        # dispatch returns the applicant id as the task id, and the task is queued
        assert body["parse_task_id"] == body["applicant_id"]
        assert [entry[0] for entry in upload_env["queued"]] == [body["applicant_id"]]
    else:
        assert body["parse_task_id"] is None
        assert upload_env["queued"] == []

    # The upload itself is persisted in both modes.
    db = upload_env["db"]
    applicant = db.scalars(select(Applicant).filter_by(applicant_id=body["applicant_id"])).one()
    assert (
        db.scalar(select(func.count()).select_from(Upload).filter_by(applicant_id=applicant.id))
        >= 1
    )
    assert upload_env["storage"].uploaded  # files went through the storage client
