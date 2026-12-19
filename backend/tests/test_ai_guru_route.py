"""Behaviour of ``GET /api/interview/ai-guru``.

The route is a student-only read of ``Applicant.candidate_profile``: it answers
``{"status": "no_sessions", "message": ...}`` while the profile is empty and otherwise
returns the stored profile unchanged. ``test_interview_refactor_proof.py`` only proves the
path is registered (it is in ``GOLDEN_ROUTES``), so a handler returning ``{}`` — or raising
for every caller — stayed green. These tests pin the payload and the ownership boundary.
"""

from __future__ import annotations

import datetime
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.api_deps import get_db as interview_get_db  # noqa: E402
from app.auth import get_current_user  # noqa: E402
from app.core.time import utcnow  # noqa: E402
from app.db import Applicant, Base, LiveDebrief, LiveProblem, LiveSession, User  # noqa: E402
from app.live_interview import sessions as live_sessions_module  # noqa: E402
from app.main import app  # noqa: E402

URL = "/api/interview/ai-guru"

STUDENT_ID = 711  # student whose profile is empty
SEEDED_STUDENT_ID = 712  # student with a stored profile
BARE_STUDENT_ID = 713  # student with no applicant row at all
ADMIN_ID = 714

PROFILE = {
    "dimensions": {"communication": 0.8, "technical_depth": 0.55},
    "summary": "Clear explanations; system design answers stay shallow.",
    "sessions_count": 2,
}

engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


@pytest.fixture()
def env():
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()
    db.add_all(
        [
            User(
                id=STUDENT_ID,
                email="guru.empty@example.com",
                password_hash="x",
                role="student",
                name="Empty Profile",
                is_active=True,
                is_verified=True,
            ),
            User(
                id=SEEDED_STUDENT_ID,
                email="guru.seeded@example.com",
                password_hash="x",
                role="student",
                name="Seeded Profile",
                is_active=True,
                is_verified=True,
            ),
            User(
                id=BARE_STUDENT_ID,
                email="guru.bare@example.com",
                password_hash="x",
                role="student",
                name="Bare Student",
                is_active=True,
                is_verified=True,
            ),
            User(
                id=ADMIN_ID,
                email="guru.admin@example.com",
                password_hash="x",
                role="admin",
                name="AI Guru Admin",
                is_active=True,
                is_verified=True,
            ),
        ]
    )
    db.flush()
    empty_applicant = Applicant(
        user_id=STUDENT_ID,
        applicant_id="app_" + "1" * 32,
        display_name="Empty Profile",
        candidate_profile=None,
    )
    seeded_applicant = Applicant(
        user_id=SEEDED_STUDENT_ID,
        applicant_id="app_" + "2" * 32,
        display_name="Seeded Profile",
        candidate_profile=dict(PROFILE),
    )
    db.add_all([empty_applicant, seeded_applicant])
    db.commit()

    state = {"user_id": STUDENT_ID}

    def override_db():
        yield db

    def override_user():
        return db.scalars(select(User).where(User.id == state["user_id"])).first()

    app.dependency_overrides[interview_get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user
    client = TestClient(app)
    try:
        yield {
            "client": client,
            "db": db,
            "state": state,
            "applicants": {
                STUDENT_ID: empty_applicant,
                SEEDED_STUDENT_ID: seeded_applicant,
            },
        }
    finally:
        app.dependency_overrides.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)


def login_as(env, user_id):
    env["state"]["user_id"] = user_id


def _ready_session(env, session_id: str, *, score: float = 0.5) -> LiveSession:
    """One graded session, the input the route's staleness check compares to."""
    db = env["db"]
    if db.get(LiveProblem, "rate-limiter") is None:
        db.add(LiveProblem(id="rate-limiter", title="Rate Limiter", statement="s"))
        db.flush()
    applicant = db.scalars(select(Applicant).where(Applicant.user_id == SEEDED_STUDENT_ID)).first()
    row = LiveSession(
        id=session_id,
        applicant_id=applicant.id,
        problem_id="rate-limiter",
        status="ready",
        overall_score=score,
        completed_at=utcnow(),
    )
    db.add(row)
    db.commit()
    return row


