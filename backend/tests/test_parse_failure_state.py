"""A failed parse must be recorded as failed, not left in `processing`.

`parse_resume_task` commits a `processing` placeholder before it parses, so the frontend polls
instead of seeing "not started". It then had only `try/finally` — no `except` — so any exception
(OCR, PDF stack, DB) rolled the transaction back, closed the session, and left the placeholder
saying `processing` forever. `PARSE_STATUS_FAILED` was defined but never written.

The same file pins the two neighbours of that bug: the `applicant_dir_not_found` early return,
which never raises and so bypassed the handler, and the optional embedding/recommendation
chain, whose failures must not rewrite a committed `accepted` parse.

The test uses a private in-memory database and patches the task's session factory: running
against the shared application engine would leave rows behind for later suites.
"""
from __future__ import annotations

import contextlib
import sys
import tempfile
from pathlib import Path

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.config import (  # noqa: E402
    PARSE_STATUS_ACCEPTED,
    PARSE_STATUS_FAILED,
    PARSE_STATUS_PENDING_REVIEW,
)
from app.db import Applicant, Base, LLMParsedRecord  # noqa: E402

APPLICANT_ID = "app_parsefailure"

REVIEW_RESULT = {
    "normalized": {
        "personal": {"name": "Ada Lovelace", "location": "Pune, Maharashtra"},
        "skills": [{"name": "Python"}],
        "experience": [],
        "education": [],
    },
    "flags": [],
    "needs_review": True,
    "parse_status": PARSE_STATUS_PENDING_REVIEW,
    # Only "overall" is scored: keeps the review queue out of this test.
    "per_section_confidence": {"overall": 0.62},
    "overall_confidence": 0.62,
    "unrecognized_skills": [],
    "llm_provenance": {"engine": "rule_based"},
}

ACCEPTED_RESULT = {
    "normalized": {
        "personal": {"name": "Grace Hopper", "location": "Pune, Maharashtra"},
        "skills": [{"name": "Python"}, {"name": "COBOL"}],
        "experience": [],
        "education": [],
    },
    "flags": [],
    "needs_review": False,
    "parse_status": PARSE_STATUS_ACCEPTED,
    "per_section_confidence": {"overall": 0.95},
    "overall_confidence": 0.95,
    "unrecognized_skills": [],
    "llm_provenance": {"engine": "rule_based"},
}

engine = create_engine("sqlite:///:memory:", connect_args={"check_same_thread": False},
                       poolclass=StaticPool)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


@pytest.fixture()
def applicant(monkeypatch):
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()
    row = Applicant(applicant_id=APPLICANT_ID, display_name="Parse Failure")
    db.add(row)
    db.commit()
    db.refresh(row)

    # The task opens its own session through the module-level factory.
    from app import embedding_tasks

    monkeypatch.setattr(embedding_tasks, "SessionLocal", TestingSessionLocal)
    try:
        yield row
    finally:
        db.close()
        Base.metadata.drop_all(bind=engine)


def test_a_parser_exception_marks_the_parse_failed(applicant, monkeypatch):
    from app import embedding_tasks
    from app.resume import parse_service
    from app.core import storage

    def explode(*_args, **_kwargs):
        raise RuntimeError("simulated parser failure")

    monkeypatch.setattr(parse_service.ResumeParserService, "run_parse_async", explode)
    monkeypatch.setattr(
        storage,
        "get_local_directory",
        lambda _applicant_id: contextlib.nullcontext(tempfile.mkdtemp()),
    )

    with pytest.raises(RuntimeError, match="simulated parser failure"):
        embedding_tasks.parse_resume_task(APPLICANT_ID, "irrelevant")

    db = TestingSessionLocal()
    try:
        record = db.query(LLMParsedRecord).filter(
            LLMParsedRecord.applicant_id == applicant.id
        ).first()
        assert record is not None, "the processing placeholder should still exist"
        assert record.parse_status == PARSE_STATUS_FAILED
        assert record.needs_review is True
    finally:
        db.close()


def test_a_missing_applicant_is_reported_not_raised(applicant, monkeypatch):
    """The `applicant_not_found` early return still behaves as before."""
    from app import embedding_tasks

    result = embedding_tasks.parse_resume_task("app_does_not_exist", "irrelevant")
    assert result["ok"] is False
    assert result["reason"] == "applicant_not_found"


