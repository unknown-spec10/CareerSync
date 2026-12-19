"""P1-4: the two parse entry points must persist the same thing.

`embedding_tasks.parse_resume_task` (background) and
`POST /parse/{applicant_id}?sync=true` each carried their own copy of the "parse the
resume and persist it" logic. The sync path skipped the `processing` placeholder, the
`human_reviews` row for `pending_review`, and the embedding/recommendation chain, and it
called the CPU-bound `run_parse` directly inside an `async def`. These tests pin both
paths to identical persisted state, and pin the upload credit bootstrap to
`CREDIT_CONFIG` rather than the hardcoded 60 / 7 days.

Everything runs on a private in-memory engine with `embedding_tasks.SessionLocal`
patched, and the route coroutines are awaited directly: no `TestClient`, so no app
startup and no shared state.
"""

from __future__ import annotations

import asyncio
import io
import json
import sys
from datetime import timedelta
from pathlib import Path

import pytest
from fastapi import BackgroundTasks
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool
from starlette.datastructures import UploadFile
from starlette.requests import Request

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app import embedding_tasks  # noqa: E402
from app.config import (  # noqa: E402
    CREDIT_CONFIG,
    PARSE_STATUS_ACCEPTED,
    PARSE_STATUS_FAILED,
    PARSE_STATUS_PENDING_REVIEW,
    settings,
)
from app.core.storage import LocalFileStorage  # noqa: E402
from app.db import (  # noqa: E402
    Applicant,
    Base,
    CreditAccount,
    CreditUsageStats,
    HumanReview,
    LLMParsedRecord,
    User,
)
from app.routers import resume as resume_router  # noqa: E402

OWNER_ID = 1
SECOND_OWNER_ID = 2
PDF_BYTES = b"%PDF-1.4\n% local test fixture\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n"

engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)

# Fields an `llm_parsed_records` row must agree on for the two paths to be equivalent.
PERSISTED_FIELDS = (
    "raw_llm_output",
    "normalized",
    "llm_provenance",
    "needs_review",
    "parse_status",
    "unrecognized_skills",
    "per_section_confidence",
)


def _canned_result(parse_status: str = PARSE_STATUS_PENDING_REVIEW) -> dict:
    """A parse result shaped like `ResumeParserService.run_parse_async` output."""
    needs_review = parse_status != PARSE_STATUS_ACCEPTED
    return {
        "applicant_id": "canned",
        "normalized": {
            "personal": {
                "name": "Ada Lovelace",
                "email": "ada@example.com",
                "location": "Pune, Maharashtra",
            },
            "skills": [{"name": "Python"}, {"name": "SQL"}],
            "experience": [],
            "education": [],
        },
        "flags": ["low_confidence: ambiguous_skills"] if needs_review else [],
        "needs_review": needs_review,
        "parse_status": parse_status,
        "per_section_confidence": {
            "skills": 0.55,
            "experience": 0.91,
            "overall": 0.62 if needs_review else 0.90,
        },
        "overall_confidence": 0.62 if needs_review else 0.90,
        "unrecognized_skills": [{"name": "Brainfuck", "raw": "Brainfuck"}],
        "llm_provenance": {"engine": "rule_based", "pipeline": "v2"},
        "provenance": {"engine": "rule_based", "pipeline": "v2"},
        "resume_type": "text",
        "retry_used": False,
    }


@pytest.fixture()
def db(monkeypatch, tmp_path):
    """Private engine + storage root, with the task's session factory redirected."""
    Base.metadata.create_all(bind=engine)
    session = TestingSessionLocal()
    for user_id, email in (
        (OWNER_ID, "owner@example.com"),
        (SECOND_OWNER_ID, "second@example.com"),
    ):
        session.add(
            User(
                id=user_id,
                email=email,
                password_hash="x",
                role="student",
                name=f"Owner {user_id}",
                is_active=True,
                is_verified=True,
            )
        )
    session.commit()

    monkeypatch.setattr(embedding_tasks, "SessionLocal", TestingSessionLocal)
    monkeypatch.setattr(settings, "STORAGE_BACKEND", "local")
    monkeypatch.setattr(settings, "FILE_STORAGE_PATH", str(tmp_path))
    monkeypatch.setattr(settings, "ASYNC_PARSE_ENABLED", False)
    monkeypatch.setattr(resume_router, "DATA_ROOT", tmp_path)
    storage = LocalFileStorage(str(tmp_path))
    monkeypatch.setattr("app.core.storage.get_storage_client", lambda: storage)

    try:
        yield session
    finally:
        session.close()
        Base.metadata.drop_all(bind=engine)