# ------------------------------------------------------------------ empty profile


@pytest.mark.parametrize("empty_value", [None, {}], ids=["null", "empty-dict"])
def test_missing_profile_answers_no_sessions(env, empty_value):
    """An empty profile must send the unlock marker, not ``{}`` or a 500."""
    applicant = env["applicants"][STUDENT_ID]
    applicant.candidate_profile = empty_value
    env["db"].commit()

    login_as(env, STUDENT_ID)
    resp = env["client"].get(URL)

    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "no_sessions"
    assert isinstance(body["message"], str) and body["message"].strip()
    assert "live interview" in body["message"].lower()


# ------------------------------------------------------------------ stored profile


def test_stored_profile_is_returned_with_its_dimensions(env):
    login_as(env, SEEDED_STUDENT_ID)
    resp = env["client"].get(URL)

    assert resp.status_code == 200
    body = resp.json()
    assert body == PROFILE, "the route reads the stored profile, it does not reshape it"
    assert body["dimensions"]["communication"] == 0.8
    assert isinstance(body["dimensions"]["communication"], float)
    assert "status" not in body, "a real profile must not carry the no_sessions marker"


# ------------------------------------------------------------------ staleness backstop


def test_a_profile_built_from_the_newest_session_is_served_as_is(env, monkeypatch):
    seeded = env["applicants"][SEEDED_STUDENT_ID]
    session = _ready_session(env, "sess-newest")
    seeded.candidate_profile = {**PROFILE, "generated_from_session_id": session.id}
    env["db"].commit()

    calls = []
    monkeypatch.setattr(
        live_sessions_module,
        "generate_live_ai_guru_profile",
        lambda *args, **kwargs: calls.append(kwargs) or {"summary": "regenerated"},
    )

    login_as(env, SEEDED_STUDENT_ID)
    body = env["client"].get(URL).json()

    assert body["summary"] == PROFILE["summary"]
    assert calls == [], "a current profile must not pay for a regeneration"


def test_a_profile_older_than_the_newest_session_is_regenerated(env, monkeypatch):
    # No provenance marker: this is the seeded/legacy shape, exactly what made
    # the page show a June snapshot after three graded interviews.
    session = _ready_session(env, "sess-new")
    calls = []

    def _regenerate(applicant_id, db, latest_session_id=None):
        calls.append(latest_session_id)
        return {"summary": "fresh from the newest debrief", "sessions_count": 3}

    monkeypatch.setattr(live_sessions_module, "generate_live_ai_guru_profile", _regenerate)

    login_as(env, SEEDED_STUDENT_ID)
    body = env["client"].get(URL).json()

    assert body["summary"] == "fresh from the newest debrief"
    assert calls == [session.id], "the newest graded session is the input"


def test_a_failed_regeneration_keeps_the_stored_profile(env, monkeypatch):
    _ready_session(env, "sess-new")
    monkeypatch.setattr(live_sessions_module, "generate_live_ai_guru_profile", lambda *a, **k: None)

    login_as(env, SEEDED_STUDENT_ID)
    resp = env["client"].get(URL)

    assert resp.status_code == 200
    body = resp.json()
    # A provider hiccup must keep the stored profile dimensions/copy, while
    # deterministic session links are still attached from the graded session.
    for key, value in PROFILE.items():
        assert body[key] == value, "a provider hiccup must not blank the page"
    assert [link["session_id"] for link in body["session_links"]] == ["sess-new"]


# ------------------------------------------------------------------ ownership