def test_a_missing_applicant_dir_marks_the_parse_failed_and_a_retry_succeeds(
    applicant, monkeypatch, tmp_path
):
    """A returned storage failure must not leave the committed `processing` row behind.

    The `applicant_dir_not_found` early return used to bypass the exception handler, so the
    placeholder stayed `processing` forever: the client polls, nothing moves it, and the
    record cannot be told apart from a parse that is still running. Marking it failed also
    has to leave a retry possible, so this test re-runs the task once the directory exists.
    """
    from app import embedding_tasks
    from app.core import storage
    from app.resume import parse_service

    resume_dir = tmp_path / "resumes" / APPLICANT_ID

    monkeypatch.setattr(
        storage,
        "get_local_directory",
        lambda _applicant_id: contextlib.nullcontext(str(resume_dir)),
    )

    result = embedding_tasks.parse_resume_task(APPLICANT_ID, str(resume_dir))
    assert result["ok"] is False
    assert result["reason"] == "applicant_dir_not_found"

    db = TestingSessionLocal()
    try:
        record = db.query(LLMParsedRecord).filter(
            LLMParsedRecord.applicant_id == applicant.id
        ).one()
        assert record.parse_status == PARSE_STATUS_FAILED
        assert record.needs_review is True
    finally:
        db.close()

    # Retry: the files are there now, and the same task must be able to move the row on.
    resume_dir.mkdir(parents=True)

    async def fake_run_parse_async(self, *_args, **_kwargs):
        return dict(REVIEW_RESULT)

    monkeypatch.setattr(
        parse_service.ResumeParserService, "run_parse_async", fake_run_parse_async
    )

    retried = embedding_tasks.parse_resume_task(APPLICANT_ID, str(resume_dir))
    assert retried["ok"] is True, retried
    assert retried["status"] == PARSE_STATUS_PENDING_REVIEW

    db = TestingSessionLocal()
    try:
        record = db.query(LLMParsedRecord).filter(
            LLMParsedRecord.applicant_id == applicant.id
        ).one()
        assert record.parse_status == PARSE_STATUS_PENDING_REVIEW
        assert record.normalized["personal"]["name"] == "Ada Lovelace"
    finally:
        db.close()


def test_a_failing_recommendation_chain_keeps_the_accepted_parse(
    applicant, monkeypatch, tmp_path
):
    """The optional post-parse chain must not rewrite a committed `accepted` parse.

    `persist_recommendations` re-raises when the write is rejected; that exception used to
    reach the outer handler, which overwrote the just-persisted record with `failed` even
    though the normalized data was there.
    """
    from app import embedding_tasks
    from app.core import storage
    from app.resume import parse_service

    async def fake_run_parse_async(self, *_args, **_kwargs):
        return dict(ACCEPTED_RESULT)

    def explode(*_args, **_kwargs):
        raise RuntimeError("simulated recommendation write rejected")

    monkeypatch.setattr(
        parse_service.ResumeParserService, "run_parse_async", fake_run_parse_async
    )
    monkeypatch.setattr(
        storage,
        "get_local_directory",
        lambda _applicant_id: contextlib.nullcontext(tempfile.mkdtemp()),
    )
    monkeypatch.setattr(
        "app.recommendation.precompute.ensure_applicant_embeddings",
        lambda _applicant, _db: {"document": "skipped", "skills": "skipped"},
    )
    monkeypatch.setattr(
        embedding_tasks,
        "generate_resume_embedding_task",
        lambda _applicant_db_id: {"ok": True, "status": "skipped"},
    )
    monkeypatch.setattr(embedding_tasks, "generate_recommendations_task", explode)

    result = embedding_tasks.parse_resume_task(APPLICANT_ID, "irrelevant")

    assert result["ok"] is True, result
    assert result["status"] == PARSE_STATUS_ACCEPTED

    db = TestingSessionLocal()
    try:
        record = db.query(LLMParsedRecord).filter(
            LLMParsedRecord.applicant_id == applicant.id
        ).one()
        assert record.parse_status == PARSE_STATUS_ACCEPTED
        assert record.needs_review is False
        assert record.normalized["personal"]["name"] == "Grace Hopper"
    finally:
        db.close()
