"""SQL projection and query-count regression tests for AI Guru endpoints.

Pins the query contract so AI Guru routes never regress back to full-ORM
``LiveSession`` loads (which pull large ``notepad`` JSON blobs) or duplicate
``live_sessions`` scans during profile regeneration and coaching.
"""

from __future__ import annotations

import datetime
import json
import sys
from contextlib import contextmanager
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.api_deps import get_db as interview_get_db  # noqa: E402
from app.auth import get_current_user  # noqa: E402
from app.core.time import utcnow  # noqa: E402
from app.db import Applicant, Base, LiveDebrief, LiveProblem, LiveSession, User  # noqa: E402
from app.live_interview import ai_guru as ai_guru_module  # noqa: E402
from app.live_interview.limiter import reset_ai_guru_limits  # noqa: E402
from app.main import app  # noqa: E402

STUDENT_ID = 811
EMPTY_STUDENT_ID = 812


def _is_live_sessions_select(sql: str) -> bool:
    normalized = " ".join(sql.lower().split())
    return normalized.startswith("select ") and " from live_sessions" in normalized


@contextmanager
def _capture_sql(engine):
    statements: list[str] = []

    def _before_cursor_execute(conn, cursor, statement, parameters, context, executemany):
        statements.append(statement)

    event.listen(engine, "before_cursor_execute", _before_cursor_execute)
    try:
        yield statements
    finally:
        event.remove(engine, "before_cursor_execute", _before_cursor_execute)


@pytest.fixture()
def env(monkeypatch):
    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)
    TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)
    db = TestingSessionLocal()

    db.add_all(
        [
            User(
                id=STUDENT_ID,
                email="guru.sql@example.com",
                password_hash="x",
                role="student",
                name="SQL Student",
                is_active=True,
                is_verified=True,
            ),
            User(
                id=EMPTY_STUDENT_ID,
                email="guru.empty.sql@example.com",
                password_hash="x",
                role="student",
                name="Empty SQL Student",
                is_active=True,
                is_verified=True,
            ),
            LiveProblem(
                id="rate-limiter",
                title="Rate Limiter",
                statement="Implement a token bucket rate limiter.",
                difficulty="medium",
            ),
            LiveProblem(
                id="lru-cache",
                title="LRU Cache",
                statement="Implement an O(1) LRU cache.",
                difficulty="hard",
            ),
        ]
    )
    db.flush()

    applicant = Applicant(
        user_id=STUDENT_ID,
        applicant_id="app_" + "5" * 32,
        display_name="SQL Student",
        candidate_profile=None,
    )
    empty_applicant = Applicant(
        user_id=EMPTY_STUDENT_ID,
        applicant_id="app_" + "6" * 32,
        display_name="Empty SQL Student",
        candidate_profile=None,
    )
    db.add_all([applicant, empty_applicant])
    db.flush()

    base = utcnow() - datetime.timedelta(days=5)
    sessions = [
        LiveSession(
            id="sess-sql-1",
            applicant_id=applicant.id,
            problem_id="rate-limiter",
            status="ready",
            mode="coding",
            role_title="Backend Engineer",
            role_context={"title": "Backend Engineer", "skills": ["Python"]},
            notepad={"large_blob": "a" * 5000},
            overall_score=0.62,
            created_at=base,
            completed_at=base,
        ),
        LiveSession(
            id="sess-sql-2",
            applicant_id=applicant.id,
            problem_id="lru-cache",
            status="ready",
            mode="coding",
            role_title="Systems Engineer",
            role_context={"title": "Systems Engineer", "skills": ["C++", "Caching"]},
            notepad={"large_blob": "b" * 5000},
            overall_score=0.84,
            created_at=base + datetime.timedelta(days=2),
            completed_at=base + datetime.timedelta(days=2),
        ),
    ]
    db.add_all(sessions)
    db.add(
        LiveDebrief(
            session_id="sess-sql-2",
            payload={
                "executive_summary": "Strong data structure design.",
                "rubric": {"problem_solving": {"score": 4}},
                "study_plan": ["Review lock-free queues"],
            },
        )
    )
    db.commit()

    state = {"user_id": STUDENT_ID}

    def override_db():
        yield db

    def override_user():
        return db.scalars(select(User).where(User.id == state["user_id"])).first()

    app.dependency_overrides[interview_get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user

    monkeypatch.setattr(ai_guru_module.llm_router, "is_chat_available", lambda: True)
    monkeypatch.setattr(
        ai_guru_module,
        "_evaluate_with_llm",
        lambda **_: {
            "summary": "Methodical problem solver.",
            "strengths": ["Clear trade-off analysis"],
            "weaknesses": ["Boundary validation"],
            "technical_skills": {
                "Problem Solving": {"level": "Strong", "score_history": [0.62, 0.84]}
            },
        },
    )
    monkeypatch.setattr(
        ai_guru_module.llm_router,
        "generate_chat_completion",
        lambda **_: {"content": "Check empty inputs before finalizing your code."},
    )

    reset_ai_guru_limits()
    client = TestClient(app)
    try:
        yield {
            "client": client,
            "db": db,
            "engine": engine,
            "state": state,
            "applicant": applicant,
            "empty_applicant": empty_applicant,
            "sessions": sessions,
        }
    finally:
        reset_ai_guru_limits()
        app.dependency_overrides.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)
        engine.dispose()


