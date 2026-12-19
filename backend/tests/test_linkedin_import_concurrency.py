"""Regression and concurrency tests for synchronous LinkedIn PDF import."""

from __future__ import annotations

import asyncio
import inspect
import io
import threading
import time
from pathlib import Path
from unittest.mock import patch

import httpx
import pytest
from fastapi.testclient import TestClient
from reportlab.lib.pagesizes import LETTER
from reportlab.pdfgen import canvas
from sqlalchemy import create_engine, event, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

import app.core.storage as storage_module
import app.routers.profile as profile_router
import app.routers.resume as resume_router
from app.auth import get_current_user, get_current_user_allow_preview, get_current_user_optional
from app.config import MAX_FILE_SIZE_MB, settings
from app.core.storage import LocalFileStorage
from app.db import Applicant, Base, LLMParsedRecord, Upload, User
from app.main import app, get_db
from app.resume.uploads import UploadError
from app.routers.deps import rate_limiting_storage

STUDENT_ID = 6101

engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


def _build_linkedin_sample_pdf() -> bytes:
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=LETTER)
    y = 750
    lines = [
        "Priya Nair",
        "Software Engineer | Full-Stack & Distributed Systems",
        "Bengaluru, Karnataka, India",
        "",
        "Contact",
        "priya.nair@example.com",
        "+91 98765 43210",
        "https://www.linkedin.com/in/priyanair",
        "",
        "Top Skills",
        "Python, FastAPI, React, PostgreSQL",
        "",
        "Summary",
        "Backend engineer building responsive student platforms.",
        "",
        "Experience",
        "Software Engineer Intern - Acme Cloud Systems",
        "May 2025 - August 2025",
        "- Built REST APIs with FastAPI and PostgreSQL",
        "",
        "Education",
        "B.Tech in Computer Science",
        "National Institute of Technology Karnataka",
        "2022 - 2026",
        "Page 1 of 1",
    ]
    c.setFont("Helvetica", 10)
    for line in lines:
        c.drawString(54, y, line)
        y -= 16
    c.save()
    return buf.getvalue()


@pytest.fixture()
def env(monkeypatch, tmp_path):
    Base.metadata.create_all(bind=engine)
    seed_db = TestingSessionLocal()
    seed_db.add(
        User(
            id=STUDENT_ID,
            email="linkedin.sync@example.com",
            password_hash="x",
            role="student",
            name="Sync Student",
            is_active=True,
            is_verified=True,
        )
    )
    seed_db.commit()
    seed_db.close()

    storage_root = tmp_path / "raw_files"
    monkeypatch.setattr(settings, "STORAGE_BACKEND", "local")
    monkeypatch.setattr(settings, "FILE_STORAGE_PATH", str(storage_root))
    monkeypatch.setattr(
        storage_module, "get_storage_client", lambda: LocalFileStorage(str(storage_root))
    )
    monkeypatch.setattr(resume_router, "DATA_ROOT", storage_root)
    monkeypatch.setattr(profile_router, "DATA_ROOT", storage_root)

    def override_db():
        db = TestingSessionLocal()
        try:
            yield db
        finally:
            db.close()

    def override_user():
        db = TestingSessionLocal()
        try:
            user = db.scalars(select(User).where(User.id == STUDENT_ID).limit(1)).first()
            assert user is not None
            db.expunge(user)
            return user
        finally:
            db.close()

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user
    app.dependency_overrides[get_current_user_optional] = override_user
    app.dependency_overrides[get_current_user_allow_preview] = override_user
    rate_limiting_storage.clear()

    try:
        yield {"storage_root": storage_root}
    finally:
        app.dependency_overrides.clear()
        rate_limiting_storage.clear()
        Base.metadata.drop_all(bind=engine)


def test_import_linkedin_route_is_sync_def():
    assert not inspect.iscoroutinefunction(resume_router.import_linkedin_pdf)