@pytest.fixture()
def owner(db):
    return db.scalars(select(User).where(User.id == OWNER_ID)).first()


@pytest.fixture()
def second_owner(db):
    return db.scalars(select(User).where(User.id == SECOND_OWNER_ID)).first()


def _patch_parser(monkeypatch, canned: dict) -> None:
    """Replace the parser with a canned result; both paths call the same seam."""

    async def fake_run_parse_async(self, *_args, **_kwargs):
        return dict(canned)

    monkeypatch.setattr(
        "app.resume.parse_service.ResumeParserService.run_parse_async",
        fake_run_parse_async,
    )


def _add_applicant(db, applicant_id: str, user_id: int = OWNER_ID) -> Applicant:
    row = Applicant(
        user_id=user_id,
        applicant_id=applicant_id,
        display_name=f"Placeholder {applicant_id[:8]}",
    )
    db.add(row)
    db.commit()
    db.refresh(row)
    return row


def _make_resume_dir(tmp_path, applicant_id: str) -> str:
    directory = tmp_path / "resumes" / applicant_id
    directory.mkdir(parents=True, exist_ok=True)
    return str(directory)


def _make_request(path: str = "/api/upload/resume") -> Request:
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


def test_both_paths_persist_identical_state_for_pending_review(
    db, second_owner, monkeypatch, tmp_path
):
    """Background task and ?sync=true route write the same rows, including the review."""
    canned = _canned_result(PARSE_STATUS_PENDING_REVIEW)
    _patch_parser(monkeypatch, canned)

    background_id = "app_parity_bg"
    sync_id = "app_parity_sync"
    background_applicant = _add_applicant(db, background_id)
    sync_applicant = _add_applicant(db, sync_id, user_id=SECOND_OWNER_ID)
    background_dir = _make_resume_dir(tmp_path, background_id)
    _make_resume_dir(tmp_path, sync_id)

    # Path 1 — the background task, exactly as BackgroundTasks would call it.
    background_outcome = embedding_tasks.parse_resume_task(background_id, background_dir)
    assert background_outcome["ok"] is True, background_outcome
    assert background_outcome["status"] == PARSE_STATUS_PENDING_REVIEW

    # Path 2 — the synchronous route, awaited as FastAPI would.
    response = asyncio.run(
        resume_router.parse_applicant(
            sync_id,
            request=_make_request(f"/parse/{sync_id}"),
            background_tasks=BackgroundTasks(),
            sync=True,
            db=db,
            current_user=second_owner,
        )
    )
    body = json.loads(response.body)
    assert response.status_code == 200
    assert body["db_applicant_id"] == sync_applicant.id
    assert body["parse_status"] == PARSE_STATUS_PENDING_REVIEW
    assert body["status"] == PARSE_STATUS_PENDING_REVIEW
    assert body["normalized"] == canned["normalized"]
    # A review-mode parse must not claim to have generated recommendations.
    assert "auto_recommendations_generated" not in body

    db.expire_all()
    background_record = db.scalars(
        select(LLMParsedRecord).where(LLMParsedRecord.applicant_id == background_applicant.id)
    ).one()
    sync_record = db.scalars(
        select(LLMParsedRecord).where(LLMParsedRecord.applicant_id == sync_applicant.id)
    ).one()

    for field in PERSISTED_FIELDS:
        assert getattr(background_record, field) == getattr(sync_record, field), field

    assert sync_record.parse_status == PARSE_STATUS_PENDING_REVIEW
    assert sync_record.needs_review is True
    assert sync_record.normalized["skills"] == canned["normalized"]["skills"]
    assert sync_record.unrecognized_skills == canned["unrecognized_skills"]

    # Contact fields are copied onto the applicant by both paths.
    for applicant in (background_applicant, sync_applicant):
        refreshed = db.scalars(select(Applicant).where(Applicant.id == applicant.id)).one()
        assert refreshed.display_name == "Ada Lovelace"
        assert refreshed.location_city == "Pune"
        assert refreshed.location_state == "Maharashtra"

    # The human_reviews row the sync path used to skip.
    for applicant in (background_applicant, sync_applicant):
        reviews = db.scalars(
            select(HumanReview).where(HumanReview.applicant_id == applicant.id)
        ).all()
        assert len(reviews) == 1, "one review row per pending_review parse"
        assert reviews[0].field == "parse_confidence"
        flagged = json.loads(reviews[0].original_value)
        # Only sections below 0.70, never "overall".
        assert flagged["low_confidence_sections"] == {"skills": 0.55}