@pytest.mark.parametrize("prefix", ["/api/interview", "/api/live-interview"])
def test_ai_guru_endpoints_never_select_notepad(env, prefix):
    """GET profile, POST refresh, and POST coach must never select live_sessions.notepad."""
    db = env["db"]
    applicant = env["applicant"]
    applicant.candidate_profile = {
        "summary": "Cached profile",
        "sessions_count": 2,
        "generated_from_session_id": "sess-sql-2",
        "weaknesses": ["Boundary validation"],
        "technical_skills": {"Problem Solving": {"level": "Strong", "score_history": [0.62, 0.84]}},
    }
    db.commit()
    db.expire_all()

    with _capture_sql(env["engine"]) as statements:
        r_get = env["client"].get(f"{prefix}/ai-guru")
        reset_ai_guru_limits()
        r_refresh = env["client"].post(f"{prefix}/ai-guru/refresh")
        reset_ai_guru_limits()
        r_coach = env["client"].post(
            f"{prefix}/ai-guru/coach",
            json={"question": "What should I drill next?"},
        )

    assert r_get.status_code == 200
    assert r_refresh.status_code == 200
    assert r_coach.status_code == 200
    assert not any("notepad" in stmt.lower() for stmt in statements), (
        f"Unexpected notepad selection in SQL: {[s for s in statements if 'notepad' in s.lower()]}"
    )


def test_stale_profile_regeneration_scans_live_sessions_once_plus_latest_lookup(env):
    """Stale GET /api/interview/ai-guru must reuse projected sessions without a duplicate scan."""
    db = env["db"]
    applicant = env["applicant"]
    applicant.candidate_profile = {
        "summary": "Old profile",
        "sessions_count": 1,
        "generated_from_session_id": "sess-sql-1",
    }
    db.commit()
    db.expire_all()

    with _capture_sql(env["engine"]) as statements:
        resp = env["client"].get("/api/interview/ai-guru")

    assert resp.status_code == 200
    body = resp.json()
    assert body["generated_from_session_id"] == "sess-sql-2"
    assert [link["session_id"] for link in body["session_links"]] == ["sess-sql-1", "sess-sql-2"]

    session_queries = [s for s in statements if _is_live_sessions_select(s)]
    assert len(session_queries) == 2, (
        f"Expected 1 summary scan + 1 latest-row lookup, got {len(session_queries)}: "
        f"{session_queries}"
    )
    summary_scan, latest_lookup = session_queries
    assert "notepad" not in summary_scan.lower()
    assert "role_context" not in summary_scan.lower()
    assert "notepad" not in latest_lookup.lower()
    assert "role_context" in latest_lookup.lower()
    assert "limit ?" in latest_lookup.lower() or "limit 1" in latest_lookup.lower()


def test_refresh_endpoint_scans_live_sessions_once_plus_latest_lookup(env):
    """POST /api/interview/ai-guru/refresh must reuse projected sessions without a duplicate scan."""
    env["db"].expire_all()

    with _capture_sql(env["engine"]) as statements:
        resp = env["client"].post("/api/interview/ai-guru/refresh")

    assert resp.status_code == 200
    body = resp.json()
    assert body["sessions_count"] == 2
    assert body["generated_from_session_id"] == "sess-sql-2"
    assert [link["session_id"] for link in body["session_links"]] == ["sess-sql-1", "sess-sql-2"]

    session_queries = [s for s in statements if _is_live_sessions_select(s)]
    assert len(session_queries) == 2, (
        f"Expected 1 summary scan + 1 latest-row lookup, got {len(session_queries)}: "
        f"{session_queries}"
    )
    summary_scan, latest_lookup = session_queries
    assert "notepad" not in summary_scan.lower()
    assert "role_context" not in summary_scan.lower()
    assert "notepad" not in latest_lookup.lower()
    assert "role_context" in latest_lookup.lower()
    assert "limit ?" in latest_lookup.lower() or "limit 1" in latest_lookup.lower()


def test_coach_skips_eligibility_query_when_candidate_profile_exists(env, monkeypatch):
    """POST /api/interview/ai-guru/coach executes zero eligibility queries when profile is set."""
    db = env["db"]
    applicant = env["applicant"]
    applicant.candidate_profile = {"summary": "Existing profile", "sessions_count": 2}
    db.commit()
    db.expire_all()

    # Stub answer_ai_guru_question to isolate _ai_guru_coach's eligibility check.
    from app.live_interview import sessions as live_sessions_module

    monkeypatch.setattr(
        live_sessions_module, "answer_ai_guru_question", lambda *a, **k: "Focused advice."
    )

    with _capture_sql(env["engine"]) as statements:
        resp = env["client"].post(
            "/api/interview/ai-guru/coach",
            json={"question": "How do I pace my coding round?"},
        )

    assert resp.status_code == 200
    body = resp.json()
    assert body["answer"] == "Focused advice."
    assert [m["role"] for m in body["messages"]] == ["user", "assistant"]
    session_queries = [s for s in statements if _is_live_sessions_select(s)]
    assert session_queries == [], (
        f"Expected zero live_sessions eligibility queries when profile exists, got: "
        f"{session_queries}"
    )


