"""The accepted-parse chain embeds once and stays best-effort.

``parse_resume_task`` used to call ``ensure_applicant_embeddings`` and then
``generate_resume_embedding_task``, which delegates to ``ensure_applicant_embeddings``
itself — the same two applicant vectors were written twice. It also has to keep a
committed, accepted parse accepted when the optional recommendation chain fails.
"""
from __future__ import annotations

import sys
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Dict

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import app.embedding_tasks as embedding_tasks  # noqa: E402
import app.resume.uploads as uploads_module  # noqa: E402
from app.core.storage import get_local_directory as real_get_local_directory  # noqa: E402,F401
from app.db import Applicant, Base  # noqa: E402
from app.resume.parse_service import ResumeParserService  # noqa: E402

engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


@pytest.fixture()
def env(tmp_path, monkeypatch):
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()
    db.add(Applicant(applicant_id="app_" + "b" * 32, display_name="Parse Chain"))
    db.commit()
    db.close()

    monkeypatch.setattr(embedding_tasks, "SessionLocal", TestingSessionLocal)

    async def fake_run_parse_async(self, applicant_root, applicant_id, db_session=None):
        return {
            "applicant_id": applicant_id,
            "normalized": {"skills": [{"name": "Python"}]},
            "flags": [],
            "needs_review": False,
            "parse_status": "accepted",
            "per_section_confidence": {"overall": 0.9},
            "overall_confidence": 0.9,
            "unrecognized_skills": [],
        }

    monkeypatch.setattr(ResumeParserService, "run_parse_async", fake_run_parse_async)

    @contextmanager
    def fake_local_directory(applicant_id):
        yield str(tmp_path)

    monkeypatch.setattr("app.core.storage.get_local_directory", fake_local_directory)
    monkeypatch.setattr(uploads_module, "persist_parse_result", lambda *a, **k: None)

    calls: Dict[str, Any] = {"embed": 0, "reco": 0}

    def fake_ensure(applicant, db):
        calls["embed"] += 1
        return {"skills": "updated", "document": "updated"}

    monkeypatch.setattr("app.recommendation.precompute.ensure_applicant_embeddings", fake_ensure)
    monkeypatch.setattr(
        embedding_tasks, "generate_recommendations_task",
        lambda embedded, applicant_id: calls.__setitem__("reco", calls["reco"] + 1) or {"ok": True},
    )

    def _must_not_run(applicant_id):
        raise AssertionError(
            "generate_resume_embedding_task re-runs ensure_applicant_embeddings"
        )

    monkeypatch.setattr(embedding_tasks, "generate_resume_embedding_task", _must_not_run)

    try:
        yield calls
    finally:
        Base.metadata.drop_all(bind=engine)


def test_an_accepted_parse_embeds_once_and_skips_the_duplicate_task(env):
    result = embedding_tasks.parse_resume_task("app_" + "b" * 32, "ignored")

    assert result["ok"] is True
    assert result["status"] == "accepted"
    assert env["embed"] == 1
    assert env["reco"] == 1


def test_a_failing_recommendation_chain_keeps_the_parse_accepted(env, monkeypatch):
    def _boom(embedded, applicant_id):
        raise RuntimeError("recommendation pipeline exploded")

    monkeypatch.setattr(embedding_tasks, "generate_recommendations_task", _boom)

    result = embedding_tasks.parse_resume_task("app_" + "b" * 32, "ignored")

    assert result["ok"] is True
    assert result["status"] == "accepted"
    assert env["embed"] == 1