@pytest.mark.asyncio
async def test_import_linkedin_runs_off_event_loop_with_single_db_thread(env, monkeypatch):
    event_loop_thread = threading.get_ident()
    stage_threads: dict[str, int] = {}
    db_query_threads: list[int] = []
    captured_pdf_inputs: list[object] = []
    tracking_db = False

    def _on_before_cursor_execute(conn, cursor, statement, parameters, context, executemany):
        if tracking_db:
            db_query_threads.append(threading.get_ident())

    event.listen(engine, "before_cursor_execute", _on_before_cursor_execute)

    real_parse = resume_router.parse_linkedin_pdf_bytes
    real_generate = resume_router.generate_resume_pdf
    real_store = resume_router.store_generated_resume
    real_build_profile = profile_router._build_student_profile_response

    def wrapped_parse(content: bytes):
        nonlocal tracking_db
        stage_threads["parse"] = threading.get_ident()
        tracking_db = True
        return real_parse(content)

    def wrapped_embeddings(applicant, db):
        stage_threads["embeddings"] = threading.get_ident()
        return None

    def wrapped_generate(record, **kwargs):
        stage_threads["generate_pdf"] = threading.get_ident()
        captured_pdf_inputs.append(record)
        return real_generate(record, **kwargs)

    def wrapped_store(*args, **kwargs):
        stage_threads["store_pdf"] = threading.get_ident()
        return real_store(*args, **kwargs)

    def wrapped_build_profile(*args, **kwargs):
        stage_threads["build_profile"] = threading.get_ident()
        return real_build_profile(*args, **kwargs)

    monkeypatch.setattr(resume_router, "parse_linkedin_pdf_bytes", wrapped_parse)
    monkeypatch.setattr(resume_router, "generate_resume_pdf", wrapped_generate)
    monkeypatch.setattr(resume_router, "store_generated_resume", wrapped_store)
    monkeypatch.setattr(profile_router, "_build_student_profile_response", wrapped_build_profile)

    pdf_bytes = _build_linkedin_sample_pdf()
    try:
        with patch(
            "app.recommendation.precompute.ensure_applicant_embeddings",
            side_effect=wrapped_embeddings,
        ):
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                resp = await client.post(
                    "/api/student/resumes/import-linkedin",
                    files={"file": ("Profile.pdf", pdf_bytes, "application/pdf")},
                    data={
                        "generate_pdf": "true",
                        "template": "classic",
                        "label": "Thread Safety CV",
                    },
                )
    finally:
        event.remove(engine, "before_cursor_execute", _on_before_cursor_execute)

    assert resp.status_code == 200, resp.text
    payload = resp.json()
    assert payload["status"] == "ok"
    assert payload["generated_resume"] is not None

    assert set(stage_threads.keys()) == {
        "parse",
        "embeddings",
        "generate_pdf",
        "store_pdf",
        "build_profile",
    }
    worker_threads = set(stage_threads.values())
    assert len(worker_threads) == 1, f"Expected one worker thread, got {stage_threads}"
    worker_thread = next(iter(worker_threads))
    assert worker_thread != event_loop_thread

    assert db_query_threads, "Expected SQLAlchemy queries during import"
    assert set(db_query_threads) == {worker_thread}, (
        f"Expected all DB operations on worker thread {worker_thread}, got {set(db_query_threads)}"
    )

    assert len(captured_pdf_inputs) == 1
    assert isinstance(captured_pdf_inputs[0], dict)
    assert not isinstance(captured_pdf_inputs[0], LLMParsedRecord)


@pytest.mark.asyncio
async def test_concurrent_requests_do_not_stall_during_blocking_linkedin_import(env):
    import_entered = threading.Event()
    import_finished = threading.Event()
    block_duration_s = 0.35

    def slow_embeddings(applicant, db):
        import_entered.set()
        time.sleep(block_duration_s)
        import_finished.set()
        return None

    pdf_bytes = _build_linkedin_sample_pdf()
    with patch(
        "app.recommendation.precompute.ensure_applicant_embeddings",
        side_effect=slow_embeddings,
    ):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            import_task = asyncio.create_task(
                client.post(
                    "/api/student/resumes/import-linkedin",
                    files={"file": ("Profile.pdf", pdf_bytes, "application/pdf")},
                    data={"generate_pdf": "true"},
                )
            )

            deadline = time.monotonic() + 5.0
            while not import_entered.is_set() and time.monotonic() < deadline:
                await asyncio.sleep(0.01)
            assert import_entered.is_set(), "Import never reached simulated blocking work"

            started = time.monotonic()
            health_responses = await asyncio.gather(
                client.get("/health"),
                client.get("/health"),
                client.get("/health"),
            )
            health_elapsed = time.monotonic() - started
            completed_while_import_blocked = not import_finished.is_set()

            import_resp = await import_task

    assert import_resp.status_code == 200, import_resp.text
    for health_resp in health_responses:
        assert health_resp.status_code == 200
    assert completed_while_import_blocked, (
        "Concurrent /health requests stalled until blocking LinkedIn import finished"
    )
    assert health_elapsed < block_duration_s * 0.75, (
        f"/health requests took {health_elapsed:.3f}s during {block_duration_s:.2f}s import"
    )