def test_profile_is_scoped_to_the_caller(env):
    login_as(env, STUDENT_ID)
    assert env["client"].get(URL).json()["status"] == "no_sessions"

    login_as(env, SEEDED_STUDENT_ID)
    assert env["client"].get(URL).json() == PROFILE

    # Switching back must not leak the other student's cached profile.
    login_as(env, STUDENT_ID)
    assert env["client"].get(URL).json()["status"] == "no_sessions"


def test_non_student_is_forbidden(env):
    login_as(env, ADMIN_ID)
    assert env["client"].get(URL).status_code == 403


def test_student_without_an_applicant_row_gets_404(env):
    login_as(env, BARE_STUDENT_ID)
    resp = env["client"].get(URL)
    assert resp.status_code == 404
    assert "applicant" in resp.json()["detail"].lower()


# ------------------------------------------------------------------ concurrency


def test_concurrent_stale_ai_guru_requests_regenerate_once(tmp_path, monkeypatch):
    """Two concurrent GET /api/interview/ai-guru requests for a stale profile
    serialize on ai_guru_locks without holding an open DB transaction while
    waiting, invoke generate_live_ai_guru_profile once, and both return the
    fresh profile."""
    import threading
    from concurrent.futures import ThreadPoolExecutor

    db_file = tmp_path / "ai_guru_concurrency.db"
    local_engine = create_engine(
        f"sqlite:///{db_file.as_posix()}",
        connect_args={"check_same_thread": False, "timeout": 30},
    )
    LocalSession = sessionmaker(autocommit=False, autoflush=False, bind=local_engine)
    Base.metadata.create_all(bind=local_engine)

    seed_db = LocalSession()
    try:
        user = User(
            id=SEEDED_STUDENT_ID,
            email="guru.concurrent@example.com",
            password_hash="x",
            role="student",
            name="Concurrent Student",
            is_active=True,
            is_verified=True,
        )
        seed_db.add(user)
        seed_db.flush()
        applicant = Applicant(
            user_id=SEEDED_STUDENT_ID,
            applicant_id="app_" + "3" * 32,
            display_name="Concurrent Student",
            candidate_profile=dict(PROFILE),
        )
        seed_db.add(applicant)
        seed_db.add(LiveProblem(id="rate-limiter", title="Rate Limiter", statement="s"))
        seed_db.flush()
        seed_db.add(
            LiveSession(
                id="sess-concurrent",
                applicant_id=applicant.id,
                problem_id="rate-limiter",
                status="ready",
                overall_score=0.85,
                completed_at=utcnow(),
            )
        )
        seed_db.commit()
    finally:
        seed_db.close()

    thread_local = threading.local()
    in_tx_before_lock: list[bool] = []
    calls: list[str | None] = []
    entered = threading.Event()
    both_waiting = threading.Event()
    release = threading.Event()
    lock_waiters = {"count": 0}
    waiters_guard = threading.Lock()

    orig_acquire = live_sessions_module.ai_guru_locks.acquire_handle

    def tracked_acquire(key: str):
        session = getattr(thread_local, "db", None)
        if session is not None:
            in_tx_before_lock.append(session.in_transaction())
        with waiters_guard:
            lock_waiters["count"] += 1
            if lock_waiters["count"] == 2:
                both_waiting.set()
        return orig_acquire(key)

    def fake_generate(applicant_id: int, db, latest_session_id: str | None = None):
        calls.append(latest_session_id)
        entered.set()
        release.wait(timeout=5)
        fresh = {
            **PROFILE,
            "summary": "Fresh concurrent profile",
            "sessions_count": 3,
            "generated_from_session_id": latest_session_id,
        }
        row = db.get(Applicant, applicant_id)
        assert row is not None
        row.candidate_profile = fresh
        db.commit()
        return fresh

    def override_db():
        session = LocalSession()
        thread_local.db = session
        try:
            yield session
        finally:
            thread_local.db = None
            session.close()

    def override_user():
        return thread_local.db.query(User).filter(User.id == SEEDED_STUDENT_ID).first()

    previous_overrides = dict(app.dependency_overrides)
    monkeypatch.setattr(live_sessions_module.ai_guru_locks, "acquire_handle", tracked_acquire)
    monkeypatch.setattr(live_sessions_module, "generate_live_ai_guru_profile", fake_generate)
    app.dependency_overrides[interview_get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user

    try:

        def _fetch():
            return TestClient(app).get(URL)

        with ThreadPoolExecutor(max_workers=2) as pool:
            f1 = pool.submit(_fetch)
            f2 = pool.submit(_fetch)
            assert entered.wait(timeout=5), "first request never entered generator"
            assert both_waiting.wait(timeout=5), "second request never reached ai_guru_locks"
            release.set()
            r1 = f1.result(timeout=5)
            r2 = f2.result(timeout=5)

        assert r1.status_code == 200, r1.text
        assert r2.status_code == 200, r2.text
        assert r1.json()["summary"] == "Fresh concurrent profile"
        assert r2.json()["summary"] == "Fresh concurrent profile"
        assert r1.json()["generated_from_session_id"] == "sess-concurrent"
        assert r2.json()["generated_from_session_id"] == "sess-concurrent"
        assert calls == ["sess-concurrent"], f"expected 1 regeneration, got {calls}"
        assert in_tx_before_lock == [False, False], (
            f"expected no open DB transaction before waiting on ai_guru_locks, got {in_tx_before_lock}"
        )
    finally:
        app.dependency_overrides.clear()
        app.dependency_overrides.update(previous_overrides)
        local_engine.dispose()


# ------------------------------------------------------------------ generation_failed & links


def test_generation_failed_when_scored_session_exists_and_llm_returns_none(env, monkeypatch):
    """A student with completed sessions must never see no_sessions when LLM fails."""
    db = env["db"]
    if db.get(LiveProblem, "rate-limiter") is None:
        db.add(LiveProblem(id="rate-limiter", title="Rate Limiter", statement="s"))
        db.flush()
    empty_applicant = env["applicants"][STUDENT_ID]
    db.add(
        LiveSession(
            id="sess-failed-gen",
            applicant_id=empty_applicant.id,
            problem_id="rate-limiter",
            status="ready",
            overall_score=0.72,
            completed_at=utcnow(),
        )
    )
    db.commit()

    monkeypatch.setattr(live_sessions_module, "generate_live_ai_guru_profile", lambda *a, **k: None)

    login_as(env, STUDENT_ID)
    resp = env["client"].get(URL)

    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "generation_failed"
    assert body["sessions_count"] == 1
    assert isinstance(body["message"], str) and body["message"].strip()


def test_profile_attaches_deterministic_practice_links_and_session_links(env):
    seeded = env["applicants"][SEEDED_STUDENT_ID]
    s1 = _ready_session(env, "sess-link-1", score=0.6)
    s2 = _ready_session(env, "sess-link-2", score=0.8)
    seeded.candidate_profile = {
        "summary": "Clear explanations.",
        "sessions_count": 2,
        "generated_from_session_id": s2.id,
        "weaknesses": [
            "System design depth under time pressure",
            "Testing boundary inputs before finishing",
        ],
        "technical_skills": {
            "Problem Solving": {"level": "Strong", "score_history": [0.6, 0.8]},
        },
    }
    env["db"].commit()

    login_as(env, SEEDED_STUDENT_ID)
    resp = env["client"].get(URL)
    assert resp.status_code == 200
    body = resp.json()

    assert len(body["practice_links"]) == 2
    assert body["practice_links"][0]["mode"] == "discussion"
    assert body["practice_links"][0]["url"].startswith("/dashboard/interview?problem=")
    assert "&mode=discussion" in body["practice_links"][0]["url"]
    assert body["practice_links"][1]["problem_slug"] == "bracket-validation"
    assert (
        body["practice_links"][1]["url"]
        == "/dashboard/interview?problem=bracket-validation&mode=coding"
    )

    assert [link["session_id"] for link in body["session_links"]] == [s1.id, s2.id]
    assert body["session_links"][0]["url"] == f"/dashboard/interview/results/{s1.id}"
    assert body["session_links"][1]["url"] == f"/dashboard/interview/results/{s2.id}"


# ------------------------------------------------------------------ refresh & coach


def test_refresh_endpoint_regenerates_and_enforces_rate_limit(env, monkeypatch):
    from app.live_interview.limiter import reset_ai_guru_limits

    reset_ai_guru_limits()
    session = _ready_session(env, "sess-refresh-1")
    monkeypatch.setattr(
        live_sessions_module,
        "generate_live_ai_guru_profile",
        lambda applicant_id, db, latest_session_id=None: {
            "summary": "Refreshed profile",
            "sessions_count": 1,
            "generated_from_session_id": latest_session_id,
            "weaknesses": ["Caching eviction edge cases"],
            "technical_skills": {"Problem Solving": {"level": "Good", "score_history": [0.7]}},
        },
    )

    login_as(env, SEEDED_STUDENT_ID)
    resp = env["client"].post(f"{URL}/refresh")
    assert resp.status_code == 200
    body = resp.json()
    assert body["summary"] == "Refreshed profile"
    assert body["generated_from_session_id"] == session.id
    assert body["practice_links"][0]["problem_slug"] == "ttl-lru-cache"
    assert body["session_links"][0]["session_id"] == session.id

    # Rapid second refresh hits per-user rate limit.
    resp2 = env["client"].post(f"{URL}/refresh")
    assert resp2.status_code == 429
    reset_ai_guru_limits()


def test_refresh_endpoint_returns_503_when_llm_fails(env, monkeypatch):
    from app.live_interview.limiter import reset_ai_guru_limits

    reset_ai_guru_limits()
    _ready_session(env, "sess-refresh-fail")
    monkeypatch.setattr(live_sessions_module, "generate_live_ai_guru_profile", lambda *a, **k: None)

    login_as(env, SEEDED_STUDENT_ID)
    resp = env["client"].post(f"{URL}/refresh")
    assert resp.status_code == 503
    reset_ai_guru_limits()


def test_coach_endpoint_returns_grounded_answer_and_enforces_rate_limit(env, monkeypatch):
    from app.live_interview.limiter import reset_ai_guru_limits

    reset_ai_guru_limits()
    captured = {}

    def _fake_coach(applicant_id, db, question, history=None):
        captured["applicant_id"] = applicant_id
        captured["question"] = question
        captured["history"] = history
        return "- Pause 60 seconds to list empty and boundary inputs before declaring done."

    monkeypatch.setattr(live_sessions_module, "answer_ai_guru_question", _fake_coach)

    login_as(env, SEEDED_STUDENT_ID)
    resp = env["client"].post(
        f"{URL}/coach",
        json={
            "question": "How do I avoid rushing edge cases?",
            "history": [{"role": "user", "text": "Hi"}, {"role": "assistant", "text": "Hello!"}],
        },
    )
    assert resp.status_code == 200
    assert "60 seconds" in resp.json()["answer"]
    assert captured["question"] == "How do I avoid rushing edge cases?"
    assert len(captured["history"]) == 2

    # Rapid second coach question hits per-user rate limit.
    resp2 = env["client"].post(f"{URL}/coach", json={"question": "Another question?"})
    assert resp2.status_code == 429
    reset_ai_guru_limits()


# ------------------------------------------------------------------ multi-mode per-skill trajectories


def _seed_multimode_sessions(env):
    """Create one coding, one discussion, and one behavioral READY session with persisted debriefs."""
    db = env["db"]
    applicant = env["applicants"][SEEDED_STUDENT_ID]
    base = utcnow() - datetime.timedelta(days=6)

    problems = [
        ("rate-limiter", "Rate Limiter"),
        ("url-shortener", "URL Shortener"),
        ("conflict-resolution", "Conflict Resolution"),
    ]
    for pid, title in problems:
        if db.get(LiveProblem, pid) is None:
            db.add(LiveProblem(id=pid, title=title, statement=f"Solve {title}"))
    db.flush()

    coding = LiveSession(
        id="sess-mm-coding",
        applicant_id=applicant.id,
        problem_id="rate-limiter",
        mode="coding",
        status="ready",
        overall_score=0.8,
        created_at=base,
        completed_at=base,
    )
    discussion = LiveSession(
        id="sess-mm-discussion",
        applicant_id=applicant.id,
        problem_id="url-shortener",
        mode="discussion",
        status="ready",
        overall_score=0.75,
        created_at=base + datetime.timedelta(days=2),
        completed_at=base + datetime.timedelta(days=2),
    )
    behavioral = LiveSession(
        id="sess-mm-behavioral",
        applicant_id=applicant.id,
        problem_id="conflict-resolution",
        mode="behavioral",
        status="ready",
        overall_score=0.72,
        created_at=base + datetime.timedelta(days=4),
        completed_at=base + datetime.timedelta(days=4),
    )
    db.add_all([coding, discussion, behavioral])
    db.flush()

    db.add_all(
        [
            LiveDebrief(
                session_id=coding.id,
                payload={
                    "executive_summary": "Clean rate limiter.",
                    "rubric": {
                        "problem_solving": {"score": 4.0, "max": 5, "summary": "Good"},
                        "code_quality": {"score": 4.25, "max": 5, "summary": "Modular"},
                        "communication": {"score": 3.6, "max": 5, "summary": "Clear"},
                        "ai_collaboration": {"score": 4.0, "max": 5, "summary": "Effective"},
                    },
                },
            ),
            LiveDebrief(
                session_id=discussion.id,
                payload={
                    "executive_summary": "Solid URL shortener design.",
                    "rubric": {
                        "problem_framing": {"score": 3.5, "max": 5, "summary": "Clear scope"},
                        "architecture_depth": {"score": 3.75, "max": 5, "summary": "Good caching"},
                        "tradeoffs_edge_cases": {"score": 3.5, "max": 5, "summary": "Covered TTL"},
                        "communication": {"score": 4.0, "max": 5, "summary": "Structured"},
                    },
                },
            ),
            LiveDebrief(
                session_id=behavioral.id,
                payload={
                    "executive_summary": "Thoughtful conflict story.",
                    "rubric": {
                        "story_structure_star": {"score": 3.4, "max": 5, "summary": "Clear STAR"},
                        "ownership_impact": {"score": 3.8, "max": 5, "summary": "Owned outcome"},
                        "reflection_growth": {"score": 3.5, "max": 5, "summary": "Honest"},
                        "communication": {"score": 4.4, "max": 5, "summary": "Concise"},
                    },
                },
            ),
        ]
    )
    db.commit()
    return coding, discussion, behavioral


def test_multimode_get_derives_per_skill_entries_without_mutating_stored_profile(env):
    coding, discussion, behavioral = _seed_multimode_sessions(env)
    seeded = env["applicants"][SEEDED_STUDENT_ID]
    stored_profile = {
        "summary": "Balanced multi-mode candidate.",
        "sessions_count": 3,
        "generated_from_session_id": behavioral.id,
        "technical_skills": {
            "Code Quality": {
                "level": "Strong",
                "score_history": [0.5],  # drifted LLM value must be grounded from rubric
                "trend_summary": "Cleaner modular decomposition across coding rounds.",
            },
            "STAR Story Structure": {
                "level": "Moderate",
                "score_history": [0.68],
                "trend_summary": "Clear situation framing; sharpen measurable impact.",
            },
            "Communication": {
                "level": "Strong",
                "score_history": [0.7, 0.8, 0.9],
                "trend_summary": "Steady improvement across all interview formats.",
            },
            "Legacy Custom Skill": {
                "level": "Good",
                "score_history": [0.65],
                "trend_summary": "Mentioned in an older profile.",
            },
        },
    }
    seeded.candidate_profile = stored_profile
    env["db"].commit()

    login_as(env, SEEDED_STUDENT_ID)
    resp = env["client"].get(URL)
    assert resp.status_code == 200
    body = resp.json()

    # Backwards-compatible flat session_links remains intact in chronological order.
    assert [link["session_id"] for link in body["session_links"]] == [
        coding.id,
        discussion.id,
        behavioral.id,
    ]

    skills = body["technical_skills"]

    # Code Quality links only to the coding session, preserving LLM level & trend_summary.
    cq = skills["Code Quality"]
    assert cq["level"] == "Strong"
    assert cq["trend_summary"] == "Cleaner modular decomposition across coding rounds."
    assert cq["score_history"] == [0.85]
    assert cq["modes"] == ["coding"]
    assert len(cq["entries"]) == 1
    assert cq["entries"][0]["session_id"] == coding.id
    assert cq["entries"][0]["mode"] == "coding"
    assert cq["entries"][0]["problem_title"] == "Rate Limiter"
    assert cq["entries"][0]["score"] == 0.85
    assert cq["entries"][0]["completed_at"] == coding.completed_at.isoformat()
    assert cq["entries"][0]["url"] == f"/dashboard/interview/results/{coding.id}"

    # STAR Story Structure links only to the behavioral session.
    star = skills["STAR Story Structure"]
    assert star["level"] == "Moderate"
    assert star["score_history"] == [0.68]
    assert star["modes"] == ["behavioral"]
    assert [e["session_id"] for e in star["entries"]] == [behavioral.id]
    assert star["entries"][0]["problem_title"] == "Conflict Resolution"
    assert star["entries"][0]["url"] == f"/dashboard/interview/results/{behavioral.id}"

    # Discussion rubric skills present in debriefs are surfaced even if omitted by the LLM.
    arch = skills["Architecture & Domain Depth"]
    assert arch["score_history"] == [0.75]
    assert arch["modes"] == ["discussion"]
    assert [e["session_id"] for e in arch["entries"]] == [discussion.id]
    assert arch["entries"][0]["problem_title"] == "URL Shortener"
    assert arch["entries"][0]["url"] == f"/dashboard/interview/results/{discussion.id}"

    # Communication lists all 3 sessions in chronological completion order.
    comm = skills["Communication"]
    assert comm["level"] == "Strong"
    assert comm["trend_summary"] == "Steady improvement across all interview formats."
    assert comm["modes"] == ["coding", "discussion", "behavioral"]
    assert comm["score_history"] == [0.72, 0.8, 0.88]
    assert [e["session_id"] for e in comm["entries"]] == [
        coding.id,
        discussion.id,
        behavioral.id,
    ]
    assert [e["mode"] for e in comm["entries"]] == ["coding", "discussion", "behavioral"]
    assert [e["problem_title"] for e in comm["entries"]] == [
        "Rate Limiter",
        "URL Shortener",
        "Conflict Resolution",
    ]
    assert [e["url"] for e in comm["entries"]] == [
        f"/dashboard/interview/results/{coding.id}",
        f"/dashboard/interview/results/{discussion.id}",
        f"/dashboard/interview/results/{behavioral.id}",
    ]

    # Legacy/custom skill without rubric match has no fabricated entries or URLs.
    legacy = skills["Legacy Custom Skill"]
    assert legacy["score_history"] == [0.65]
    assert "entries" not in legacy

    # Read enrichment must never mutate the stored Applicant.candidate_profile JSON.
    env["db"].expire_all()
    persisted = (
        env["db"].scalars(select(Applicant).where(Applicant.user_id == SEEDED_STUDENT_ID)).first()
    )
    assert persisted.candidate_profile["technical_skills"]["Code Quality"]["score_history"] == [0.5]
    assert "entries" not in persisted.candidate_profile["technical_skills"]["Code Quality"]


def test_multimode_get_enriches_missing_or_empty_technical_skills(env):
    coding, discussion, behavioral = _seed_multimode_sessions(env)
    seeded = env["applicants"][SEEDED_STUDENT_ID]
    seeded.candidate_profile = {
        "summary": "Profile without skill trajectories.",
        "sessions_count": 3,
        "generated_from_session_id": behavioral.id,
    }
    env["db"].commit()

    login_as(env, SEEDED_STUDENT_ID)
    resp = env["client"].get(URL)
    assert resp.status_code == 200, resp.text
    body = resp.json()

    skills = body["technical_skills"]
    assert [e["session_id"] for e in skills["Code Quality"]["entries"]] == [coding.id]
    assert [e["session_id"] for e in skills["Architecture & Domain Depth"]["entries"]] == [
        discussion.id
    ]
    assert [e["session_id"] for e in skills["Communication"]["entries"]] == [
        coding.id,
        discussion.id,
        behavioral.id,
    ]
    assert all(
        entry["url"].startswith("/dashboard/interview/results/")
        for entry in skills["Communication"]["entries"]
    )

    # An explicitly empty dict is enriched as well, and the stored JSON stays untouched.
    seeded.candidate_profile = {
        "summary": "Profile with empty trajectories.",
        "sessions_count": 3,
        "generated_from_session_id": behavioral.id,
        "technical_skills": {},
    }
    env["db"].commit()
    resp_empty = env["client"].get(URL)
    assert resp_empty.status_code == 200, resp_empty.text
    assert resp_empty.json()["technical_skills"]["Code Quality"]["entries"]
    env["db"].expire_all()
    persisted = (
        env["db"].scalars(select(Applicant).where(Applicant.user_id == SEEDED_STUDENT_ID)).first()
    )
    assert persisted.candidate_profile["technical_skills"] == {}


def test_multimode_refresh_attaches_per_skill_entries(env, monkeypatch):
    from app.live_interview.limiter import reset_ai_guru_limits

    reset_ai_guru_limits()
    coding, discussion, behavioral = _seed_multimode_sessions(env)
    monkeypatch.setattr(
        live_sessions_module,
        "generate_live_ai_guru_profile",
        lambda applicant_id, db, latest_session_id=None, scored_sessions=None: {
            "summary": "Refreshed multi-mode profile.",
            "sessions_count": 3,
            "generated_from_session_id": latest_session_id,
            "technical_skills": {
                "Code Quality": {
                    "level": "Strong",
                    "score_history": [0.85],
                    "trend_summary": "Solid code structure.",
                },
                "STAR Story Structure": {
                    "level": "Moderate",
                    "score_history": [0.68],
                    "trend_summary": "Clear STAR framing.",
                },
                "Communication": {
                    "level": "Strong",
                    "score_history": [0.72, 0.8, 0.88],
                    "trend_summary": "Consistent pacing.",
                },
            },
        },
    )

    login_as(env, SEEDED_STUDENT_ID)
    resp = env["client"].post(f"{URL}/refresh")
    assert resp.status_code == 200
    body = resp.json()

    assert [e["session_id"] for e in body["technical_skills"]["Code Quality"]["entries"]] == [
        coding.id
    ]
    assert [
        e["session_id"] for e in body["technical_skills"]["STAR Story Structure"]["entries"]
    ] == [behavioral.id]
    assert [e["session_id"] for e in body["technical_skills"]["Communication"]["entries"]] == [
        coding.id,
        discussion.id,
        behavioral.id,
    ]
    reset_ai_guru_limits()