def test_coach_runs_zero_live_session_eligibility_queries_when_profile_empty(env, monkeypatch):
    """POST /api/interview/ai-guru/coach no longer gates on live_sessions when profile is empty."""
    from app.live_interview import sessions as live_sessions_module

    monkeypatch.setattr(
        live_sessions_module, "answer_ai_guru_question", lambda *a, **k: "Focused advice."
    )
    env["db"].expire_all()

    with _capture_sql(env["engine"]) as statements:
        resp = env["client"].post(
            "/api/interview/ai-guru/coach",
            json={"question": "How do I pace my coding round?"},
        )

    assert resp.status_code == 200
    assert resp.json()["answer"] == "Focused advice."
    session_queries = [s for s in statements if _is_live_sessions_select(s)]
    assert session_queries == []


def test_coach_allows_student_with_no_profile_and_no_sessions(env, monkeypatch):
    """POST /api/interview/ai-guru/coach allows pre-mock coaching without a live_sessions gate."""
    from app.live_interview import sessions as live_sessions_module

    monkeypatch.setattr(
        live_sessions_module, "answer_ai_guru_question", lambda *a, **k: "Pre-mock advice."
    )
    env["state"]["user_id"] = EMPTY_STUDENT_ID
    env["db"].expire_all()

    with _capture_sql(env["engine"]) as statements:
        resp = env["client"].post(
            "/api/interview/ai-guru/coach",
            json={"question": "Any tips?"},
        )

    assert resp.status_code == 200
    assert resp.json()["answer"] == "Pre-mock advice."
    session_queries = [s for s in statements if _is_live_sessions_select(s)]
    assert session_queries == []


def test_answer_ai_guru_question_projects_latest_metadata_only(env, monkeypatch):
    """answer_ai_guru_question must select only latest metadata + problem title without JSON blobs."""
    captured_messages: list[dict] = []

    def _fake_chat(**kwargs):
        captured_messages.extend(kwargs["messages"])
        return {"content": "Drill LRU edge cases."}

    monkeypatch.setattr(ai_guru_module.llm_router, "generate_chat_completion", _fake_chat)
    env["db"].expire_all()

    with _capture_sql(env["engine"]) as statements:
        answer = ai_guru_module.answer_ai_guru_question(
            env["applicant"].id, env["db"], "How do I improve?"
        )

    assert answer == "Drill LRU edge cases."
    session_queries = [s for s in statements if _is_live_sessions_select(s)]
    assert len(session_queries) == 1
    query = session_queries[0].lower()
    assert "notepad" not in query
    assert "role_context" not in query
    assert "live_problems.title" in query
    assert "limit ?" in query or "limit 1" in query

    # System prompt must include the joined problem title and debrief summary.
    system_prompt = captured_messages[0]["content"]
    assert "LRU Cache" in system_prompt
    assert "Strong data structure design." in system_prompt


def test_generate_profile_default_fallback_and_session_links_parity(env, monkeypatch):
    """Calling generate_live_ai_guru_profile without scored_sessions still avoids notepad loads."""
    captured_latest: dict = {}

    def _capture_llm(**kwargs):
        captured_latest["latest"] = json.loads(kwargs["latest_session_data"])
        captured_latest["past"] = json.loads(kwargs["past_sessions_summary"])
        return {
            "summary": "Consistent.",
            "strengths": ["Structured"],
            "weaknesses": ["Edge cases"],
        }

    monkeypatch.setattr(ai_guru_module, "_evaluate_with_llm", _capture_llm)
    env["db"].expire_all()

    with _capture_sql(env["engine"]) as statements:
        result = ai_guru_module.generate_live_ai_guru_profile(env["applicant"].id, env["db"])

    assert result is not None
    assert result["sessions_count"] == 2
    assert result["generated_from_session_id"] == "sess-sql-2"
    assert not any("notepad" in stmt.lower() for stmt in statements)
    assert captured_latest["latest"]["problem"] == "LRU Cache"
    assert captured_latest["latest"]["difficulty"] == "hard"
    assert captured_latest["latest"]["role"] == "Systems Engineer"
    assert len(captured_latest["past"]) == 1
    assert captured_latest["past"][0]["session_id"] == "sess-sql-1"

    # build_session_links must produce identical payloads for projected summaries and ORM rows.
    summaries = ai_guru_module.fetch_scored_session_summaries(env["db"], env["applicant"].id)
    orm_rows = (
        env["db"]
        .scalars(
            select(LiveSession)
            .where(
                LiveSession.applicant_id == env["applicant"].id,
                LiveSession.status == "ready",
                LiveSession.overall_score.isnot(None),
            )
            .order_by(LiveSession.completed_at.asc(), LiveSession.created_at.asc())
        )
        .all()
    )
    assert ai_guru_module.build_session_links(summaries) == ai_guru_module.build_session_links(
        orm_rows
    )
