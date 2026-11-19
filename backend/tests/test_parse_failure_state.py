"""A failed parse must be recorded as failed, not left in `processing`.

`parse_resume_task` commits a `processing` placeholder before it parses, so the frontend polls
instead of seeing "not started". It then had only `try/finally` — no `except` — so any exception
(OCR, PDF stack, DB) rolled the transaction back, closed the session, and left the placeholder
saying `processing` forever. `PARSE_STATUS_FAILED` was defined but never written.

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

from app.config import PARSE_STATUS_FAILED  # noqa: E402
from app.db import Applicant, Base, LLMParsedRecord  # noqa: E402

APPLICANT_ID = "app_parsefailure"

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