def test_sync_path_runs_the_same_follow_up_chain_for_an_accepted_parse(
    db, owner, monkeypatch, tmp_path
):
    """Accepted parses no longer queue recommendations in a doomed BackgroundTask."""
    _patch_parser(monkeypatch, _canned_result(PARSE_STATUS_ACCEPTED))

    calls: list[tuple[str, int]] = []

    monkeypatch.setattr(
        "app.recommendation.precompute.ensure_applicant_embeddings",
        lambda applicant, _db: calls.append(("precompute", applicant.id)),
    )
    monkeypatch.setattr(
        embedding_tasks,
        "generate_recommendations_task",
        lambda _result, applicant_id: calls.append(("recommendations", applicant_id)),
    )

    def _must_not_run(applicant_id):
        raise AssertionError(
            "generate_resume_embedding_task delegates to ensure_applicant_embeddings"
        )

    monkeypatch.setattr(embedding_tasks, "generate_resume_embedding_task", _must_not_run)

    sync_id = "app_accepted_sync"
    applicant = _add_applicant(db, sync_id)
    _make_resume_dir(tmp_path, sync_id)

    response = asyncio.run(
        resume_router.parse_applicant(
            sync_id,
            request=_make_request(f"/parse/{sync_id}"),
            background_tasks=BackgroundTasks(),
            sync=True,
            db=db,
            current_user=owner,
        )
    )
    body = json.loads(response.body)

    assert response.status_code == 200
    assert body["db_applicant_id"] == applicant.id
    assert body["status"] == PARSE_STATUS_ACCEPTED
    assert body["auto_recommendations_generated"] == "generated"
    assert calls == [
        ("precompute", applicant.id),
        ("recommendations", applicant.id),
    ]

    db.expire_all()
    assert (
        db.scalar(
            select(func.count())
            .select_from(HumanReview)
            .where(HumanReview.applicant_id == applicant.id)
        )
        == 0
    )


def test_sync_parse_failure_response_carries_a_failed_status(db, owner, monkeypatch, tmp_path):
    """A sync failure answers 200 with `{ok: false, reason}` and must also say `failed`.

    The client distinguishes "queued" from a finished parse by the top-level `status`; a
    body without one read as a success.
    """
    sync_id = "app_sync_failure_contract"
    _add_applicant(db, sync_id)
    _make_resume_dir(tmp_path, sync_id)

    # The route imports the task by module attribute at call time, so this is what it runs.
    monkeypatch.setattr(
        embedding_tasks,
        "parse_resume_task",
        lambda _applicant_id, _applicant_dir: {
            "ok": False,
            "reason": "applicant_dir_not_found",
            "applicant_id": sync_id,
        },
    )

    response = asyncio.run(
        resume_router.parse_applicant(
            sync_id,
            request=_make_request(f"/parse/{sync_id}"),
            background_tasks=BackgroundTasks(),
            sync=True,
            db=db,
            current_user=owner,
        )
    )
    body = json.loads(response.body)

    assert response.status_code == 200
    assert body["ok"] is False
    assert body["reason"] == "applicant_dir_not_found"
    assert body["status"] == PARSE_STATUS_FAILED


def test_upload_creates_the_credit_account_from_config(db, owner, monkeypatch, tmp_path):
    """The upload bootstrap must use CREDIT_CONFIG and also create the usage-stats row."""
    monkeypatch.setitem(CREDIT_CONFIG, "DEFAULT_WEEKLY_CREDITS", 17)
    monkeypatch.setitem(CREDIT_CONFIG, "CREDITS_REFILL_DAYS", 3)

    upload = UploadFile(
        file=io.BytesIO(PDF_BYTES),
        filename="cv.pdf",
        size=len(PDF_BYTES),
    )
    response = asyncio.run(
        resume_router.upload_resume(
            request=_make_request(),
            background_tasks=BackgroundTasks(),
            resume=upload,
            jee_rank=None,
            location=None,
            preferences=None,
            marksheets=None,
            current_user=owner,
            db=db,
        )
    )

    assert response.status_code == 200, response.body
    body = json.loads(response.body)
    assert body["status"] == "ok"

    account = db.scalars(
        select(CreditAccount).where(CreditAccount.applicant_id == body["db_id"])
    ).one()
    assert account.current_credits == 17, "must come from CREDIT_CONFIG, not the literal 60"
    assert account.total_earned == 17
    assert account.total_spent == 0
    assert account.weekly_credit_limit == 17

    # The inline bootstrap omitted this row entirely; the service creates it.
    stats = db.scalars(
        select(CreditUsageStats).where(CreditUsageStats.account_id == account.id)
    ).one()
    assert stats.credits_used_today == 0

    refill_window = account.next_refill_at - account.last_refill_at
    assert abs(refill_window - timedelta(days=3)) < timedelta(minutes=2), refill_window