def test_import_linkedin_error_handling_and_best_effort_parity(env, monkeypatch):
    client = TestClient(app)
    pdf_bytes = _build_linkedin_sample_pdf()

    # 1. Oversized file -> 413, no DB writes
    oversized = b"%PDF-1.4\n" + (b"x" * ((MAX_FILE_SIZE_MB + 1) * 1024 * 1024))
    resp_413 = client.post(
        "/api/student/resumes/import-linkedin",
        files={"file": ("huge.pdf", oversized, "application/pdf")},
    )
    assert resp_413.status_code == 413
    assert "exceeds maximum" in resp_413.json()["detail"]

    # 2. Invalid template -> 422, no DB writes
    resp_422 = client.post(
        "/api/student/resumes/import-linkedin",
        files={"file": ("Profile.pdf", pdf_bytes, "application/pdf")},
        data={"template": "nonexistent_template"},
    )
    assert resp_422.status_code == 422

    # 3. Unparseable PDF -> 400 before any DB transaction/write
    with patch.object(
        resume_router,
        "parse_linkedin_pdf_bytes",
        side_effect=ValueError("Could not extract text from PDF"),
    ):
        resp_400 = client.post(
            "/api/student/resumes/import-linkedin",
            files={"file": ("Profile.pdf", pdf_bytes, "application/pdf")},
        )
    assert resp_400.status_code == 400
    assert resp_400.json()["detail"] == "Could not extract text from PDF"

    check_db = TestingSessionLocal()
    try:
        assert check_db.scalars(select(Applicant)).all() == []
        assert check_db.scalars(select(LLMParsedRecord)).all() == []
        assert check_db.scalars(select(Upload)).all() == []
    finally:
        check_db.close()

    # 4. Best-effort embedding failure -> 200 with profile and generated PDF intact
    rate_limiting_storage.clear()
    with patch(
        "app.recommendation.precompute.ensure_applicant_embeddings",
        side_effect=RuntimeError("Simulated ONNX failure"),
    ):
        resp_embed_fail = client.post(
            "/api/student/resumes/import-linkedin",
            files={"file": ("Profile.pdf", pdf_bytes, "application/pdf")},
            data={"generate_pdf": "true", "label": "Resilient CV"},
        )
    assert resp_embed_fail.status_code == 200, resp_embed_fail.text
    embed_payload = resp_embed_fail.json()
    assert embed_payload["status"] == "ok"
    assert embed_payload["generated_resume"] is not None
    assert embed_payload["generated_resume"]["label"] == "Resilient CV"

    # 5. Best-effort PDF storage failure -> 200 with generated_resume=None
    rate_limiting_storage.clear()
    with (
        patch("app.recommendation.precompute.ensure_applicant_embeddings", return_value=None),
        patch.object(
            resume_router,
            "store_generated_resume",
            side_effect=UploadError(500, "Simulated storage failure"),
        ),
    ):
        resp_storage_fail = client.post(
            "/api/student/resumes/import-linkedin",
            files={"file": ("Profile.pdf", pdf_bytes, "application/pdf")},
            data={"generate_pdf": "true"},
        )
    assert resp_storage_fail.status_code == 200, resp_storage_fail.text
    storage_payload = resp_storage_fail.json()
    assert storage_payload["status"] == "ok"
    assert storage_payload["generated_resume"] is None
    assert Path(env["storage_root"]).exists()
