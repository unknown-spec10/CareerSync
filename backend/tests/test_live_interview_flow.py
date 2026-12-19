"""Live-interview HTTP flow (Phase 3): create/charge/reuse, ownership,
events, turn + copilot SSE, execute gate, poll-driven debrief, history.

Provider calls are stubbed at the llm_router singleton (turns/debrief modules
hold the same object); SessionLocal in turns is patched to the test engine
because streams persist through a fresh session by design.
"""

from __future__ import annotations

import asyncio
import datetime
import json
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event, func, select
from sqlalchemy.orm import sessionmaker

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.api_deps import get_db as live_get_db  # noqa: E402
from app.auth import get_current_user  # noqa: E402
from app.config import LIVE_INTERVIEW_CONFIG, settings  # noqa: E402
from app.core.credit_service import CreditService  # noqa: E402
from app.core.llm_router import llm_router  # noqa: E402
from app.core.time import utcnow  # noqa: E402
from app.db import (  # noqa: E402
    Applicant,
    Base,
    CreditAccount,
    Employer,
    Job,
    LiveDebrief,
    LiveProblem,
    LiveSession,
    LiveSessionEvent,
    LiveTurn,
    LLMParsedRecord,
    User,
)
from app.live_interview import sessions as live_sessions_module  # noqa: E402
from app.live_interview import turns as live_turns_module  # noqa: E402
from app.live_interview.seed import seed_live_problems  # noqa: E402
from app.main import app, get_db  # noqa: E402

STUDENT_ID = 1
OTHER_ID = 2

DB_PATH = Path(tempfile.gettempdir()) / f"careersync_live_flow_{uuid.uuid4().hex}.db"
engine = create_engine(
    f"sqlite:///{DB_PATH.as_posix()}",
    connect_args={"check_same_thread": False, "timeout": 30},
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


@pytest.fixture(scope="module", autouse=True)
def _dispose_db():
    yield
    engine.dispose()
    for suffix in ("", "-journal", "-wal", "-shm"):
        Path(str(DB_PATH) + suffix).unlink(missing_ok=True)


@pytest.fixture()
def env(monkeypatch):
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()
    db.add_all(
        [
            User(
                id=STUDENT_ID,
                email="student@example.com",
                password_hash="x",
                role="student",
                name="Student",
                is_active=True,
                is_verified=True,
            ),
            User(
                id=OTHER_ID,
                email="other@example.com",
                password_hash="x",
                role="student",
                name="Other",
                is_active=True,
                is_verified=True,
            ),
        ]
    )
    db.commit()
    applicant = Applicant(
        user_id=STUDENT_ID, applicant_id="app_live_student", display_name="Student"
    )
    other = Applicant(user_id=OTHER_ID, applicant_id="app_live_other", display_name="Other")
    db.add_all([applicant, other])
    db.commit()
    db.refresh(applicant)
    db.refresh(other)
    for app_row in (applicant, other):
        db.add(
            CreditAccount(
                applicant_id=app_row.id,
                current_credits=60,
                weekly_credit_limit=60,
                total_earned=60,
                total_spent=0,
                is_premium=False,
                last_refill_at=utcnow(),
                next_refill_at=utcnow() + datetime.timedelta(days=7),
            )
        )
    db.add(
        LLMParsedRecord(
            applicant_id=applicant.id,
            normalized={
                "personal": {"name": "Student"},
                "skills": [{"name": "Cache", "level": "intermediate"}],
                # Mid-level: the resume hint's difficulty band allows easy+medium,
                # so the "Cache" skill suggests the (medium) LRU problem below.
                "total_experience": "3",
                "education": [],
                "experience": [],
                "projects": [],
            },
            raw_llm_output={},
            parse_status="accepted",
            needs_review=False,
        )
    )
    db.commit()
    seed_live_problems(db)

    monkeypatch.setattr(settings, "RUNNER_URL", "")
    monkeypatch.setattr(live_turns_module, "SessionLocal", TestingSessionLocal)
    monkeypatch.setattr(
        live_sessions_module, "generate_live_ai_guru_profile", lambda *a, **k: {"ok": True}
    )

    holder = {"user": db.scalars(select(User).where(User.id == STUDENT_ID)).first()}
    previous_overrides = dict(app.dependency_overrides)

    def override_db():
        session = TestingSessionLocal()
        try:
            yield session
        finally:
            session.close()

    def override_user():
        return holder["user"]

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[live_get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user
    client = TestClient(app)
    try:
        yield {"db": db, "client": client, "applicant": applicant, "other": other, "holder": holder}
    finally:
        app.dependency_overrides.clear()
        app.dependency_overrides.update(previous_overrides)
        db.close()
        Base.metadata.drop_all(bind=engine)


def _credits(db, applicant_id) -> int:
    db.expire_all()
    account = db.scalars(select(CreditAccount).filter_by(applicant_id=applicant_id)).first()
    return account.current_credits


def _create(client, slug="rate-limiter", language="python"):
    return client.post(
        "/api/live-interview/sessions", json={"problem_slug": slug, "language": language}
    )


def _started_session(env, slug="rate-limiter", language="python"):
    created = _create(env["client"], slug, language)
    assert created.status_code == 200, created.text
    sid = created.json()["session_id"]
    started = env["client"].post(f"/api/live-interview/{sid}/start")
    assert started.status_code == 200, started.text
    return sid


def _fake_stream(chunks):
    async def fake(**_kwargs):
        for chunk in chunks:
            yield chunk

    return fake


def _debrief_payload(**overrides):
    base = {
        "executive_summary": "Steady session; all tests passed in the end.",
        "rubric": {
            "problem_solving": {"score": 4, "max": 5, "summary": "Sound approach."},
            "code_quality": {"score": 5, "max": 5, "summary": "Clean implementation."},
            "communication": {"score": 5, "max": 5, "summary": "Clear explanations."},
            "ai_collaboration": {
                "score": 2,
                "max": 5,
                "summary": "No assistant usage observed in this session.",
            },
        },
        "key_moments": [
            {
                "id": "m1",
                "timestamp": "03:00",
                "headline": "Chose deque",
                "code_diff": "",
                "note": "Good.",
            }
        ],
        "study_plan": [
            {"title": "Verify AI snippets", "detail": "State complexity before copying."}
        ],
    }
    base.update(overrides)
    return base


# ---------------------------------------------------------------------------
# Create / credits / reuse
# ---------------------------------------------------------------------------


def test_create_charges_flat_10_and_created_reuse_updates_problem(env):
    client = env["client"]
    first = _create(client, "rate-limiter", "python")
    assert first.status_code == 200, first.text
    body = first.json()
    assert body["status"] == "created"
    assert body["execution_enabled"] is False
    assert _credits(env["db"], env["applicant"].id) == 50

    # Refresh between create and start, different pick: same paid session,
    # problem/language adopted in place, no second charge.
    second = _create(client, "lru-cache", "javascript")
    assert second.status_code == 200, second.text
    assert second.json()["session_id"] == body["session_id"]
    assert second.json()["problem"]["id"] == "lru-cache"
    assert second.json()["language"] == "javascript"
    assert _credits(env["db"], env["applicant"].id) == 50

    active = client.get("/api/live-interview/active")
    assert active.json()["status"] == "created"
    assert active.json()["problem"]["id"] == "lru-cache"

    started = client.post(f"/api/live-interview/{body['session_id']}/start")
    assert started.json()["status"] == "active"

    # ACTIVE reuse also returns the paid session untouched.
    third = _create(client, "merge-intervals", "cpp")
    assert third.json()["session_id"] == body["session_id"]
    assert third.json()["problem"]["id"] == "lru-cache"
    assert _credits(env["db"], env["applicant"].id) == 50


def test_create_charge_failure_deletes_session_and_returns_402(env, monkeypatch):
    def boom(*_args, **_kwargs):
        raise RuntimeError("simulated charge failure")

    monkeypatch.setattr(CreditService, "charge_for_success", boom)
    response = _create(env["client"])
    assert response.status_code == 402, response.text
    env["db"].expire_all()
    assert env["db"].scalar(select(func.count()).select_from(LiveSession)) == 0


def test_create_insufficient_credits_returns_402_without_session(env):
    db = env["db"]
    account = db.scalars(select(CreditAccount).filter_by(applicant_id=env["applicant"].id)).first()
    account.current_credits = 5
    db.commit()

    response = _create(env["client"])
    assert response.status_code == 402, response.text
    assert "Insufficient credits" in response.text
    db.expire_all()
    assert db.scalar(select(func.count()).select_from(LiveSession)) == 0


def test_unknown_problem_and_language_are_rejected(env):
    assert _create(env["client"], "no-such-problem").status_code == 404
    assert _create(env["client"], "rate-limiter", "rust").status_code == 400


def test_ownership_404_before_403(env):
    sid = _started_session(env)
    client = env["client"]

    missing = client.post(f"/api/live-interview/{uuid.uuid4()}/start")
    assert missing.status_code == 404

    env["holder"]["user"] = env["db"].scalars(select(User).where(User.id == OTHER_ID)).first()
    forbidden = client.post(f"/api/live-interview/{sid}/abandon")
    assert forbidden.status_code == 403


def test_problems_listing_suggests_from_resume_without_gating(env):
    response = env["client"].get("/api/live-interview/problems")
    assert response.status_code == 200, response.text
    body = response.json()
    assert {p["id"] for p in body["problems"]} == {
        "rate-limiter",
        "lru-cache",
        "merge-intervals",
        "word-frequency",
        "bracket-validation",
        "top-k-stream",
        "event-bus",
        "build-order",
        "ttl-lru-cache",
        "preemptive-scheduler",
        "streaming-median",
        "top-customers",
        "ring-buffer",
        # Discussion scenarios share the bank, the picker is mode-aware.
        "notification-webhook-system",
        "rag-pipeline-architecture",
        "realtime-dashboard-architecture",
        "production-latency-incident",
        # Behavioral (STAR) scenarios share the bank too.
        "cross-functional-roadmap-conflict",
        "leading-under-ambiguity",
        "recovering-from-a-failure",
        "resolving-team-conflict",
        "prioritizing-competing-deadlines",
        "mentoring-and-raising-the-bar",
    }
    assert body["execution_enabled"] is False
    # Mid-level record + "Cache" skill -> the medium LRU problem.
    assert body["suggested_slug"] == "lru-cache"
    assert body["suggested_for_job"] is False


def test_resume_hint_respects_the_experience_band(env):
    db = env["db"]
    record = db.scalars(select(LLMParsedRecord).filter_by(applicant_id=env["applicant"].id)).first()
    original = dict(record.normalized)

    try:
        # Junior (<2y): the medium LRU problem is out of band, so the resume
        # hint suggests nothing rather than mislevelling the student.
        record.normalized = {**original, "total_experience": "1"}
        db.commit()
        body = env["client"].get("/api/live-interview/problems").json()
        assert body["suggested_slug"] is None

        # Senior (>=5y): easy problems fall out of band the same way.
        record.normalized = {
            **original,
            "total_experience": "8",
            "skills": [{"name": "Text processing", "level": "advanced"}],
        }
        db.commit()
        body = env["client"].get("/api/live-interview/problems").json()
        # word-frequency (easy) matched the keywords but not the senior band.
        assert body["suggested_slug"] is None

        # Senior + a medium/hard keyword is in band again.
        record.normalized = {
            **original,
            "total_experience": "8",
            "skills": [{"name": "Median statistics", "level": "advanced"}],
        }
        db.commit()
        body = env["client"].get("/api/live-interview/problems").json()
        assert body["suggested_slug"] == "streaming-median"
    finally:
        record.normalized = original
        db.commit()


def _add_job(
    db, *, title, required_skills, status="approved", expires=None, employer_name="Bridge Corp"
):
    """One approved, unexpired employer-owned job row for the bridge tests."""
    employer = Employer(company_name=employer_name)
    db.add(employer)
    db.commit()
    db.refresh(employer)
    job = Job(
        employer_id=employer.id,
        title=title,
        description="Role description",
        status=status,
        required_skills=required_skills,
        expires_at=expires,
    )
    db.add(job)
    db.commit()
    db.refresh(job)
    return job


def test_problems_job_hint_overrides_resume_hint(env):
    db = env["db"]
    # A role that needs API rate limiting: the job hint must beat the
    # resume's cache hint even though the parsed resume matches lru-cache.
    job = _add_job(
        db,
        title="Backend Platform Engineer",
        required_skills=[{"name": "REST APIs", "level": "advanced"}],
    )

    response = env["client"].get(f"/api/live-interview/problems?job_id={job.id}")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["suggested_slug"] == "rate-limiter"
    assert body["suggested_for_job"] is True


def test_problems_job_without_match_falls_back_to_resume_hint(env):
    db = env["db"]
    # A skill no problem's keywords claim (SQL itself now matches the
    # top-customers family, so it can no longer play the no-match role).
    job = _add_job(
        db,
        title="Data Analyst",
        required_skills=[{"name": "Spreadsheets", "level": "intermediate"}],
    )

    response = env["client"].get(f"/api/live-interview/problems?job_id={job.id}")
    assert response.status_code == 200, response.text
    body = response.json()
    # No problem keyword matched the job, so the resume hint (cache)
    # stays honest as a suggestion rather than inventing a job match.
    assert body["suggested_slug"] == "lru-cache"
    assert body["suggested_for_job"] is False


def test_problems_hidden_or_unknown_jobs_are_not_suggestible(env):
    client = env["client"]
    db = env["db"]

    expired = _add_job(
        db,
        title="API Gateway Engineer",
        required_skills=[{"name": "Rate limiting", "level": "advanced"}],
        expires=utcnow() - datetime.timedelta(days=1),
    )
    pending = _add_job(
        db,
        title="API Gateway Engineer",
        required_skills=[{"name": "Rate limiting", "level": "advanced"}],
        status="pending",
    )

    for job_id in (expired.id, pending.id, 999999):
        response = client.get(f"/api/live-interview/problems?job_id={job_id}")
        assert response.status_code == 404, (job_id, response.text)


# ---------------------------------------------------------------------------
# Events, turn, copilot
# ---------------------------------------------------------------------------


def test_events_turn_copilot_and_pacing(env, monkeypatch):
    sid = _started_session(env)
    client = env["client"]
    db = env["db"]

    events = client.post(
        f"/api/live-interview/{sid}/events",
        json={
            "events": [
                {
                    "type": "CODE_SNAPSHOT",
                    "code": "class RateLimiter: ...",
                    "language": "python",
                    "diff_summary": "+1",
                },
            ]
        },
    )
    assert events.status_code == 200, events.text

    monkeypatch.setattr(
        llm_router,
        "agenerate_chat_completion_stream",
        _fake_stream(["Hello. ", "Walk me through the eviction."]),
    )

    turn = client.post(
        f"/api/live-interview/{sid}/turn",
        json={"trigger": "USER_MESSAGE", "text": "I would use a deque."},
    )
    assert turn.status_code == 200, turn.text
    text = turn.text
    assert "event: state_sync" in text
    assert "event: token" in text
    assert "event: sentence" in text
    assert "event: turn_complete" in text
    turn_id = None
    for line in text.splitlines():
        if line.startswith("data: ") and "turn_id" in line:
            turn_id = json.loads(line[len("data: ") :])["turn_id"]
    assert turn_id

    db.expire_all()
    turns = db.scalars(select(LiveTurn).filter_by(session_id=sid).order_by(LiveTurn.id)).all()
    assert [(t.role, t.text) for t in turns] == [
        ("candidate", "I would use a deque."),
        ("interviewer", "Hello. Walk me through the eviction."),
    ]

    # Immediate second turn: 2s pacing (A2) bites.
    assert client.post(f"/api/live-interview/{sid}/turn", json={"text": "again"}).status_code == 429
    # Backdate all turns (pacing reads the newest by ts); barge-in lands.
    for past_turn in turns:
        past_turn.ts = utcnow() - datetime.timedelta(seconds=10)
    db.commit()
    barge = client.post(
        f"/api/live-interview/{sid}/turn",
        json={
            "trigger": "USER_MESSAGE",
            "text": "cutting in",
            "barge_in": {"interrupted_turn_id": turn_id, "heard_text": "Hello."},
        },
    )
    assert barge.status_code == 200, barge.text
    db.expire_all()
    first_reply = db.scalars(select(LiveTurn).filter_by(id=int(turn_id))).first()
    assert first_reply.text == "Hello. [INTERRUPTED BY CANDIDATE]"

    # Copilot: completes, logs usage; immediate repeat is paced.
    monkeypatch.setattr(
        llm_router, "agenerate_chat_completion_stream", _fake_stream(["Check the empty case."])
    )
    copilot = client.post(
        f"/api/live-interview/{sid}/copilot", json={"prompt": "how do I bound memory?"}
    )
    assert copilot.status_code == 200, copilot.text
    assert "event: complete" in copilot.text
    assert (
        client.post(f"/api/live-interview/{sid}/copilot", json={"prompt": "again"}).status_code
        == 429
    )

    db.expire_all()
    stored = db.get(LiveSession, sid)
    assert len(stored.notepad["copilot_log"]) == 1
    assert stored.notepad["code_state"]["current_code"] == "class RateLimiter: ..."


def test_turn_after_aborted_stream_does_not_stall(env, monkeypatch):
    sid = _started_session(env)
    client = env["client"]
    db = env["db"]

    async def slow_stream(**_kwargs):
        yield "Opening. "
        yield "Second sentence here."

    monkeypatch.setattr(llm_router, "agenerate_chat_completion_stream", slow_stream)
    with client.stream("POST", f"/api/live-interview/{sid}/turn", json={"text": "hi"}) as resp:
        first_lines = []
        for line in resp.iter_lines():
            first_lines.append(line)
            if "state_sync" in line or "token" in line:
                break
    assert first_lines  # stream started; closing the context aborts it

    # Backdate for pacing, then a follow-up turn must complete (lock released
    # in the aborted stream's finally, producer stopped promptly).
    db.expire_all()
    for turn in db.scalars(select(LiveTurn).filter_by(session_id=sid)).all():
        turn.ts = utcnow() - datetime.timedelta(seconds=10)
    db.commit()
    monkeypatch.setattr(
        llm_router, "agenerate_chat_completion_stream", _fake_stream(["Follow-up."])
    )
    follow = client.post(f"/api/live-interview/{sid}/turn", json={"text": "continue"})
    assert follow.status_code == 200, follow.text
    assert "event: turn_complete" in follow.text


def test_copilot_concurrent_requests_serialize_and_reject_with_429(env, monkeypatch):
    sid = _started_session(env)
    db = env["db"]

    release_stream = threading.Event()
    calls = {"n": 0}
    calls_lock = threading.Lock()
    rejected = {"n": 0}
    rejected_lock = threading.Lock()
    barrier = threading.Barrier(4)
    statuses: list[int] = []
    statuses_lock = threading.Lock()

    async def slow_copilot_stream(**_kwargs):
        with calls_lock:
            calls["n"] += 1
        while not release_stream.is_set():
            await asyncio.sleep(0.01)
        yield "Try a deque."

    monkeypatch.setattr(llm_router, "agenerate_chat_completion_stream", slow_copilot_stream)

    def send_copilot(idx: int) -> None:
        c = TestClient(app)
        barrier.wait()
        resp = c.post(f"/api/live-interview/{sid}/copilot", json={"prompt": f"hint {idx}"})
        with statuses_lock:
            statuses.append(resp.status_code)
        if resp.status_code == 429:
            with rejected_lock:
                rejected["n"] += 1
                if rejected["n"] >= 3:
                    release_stream.set()

    threads = [threading.Thread(target=send_copilot, args=(i,)) for i in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=10.0)
        assert not t.is_alive()

    assert sorted(statuses) == [200, 429, 429, 429]
    assert calls["n"] == 1

    db.expire_all()
    events = db.scalars(select(LiveSessionEvent).filter_by(session_id=sid, type="COPILOT")).all()
    assert len(events) == 1
    assert events[0].payload == {"chars": len("Try a deque.")}
    stored = db.get(LiveSession, sid)
    assert len(stored.notepad["copilot_log"]) == 1

    # Backdate pacing and confirm the lock was released cleanly.
    events[0].created_at = utcnow() - datetime.timedelta(seconds=10)
    db.commit()
    monkeypatch.setattr(
        llm_router, "agenerate_chat_completion_stream", _fake_stream(["Next hint."])
    )
    follow = env["client"].post(f"/api/live-interview/{sid}/copilot", json={"prompt": "next"})
    assert follow.status_code == 200, follow.text
    assert "event: complete" in follow.text


def test_copilot_aborted_stream_releases_lock_and_enforces_pacing(env, monkeypatch):
    sid = _started_session(env)
    client = env["client"]
    db = env["db"]

    async def slow_stream(**_kwargs):
        yield "First chunk. "
        await asyncio.sleep(30)
        yield "Second chunk."

    monkeypatch.setattr(llm_router, "agenerate_chat_completion_stream", slow_stream)
    with client.stream(
        "POST", f"/api/live-interview/{sid}/copilot", json={"prompt": "hint"}
    ) as resp:
        assert resp.status_code == 200
        saw_token = False
        for line in resp.iter_lines():
            if "event: token" in line:
                saw_token = True
                break
    assert saw_token

    # Aborted stream recorded its pacing event before streaming started and
    # released the lock in finally: immediate retry hits 2s pacing, not lock.
    immediate = client.post(f"/api/live-interview/{sid}/copilot", json={"prompt": "retry"})
    assert immediate.status_code == 429
    assert "wait" in immediate.json()["detail"].lower()

    db.expire_all()
    stored = db.get(LiveSession, sid)
    assert stored.notepad["copilot_log"] == []
    events = db.scalars(select(LiveSessionEvent).filter_by(session_id=sid, type="COPILOT")).all()
    assert len(events) == 1

    # After the 2s pacing window, a follow-up request succeeds.
    events[0].created_at = utcnow() - datetime.timedelta(seconds=10)
    db.commit()
    monkeypatch.setattr(
        llm_router, "agenerate_chat_completion_stream", _fake_stream(["Recovered."])
    )
    follow = client.post(f"/api/live-interview/{sid}/copilot", json={"prompt": "after abort"})
    assert follow.status_code == 200, follow.text
    assert "event: complete" in follow.text


def test_copilot_provider_error_releases_lock_and_enforces_pacing(env, monkeypatch):
    sid = _started_session(env)
    client = env["client"]
    db = env["db"]

    async def failing_stream(**_kwargs):
        raise RuntimeError("provider unavailable")
        yield  # pragma: no cover

    monkeypatch.setattr(llm_router, "agenerate_chat_completion_stream", failing_stream)
    resp = client.post(f"/api/live-interview/{sid}/copilot", json={"prompt": "help"})
    assert resp.status_code == 200
    assert "event: error" in resp.text

    # Lock released in finally; pacing row still blocks an immediate retry.
    immediate = client.post(f"/api/live-interview/{sid}/copilot", json={"prompt": "retry"})
    assert immediate.status_code == 429
    assert "wait" in immediate.json()["detail"].lower()

    db.expire_all()
    stored = db.get(LiveSession, sid)
    assert stored.notepad["copilot_log"] == []
    events = db.scalars(select(LiveSessionEvent).filter_by(session_id=sid, type="COPILOT")).all()
    assert len(events) == 1

    events[0].created_at = utcnow() - datetime.timedelta(seconds=10)
    db.commit()
    monkeypatch.setattr(
        llm_router, "agenerate_chat_completion_stream", _fake_stream(["Back online."])
    )
    follow = client.post(f"/api/live-interview/{sid}/copilot", json={"prompt": "try again"})
    assert follow.status_code == 200, follow.text
    assert "event: complete" in follow.text


def test_copilot_per_session_call_cap_returns_429(env, monkeypatch):
    monkeypatch.setitem(LIVE_INTERVIEW_CONFIG, "MAX_COPILOT_CALLS_PER_SESSION", 2)
    sid = _started_session(env)
    client = env["client"]
    db = env["db"]

    monkeypatch.setattr(llm_router, "agenerate_chat_completion_stream", _fake_stream(["Hint."]))
    for i in range(2):
        resp = client.post(f"/api/live-interview/{sid}/copilot", json={"prompt": f"hint {i}"})
        assert resp.status_code == 200, resp.text
        db.expire_all()
        for ev in db.scalars(
            select(LiveSessionEvent).filter_by(session_id=sid, type="COPILOT")
        ).all():
            ev.created_at = utcnow() - datetime.timedelta(seconds=10)
        db.commit()

    capped = client.post(f"/api/live-interview/{sid}/copilot", json={"prompt": "over cap"})
    assert capped.status_code == 429
    assert "limit" in capped.json()["detail"].lower()


# ---------------------------------------------------------------------------
# Execute gate
# ---------------------------------------------------------------------------


def test_execute_503_when_runner_unset(env):
    sid = _started_session(env)
    response = env["client"].post(
        f"/api/live-interview/{sid}/execute", json={"code": "x = 1", "language": "python"}
    )
    assert response.status_code == 503, response.text


def test_events_rejects_client_code_run(env):
    from app.live_interview.debrief import build_grading_context
    from app.live_interview.state import Notepad

    sid = _started_session(env)
    client = env["client"]
    db = env["db"]

    # Confirm /execute is disabled (503) when RUNNER_URL is unset
    exec_resp = client.post(
        f"/api/live-interview/{sid}/execute",
        json={"code": "pass", "language": "python"},
    )
    assert exec_resp.status_code == 503, exec_resp.text

    # Single forged CODE_RUN event must be rejected with 422
    forged = client.post(
        f"/api/live-interview/{sid}/events",
        json={"events": [{"type": "CODE_RUN", "passed": 4, "failed": 0, "exec_time_ms": 10}]},
    )
    assert forged.status_code == 422, forged.text

    # Mixed batch with a valid CODE_SNAPSHOT and a forged CODE_RUN must reject the whole batch
    mixed = client.post(
        f"/api/live-interview/{sid}/events",
        json={
            "events": [
                {
                    "type": "CODE_SNAPSHOT",
                    "code": "forged_snapshot()",
                    "language": "python",
                    "diff_summary": "+1",
                },
                {"type": "CODE_RUN", "passed": 4, "failed": 0, "exec_time_ms": 10},
            ]
        },
    )
    assert mixed.status_code == 422, mixed.text

    db.expire_all()
    assert (
        db.scalar(select(func.count()).select_from(LiveSessionEvent).filter_by(session_id=sid)) == 0
    )
    stored = db.get(LiveSession, sid)
    assert stored.notepad["execution_state"]["total_runs"] == 0
    assert stored.notepad["execution_state"]["consecutive_failures"] == 0
    assert stored.notepad["code_state"]["current_code"] != "forged_snapshot()"

    grading_ctx = build_grading_context(db, stored, Notepad(**(stored.notepad or {})))
    assert grading_ctx["total_runs"] == 0
    assert grading_ctx["best_passed"] == 0
    assert grading_ctx["total_cases"] == 0


def test_execute_with_runner_records_run(env, monkeypatch):
    monkeypatch.setattr(settings, "RUNNER_URL", "http://runner:8001")
    sid = _started_session(env)

    def fake_run(language, code, harness, timeout_ms=None, expected_case_ids=None):
        assert expected_case_ids  # host-side validation suite is passed through
        return {
            "passed": 0,
            "failed": 3,
            "exec_time_ms": 12,
            "cases": [{"name": "basic_burst", "passed": False, "error": "boom"}],
            "console_output": "out",
        }

    monkeypatch.setattr(live_sessions_module.runner_client, "run_code", fake_run)
    response = env["client"].post(
        f"/api/live-interview/{sid}/execute", json={"code": "x = 1", "language": "python"}
    )
    assert response.status_code == 200, response.text
    assert response.json()["should_trigger_interviewer"] is False  # 1st failure

    db = env["db"]
    db.expire_all()
    stored = db.get(LiveSession, sid)
    assert stored.notepad["execution_state"]["consecutive_failures"] == 1
    assert (
        db.scalar(
            select(func.count())
            .select_from(LiveSessionEvent)
            .filter_by(session_id=sid, type="CODE_RUN")
        )
        == 1
    )


# ---------------------------------------------------------------------------
# End + poll-driven debrief
# ---------------------------------------------------------------------------


def test_end_then_debrief_poll_grades_ready_and_maps_overall(env, monkeypatch):
    sid = _started_session(env)
    client = env["client"]
    calls = {"n": 0}

    def fake_completion(**kwargs):
        calls["n"] += 1
        # A1 shape: debrief passes explicit low reasoning + json_object.
        assert kwargs.get("reasoning_effort") == "low"
        assert kwargs.get("response_format") == {"type": "json_object"}
        assert kwargs.get("extra_headers") == {"x-opencode-session": sid}
        return {"content": json.dumps(_debrief_payload())}

    monkeypatch.setattr(llm_router, "generate_chat_completion", fake_completion)

    assert client.post(f"/api/live-interview/{sid}/end", json={}).json()["status"] == "evaluating"
    debrief = client.get(f"/api/live-interview/{sid}/debrief")
    assert debrief.status_code == 200, debrief.text
    body = debrief.json()
    assert body["status"] == "READY"
    assert body["rubric"]["code_quality"]["score"] == 5
    assert calls["n"] == 1

    db = env["db"]
    db.expire_all()
    stored = db.get(LiveSession, sid)
    assert stored.status == "ready"
    # (4 + 5 + 5 + 2) / 5 / 4
    assert stored.overall_score == pytest.approx(0.8)

    again = client.get(f"/api/live-interview/{sid}/debrief")
    assert again.json()["status"] == "READY"
    assert calls["n"] == 1  # stored payload, no re-grade


def test_debrief_errors_attempt_budget_then_retry(env, monkeypatch):
    sid = _started_session(env)
    client = env["client"]
    calls = {"n": 0}

    def failing(**_kwargs):
        calls["n"] += 1
        raise RuntimeError("provider down")

    monkeypatch.setattr(llm_router, "generate_chat_completion", failing)
    client.post(f"/api/live-interview/{sid}/end", json={})

    first = client.get(f"/api/live-interview/{sid}/debrief")
    assert first.json()["status"] == "ERROR"
    second = client.get(f"/api/live-interview/{sid}/debrief")
    assert second.json()["status"] == "ERROR"
    calls_after_budget = calls["n"]
    third = client.get(f"/api/live-interview/{sid}/debrief")
    assert third.json()["status"] == "ERROR"
    assert calls["n"] == calls_after_budget  # budget spent: no more provider calls

    def succeeding(**_kwargs):
        calls["n"] += 1
        return {"content": json.dumps(_debrief_payload())}

    monkeypatch.setattr(llm_router, "generate_chat_completion", succeeding)
    retry = client.post(f"/api/live-interview/{sid}/retry-eval")
    assert retry.status_code == 200, retry.text
    ready = client.get(f"/api/live-interview/{sid}/debrief")
    assert ready.json()["status"] == "READY"


def test_debrief_not_ended_for_created_and_active_without_grading(env, monkeypatch):
    client = env["client"]
    calls = {"n": 0}

    def fail_if_called(**_kwargs):
        calls["n"] += 1
        raise AssertionError("grading must not run for non-evaluating sessions")

    monkeypatch.setattr(llm_router, "generate_chat_completion", fail_if_called)

    created = client.post(
        "/api/live-interview/sessions", json={"problem_slug": "lru-cache", "language": "python"}
    )
    assert created.status_code == 200, created.text
    sid = created.json()["session_id"]

    res_created = client.get(f"/api/live-interview/{sid}/debrief")
    assert res_created.status_code == 200, res_created.text
    body_created = res_created.json()
    assert body_created["status"] == "NOT_ENDED"
    assert body_created["session_status"] == "created"
    assert calls["n"] == 0

    assert client.post(f"/api/live-interview/{sid}/start").status_code == 200
    res_active = client.get(f"/api/live-interview/{sid}/debrief")
    assert res_active.status_code == 200, res_active.text
    body_active = res_active.json()
    assert body_active["status"] == "NOT_ENDED"
    assert body_active["session_status"] == "active"
    assert calls["n"] == 0


def test_debrief_abandoned_and_retry_eval_409(env):
    sid = _started_session(env)
    client = env["client"]
    assert client.post(f"/api/live-interview/{sid}/abandon").status_code == 200

    res = client.get(f"/api/live-interview/{sid}/debrief")
    assert res.status_code == 200, res.text
    assert res.json()["status"] == "ABANDONED"

    retry = client.post(f"/api/live-interview/{sid}/retry-eval")
    assert retry.status_code == 409


def test_history_lists_sessions(env):
    sid = _started_session(env, "lru-cache", "cpp")
    rows = env["client"].get("/api/live-interview/history").json()
    assert rows[0]["session_id"] == sid
    assert rows[0]["problem_title"] == "Design an LRU Cache"
    assert rows[0]["overall_score"] is None


# ---------------------------------------------------------------------------
# Role context and dual mode
# ---------------------------------------------------------------------------


def test_problems_returns_the_role_and_ranked_reasons(env):
    db = env["db"]
    job = _add_job(
        db,
        title="Backend Engineer",
        required_skills=[
            {"name": "Redis", "level": "advanced"},
            {"name": "REST APIs", "level": "advanced"},
        ],
    )

    body = env["client"].get(f"/api/live-interview/problems?job_id={job.id}").json()

    assert body["role"]["source"] == "job"
    assert body["role"]["title"] == "Backend Engineer"
    assert body["role"]["company"] == "Bridge Corp"
    assert set(body["role"]["skills"]) == {"Redis", "REST APIs"}
    assert body["recommended_mode"] == "coding"
    top = body["ranked"][0]
    assert top["match_strength"] == "role"
    assert top["matched_skills"]
    assert "role" in top["why"].lower()
    # Every returned problem carries its mode, so the lobby can split the bank.
    assert {p["mode"] for p in body["problems"]} == {"coding", "discussion", "behavioral"}


def test_manual_role_ranks_the_bank_for_that_role(env):
    body = env["client"].get("/api/live-interview/problems?role_title=Frontend%20Engineer").json()

    assert body["role"]["source"] == "manual"
    assert body["role"]["title"] == "Frontend Engineer"
    # The catalog supplies the skill tags for a catalog role.
    assert body["role"]["skills"]
    assert body["recommended_mode"] == "coding"
    frontend = [row for row in body["ranked"] if row["id"] == "event-bus"][0]
    assert frontend["matched_skills"], frontend


def test_create_snapshots_the_role_and_a_job_delete_cannot_rewrite_it(env):
    db = env["db"]
    job = _add_job(
        db,
        title="Backend Engineer",
        required_skills=[{"name": "Redis", "level": "advanced"}],
    )

    created = env["client"].post(
        "/api/live-interview/sessions",
        json={"problem_slug": "lru-cache", "language": "python", "job_id": job.id},
    )
    assert created.status_code == 200, created.text
    body = created.json()
    assert body["mode"] == "coding"
    assert body["role"]["source"] == "job"
    assert body["role"]["title"] == "Backend Engineer"
    assert body["role"]["job_id"] == job.id

    # The posting disappears after the interview started, but the session keeps
    # the role it was created for.
    db.delete(job)
    db.commit()

    active = env["client"].get("/api/live-interview/active").json()
    assert active["role"]["title"] == "Backend Engineer"
    assert active["role"]["source"] == "job"
    history = env["client"].get("/api/live-interview/history").json()
    assert history[0]["role_title"] == "Backend Engineer"
    assert history[0]["role_context"]["skills"] == ["Redis"]


def test_role_input_is_sanitised_before_it_reaches_a_prompt(env):
    long_title = "Backend\nEngineer\x00 " + "x" * 200
    skills = ["redis", "Redis"] + [f"Skill {index}" for index in range(12)]

    created = env["client"].post(
        "/api/live-interview/sessions",
        json={
            "problem_slug": "rate-limiter",
            "language": "python",
            "role_title": long_title,
            "role_skills": skills,
        },
    )
    assert created.status_code == 200, created.text
    role = created.json()["role"]

    assert role["title"].startswith("Backend Engineer")
    assert "\n" not in role["title"] and "\x00" not in role["title"]
    assert len(role["title"]) <= 80
    assert len(role["skills"]) == 10
    assert all(len(skill) <= 40 for skill in role["skills"])
    # Case-insensitive dedupe: "redis" and "Redis" are one tag.
    assert sum(1 for skill in role["skills"] if skill.lower() == "redis") == 1


def test_discussion_mode_creates_with_notes_and_blocks_code_tools(env):
    created = env["client"].post(
        "/api/live-interview/sessions",
        json={"problem_slug": "rag-pipeline-architecture"},
    )
    assert created.status_code == 200, created.text
    body = created.json()
    assert body["mode"] == "discussion"
    assert body["language"] == "notes"
    assert body["problem"]["mode"] == "discussion"
    assert body["initial_code"] == {}

    sid = body["session_id"]
    assert env["client"].post(f"/api/live-interview/{sid}/start").status_code == 200
    copilot = env["client"].post(f"/api/live-interview/{sid}/copilot", json={"prompt": "help"})
    assert copilot.status_code == 400
    assert "discussion" in copilot.json()["detail"].lower()
    execute = env["client"].post(f"/api/live-interview/{sid}/execute", json={"code": "print(1)"})
    assert execute.status_code == 400
    assert "discussion" in execute.json()["detail"].lower()


def test_a_created_session_adopts_role_and_mode_in_place(env):
    first = _create(env["client"], "rate-limiter")
    assert first.status_code == 200
    sid = first.json()["session_id"]
    credits_before = _credits(env["db"], env["applicant"].id)

    second = env["client"].post(
        "/api/live-interview/sessions",
        json={
            "problem_slug": "rag-pipeline-architecture",
            "role_title": "ML / AI Engineer",
        },
    )
    assert second.status_code == 200, second.text
    body = second.json()
    # Same unstarted session, upgraded in place: no second charge.
    assert body["session_id"] == sid
    assert body["mode"] == "discussion"
    assert body["problem"]["id"] == "rag-pipeline-architecture"
    assert body["role"]["title"] == "ML / AI Engineer"
    assert _credits(env["db"], env["applicant"].id) == credits_before


def test_an_active_session_is_not_rewritten_by_a_new_role(env):
    sid = _started_session(env, "rate-limiter")
    before = env["client"].get("/api/live-interview/active").json()

    created = env["client"].post(
        "/api/live-interview/sessions",
        json={
            "problem_slug": "production-latency-incident",
            "role_title": "Site Reliability Engineer",
        },
    )
    assert created.status_code == 200, created.text
    body = created.json()
    assert body["session_id"] == sid
    assert body["mode"] == "coding"
    assert body["problem"]["id"] == "rate-limiter"
    assert body["role"] is None

    after = env["client"].get("/api/live-interview/active").json()
    assert after["mode"] == before["mode"] == "coding"
    assert after["role"] is None


def test_debrief_poll_names_the_mode_and_role(env):
    created = env["client"].post(
        "/api/live-interview/sessions",
        json={
            "problem_slug": "notification-webhook-system",
            "role_title": "Platform / DevOps Engineer",
        },
    )
    assert created.status_code == 200, created.text
    sid = created.json()["session_id"]

    body = env["client"].get(f"/api/live-interview/{sid}/debrief").json()
    assert body["status"] == "NOT_ENDED"
    assert body["session_status"] == "created"
    assert body["mode"] == "discussion"
    assert body["role"]["title"] == "Platform / DevOps Engineer"


def test_debrief_ready_returns_problem_code_and_transcript_without_mutating_stored_payload(
    env, monkeypatch
):
    sid = _started_session(env, "rate-limiter", "javascript")
    client = env["client"]
    db = env["db"]

    stored = db.get(LiveSession, sid)
    base_ts = stored.started_at
    db.add_all(
        [
            LiveTurn(
                session_id=sid,
                role="interviewer",
                text="Walk me through your rate limiter design.",
                ts=base_ts + datetime.timedelta(seconds=72),
            ),
            LiveTurn(
                session_id=sid,
                role="candidate",
                text="I will use a sliding window counter.",
                ts=base_ts + datetime.timedelta(seconds=125),
            ),
        ]
    )
    db.commit()

    monkeypatch.setattr(
        llm_router,
        "generate_chat_completion",
        lambda **_kwargs: {"content": json.dumps(_debrief_payload())},
    )

    final_js = "function allowRequest(userId) {\n  return true;\n}\n"
    assert (
        client.post(f"/api/live-interview/{sid}/end", json={"final_code": final_js}).status_code
        == 200
    )

    # First GET grades inline and returns review data alongside rubric.
    first = client.get(f"/api/live-interview/{sid}/debrief")
    assert first.status_code == 200, first.text
    body = first.json()
    assert body["status"] == "READY"
    assert body["problem"] == {
        "id": "rate-limiter",
        "title": "Design a Sliding-Window Rate Limiter",
        "difficulty": "medium",
        "mode": "coding",
    }
    assert body["language"] == "javascript"
    assert body["final_code"] == final_js
    assert body["transcript"] == [
        {"role": "interviewer", "text": "Walk me through your rate limiter design.", "ts": "01:12"},
        {"role": "candidate", "text": "I will use a sliding window counter.", "ts": "02:05"},
    ]

    # Stored LiveDebrief.payload stays strictly DebriefPayload (no migration needed).
    db.expire_all()
    debrief_row = db.get(LiveDebrief, sid)
    assert "transcript" not in debrief_row.payload
    assert "final_code" not in debrief_row.payload

    # Subsequent GET (cached / legacy READY row path) returns the same review data.
    cached = client.get(f"/api/live-interview/{sid}/debrief")
    assert cached.status_code == 200
    cached_body = cached.json()
    assert cached_body["problem"]["id"] == "rate-limiter"
    assert cached_body["language"] == "javascript"
    assert cached_body["final_code"] == final_js
    assert cached_body["transcript"] == body["transcript"]


def test_debrief_ready_returns_discussion_notes_and_enforces_ownership(env, monkeypatch):
    client = env["client"]
    db = env["db"]

    created = client.post(
        "/api/live-interview/sessions",
        json={"problem_slug": "rag-pipeline-architecture", "role_title": "ML / AI Engineer"},
    )
    assert created.status_code == 200, created.text
    sid = created.json()["session_id"]
    assert client.post(f"/api/live-interview/{sid}/start").status_code == 200

    notes = "Requirements:\n- Hybrid BM25 + vector search\n- Offline eval set\n"
    assert (
        client.post(f"/api/live-interview/{sid}/end", json={"final_code": notes}).status_code == 200
    )

    discussion_payload = {
        "executive_summary": "Clear system framing.",
        "rubric": {
            "problem_framing": {"score": 4, "max": 5, "summary": "Good scope."},
            "architecture_depth": {"score": 4, "max": 5, "summary": "Solid retrieval."},
            "tradeoffs_edge_cases": {"score": 3, "max": 5, "summary": "Mentioned latency."},
            "communication": {"score": 5, "max": 5, "summary": "Clear."},
        },
        "key_moments": [],
        "study_plan": [{"title": "Eval harness", "detail": "Measure recall@k."}],
    }
    monkeypatch.setattr(
        llm_router,
        "generate_chat_completion",
        lambda **_kwargs: {"content": json.dumps(discussion_payload)},
    )

    resp = client.get(f"/api/live-interview/{sid}/debrief")
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["status"] == "READY"
    assert body["mode"] == "discussion"
    assert body["language"] == "notes"
    assert body["final_code"] == notes
    assert body["problem"]["id"] == "rag-pipeline-architecture"
    assert body["problem"]["mode"] == "discussion"

    # Unknown session ID -> 404 before ownership.
    assert client.get(f"/api/live-interview/{uuid.uuid4()}/debrief").status_code == 404

    # Another student's session -> 403.
    env["holder"]["user"] = db.scalars(select(User).where(User.id == OTHER_ID)).first()
    assert client.get(f"/api/live-interview/{sid}/debrief").status_code == 403


def test_debrief_poll_commits_ready_without_calling_ai_guru(env, monkeypatch):
    sid = _started_session(env)
    client = env["client"]
    llm_calls = []
    ai_guru_calls = []

    def fake_completion(**kwargs):
        llm_calls.append(kwargs)
        return {"content": json.dumps(_debrief_payload())}

    def forbid_ai_guru(*args, **kwargs):
        ai_guru_calls.append((args, kwargs))
        raise AssertionError("generate_live_ai_guru_profile must not run during GET /debrief")

    monkeypatch.setattr(llm_router, "generate_chat_completion", fake_completion)
    monkeypatch.setattr(live_sessions_module, "generate_live_ai_guru_profile", forbid_ai_guru)

    assert client.post(f"/api/live-interview/{sid}/end", json={}).json()["status"] == "evaluating"
    resp = client.get(f"/api/live-interview/{sid}/debrief")
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["status"] == "READY"
    assert len(llm_calls) == 1
    assert ai_guru_calls == []

    db = env["db"]
    db.expire_all()
    stored = db.get(LiveSession, sid)
    assert stored.status == "ready"
    assert db.get(LiveDebrief, sid) is not None


def test_grade_debrief_commits_read_transaction_before_llm_calls(env, monkeypatch):
    from app.live_interview import debrief as live_debrief_module

    sid = _started_session(env)
    assert (
        env["client"].post(f"/api/live-interview/{sid}/end", json={}).json()["status"]
        == "evaluating"
    )

    db = TestingSessionLocal()
    try:
        session = db.get(LiveSession, sid)
        assert session is not None
        assert db.in_transaction() is True

        observed_in_tx: list[bool] = []
        attempt_counter = {"n": 0}

        def fake_completion(**_kwargs):
            attempt_counter["n"] += 1
            observed_in_tx.append(db.in_transaction())
            if attempt_counter["n"] == 1:
                return {"content": "not valid json"}
            return {"content": json.dumps(_debrief_payload())}

        monkeypatch.setattr(llm_router, "generate_chat_completion", fake_completion)
        monkeypatch.setattr(live_debrief_module.time, "sleep", lambda _s: None)

        payload_obj = live_debrief_module.grade_debrief(db, session)
        assert payload_obj.rubric["code_quality"].score == 5
        assert attempt_counter["n"] == 2
        assert observed_in_tx == [False, False], (
            f"grade_debrief held an open DB transaction during LLM call(s): {observed_in_tx}"
        )
    finally:
        db.close()


# ---------------------------------------------------------------------------
# Scalar column projection regression tests & benchmark
# ---------------------------------------------------------------------------

FORBIDDEN_BLOB_COLUMNS = ("notepad", "statement", "starter_code", "test_harness")


def test_list_problems_projects_scalar_columns_only(env):
    executed_sql: list[str] = []

    def _capture_sql(_conn, _cursor, statement, _parameters, _context, _executemany):
        executed_sql.append(statement)

    event.listen(engine, "before_cursor_execute", _capture_sql)
    try:
        resp = env["client"].get("/api/live-interview/problems")
    finally:
        event.remove(engine, "before_cursor_execute", _capture_sql)

    assert resp.status_code == 200, resp.text
    problem_queries = [sql for sql in executed_sql if "live_problems" in sql.lower()]
    assert problem_queries, "Expected at least one SQL query against live_problems"
    for sql in problem_queries:
        lowered = sql.lower()
        for col in FORBIDDEN_BLOB_COLUMNS:
            assert col not in lowered, f"Unexpected blob column {col!r} in SQL: {sql}"

    body = resp.json()
    assert len(body["problems"]) == 23
    for item in body["problems"]:
        assert set(item.keys()) == {"id", "title", "difficulty", "duration_sec", "mode"}
        assert item["mode"] in {"coding", "discussion", "behavioral"}
    assert len(body["ranked"]) == 23


def test_live_history_projects_scalar_columns_and_preserves_edge_cases(env):
    db = env["db"]
    applicant = env["applicant"]
    base_ts = utcnow()

    # Custom problem with empty mode to verify final "coding" fallback.
    fallback_problem = LiveProblem(
        id="empty-mode-fallback-problem",
        title="Fallback Mode Problem",
        statement="Large unused statement " * 200,
        difficulty="easy",
        duration_sec=1800,
        mode="",
        starter_code={"python": "pass\n" * 200},
        test_harness={"python": "assert True\n" * 200},
    )
    db.add(fallback_problem)
    db.commit()

    ready_session = LiveSession(
        applicant_id=applicant.id,
        problem_id="rate-limiter",
        status="ready",
        mode="coding",
        notepad={"code": "x = 1\n" * 1000},
        role_title="Backend Engineer",
        role_context={"title": "Backend Engineer", "skills": ["Redis"]},
        overall_score=0.85,
        created_at=base_ts,
        started_at=base_ts + datetime.timedelta(seconds=5),
        completed_at=base_ts + datetime.timedelta(minutes=20),
    )
    # Empty session mode falls back to problem mode ("discussion"); nullable fields stay None.
    nullable_session = LiveSession(
        applicant_id=applicant.id,
        problem_id="rag-pipeline-architecture",
        status="created",
        mode="",
        notepad={"code": "notes\n" * 1000},
        role_title=None,
        role_context=None,
        overall_score=None,
        created_at=base_ts - datetime.timedelta(minutes=1),
        started_at=None,
        completed_at=None,
    )
    # Both session mode and problem mode empty -> falls back to "coding".
    fallback_session = LiveSession(
        applicant_id=applicant.id,
        problem_id=fallback_problem.id,
        status="abandoned",
        mode="",
        notepad={"code": "unused\n" * 1000},
        created_at=base_ts - datetime.timedelta(minutes=2),
    )
    db.add_all([ready_session, nullable_session, fallback_session])
    db.commit()

    executed_sql: list[str] = []

    def _capture_sql(_conn, _cursor, statement, _parameters, _context, _executemany):
        executed_sql.append(statement)

    event.listen(engine, "before_cursor_execute", _capture_sql)
    try:
        resp = env["client"].get("/api/live-interview/history")
    finally:
        event.remove(engine, "before_cursor_execute", _capture_sql)

    assert resp.status_code == 200, resp.text
    history_queries = [sql for sql in executed_sql if "live_sessions" in sql.lower()]
    assert history_queries, "Expected at least one SQL query against live_sessions"
    for sql in history_queries:
        lowered = sql.lower()
        for col in FORBIDDEN_BLOB_COLUMNS:
            assert col not in lowered, f"Unexpected blob column {col!r} in SQL: {sql}"

    items = resp.json()
    assert len(items) == 3
    assert [row["session_id"] for row in items] == [
        ready_session.id,
        nullable_session.id,
        fallback_session.id,
    ]
    assert items[0] == {
        "session_id": ready_session.id,
        "status": "ready",
        "problem_id": "rate-limiter",
        "problem_title": "Design a Sliding-Window Rate Limiter",
        "difficulty": "medium",
        "mode": "coding",
        "role_title": "Backend Engineer",
        "role_context": {"title": "Backend Engineer", "skills": ["Redis"]},
        "overall_score": 0.85,
        "created_at": ready_session.created_at.isoformat(),
        "started_at": ready_session.started_at.isoformat(),
        "completed_at": ready_session.completed_at.isoformat(),
    }
    assert items[1] == {
        "session_id": nullable_session.id,
        "status": "created",
        "problem_id": "rag-pipeline-architecture",
        "problem_title": "Design an Enterprise RAG Pipeline",
        "difficulty": "medium",
        "mode": "discussion",
        "role_title": None,
        "role_context": None,
        "overall_score": None,
        "created_at": nullable_session.created_at.isoformat(),
        "started_at": None,
        "completed_at": None,
    }
    assert items[2]["problem_id"] == fallback_problem.id
    assert items[2]["mode"] == "coding"


def test_live_list_projection_payload_parity_and_latency_benchmark(env):
    db = env["db"]
    applicant = env["applicant"]
    base_ts = utcnow()
    large_notepad = {
        "phase": "coding",
        "code": "x = 1\n" * 16_000,  # ~96 KB JSON payload per session
        "copilot_log": [
            {"ts": "00:01", "prompt": "p" * 200, "snippet_copied": False, "audited": False}
            for _ in range(10)
        ],
    }
    problem_ids = list(db.scalars(select(LiveProblem.id).order_by(LiveProblem.id)).all())
    assert len(problem_ids) == 23

    # Seed 55 sessions to verify the 50-row limit alongside large notepad payloads.
    for i in range(55):
        db.add(
            LiveSession(
                applicant_id=applicant.id,
                problem_id=problem_ids[i % len(problem_ids)],
                status="ready" if i % 2 == 0 else "active",
                mode="coding" if i % 3 else "discussion",
                notepad=large_notepad,
                role_title="Backend Engineer" if i % 2 == 0 else None,
                role_context={"title": "Backend Engineer", "skills": ["Redis"]}
                if i % 2 == 0
                else None,
                overall_score=0.75 if i % 2 == 0 else None,
                created_at=base_ts - datetime.timedelta(minutes=i),
                started_at=base_ts - datetime.timedelta(minutes=i) if i % 2 == 0 else None,
                completed_at=base_ts - datetime.timedelta(minutes=i) if i % 2 == 0 else None,
            )
        )
    db.commit()

    # Verify exact payload parity between the endpoint and a full-entity ORM query.
    expected_history = [
        {
            "session_id": s.id,
            "status": s.status,
            "problem_id": p.id,
            "problem_title": p.title,
            "difficulty": p.difficulty,
            "mode": s.mode or p.mode or "coding",
            "role_title": s.role_title,
            "role_context": s.role_context,
            "overall_score": s.overall_score,
            "created_at": s.created_at.isoformat() if s.created_at else None,
            "started_at": s.started_at.isoformat() if s.started_at else None,
            "completed_at": s.completed_at.isoformat() if s.completed_at else None,
        }
        for s, p in db.execute(
            select(LiveSession, LiveProblem)
            .join(LiveProblem, LiveProblem.id == LiveSession.problem_id)
            .where(LiveSession.applicant_id == applicant.id)
            .order_by(LiveSession.created_at.desc())
            .limit(50)
        ).all()
    ]
    actual_history = env["client"].get("/api/live-interview/history").json()
    assert len(actual_history) == 50
    assert actual_history == expected_history

    expected_problems_by_id = {
        p.id: {
            "id": p.id,
            "title": p.title,
            "difficulty": p.difficulty,
            "duration_sec": p.duration_sec,
            "mode": p.mode or "coding",
        }
        for p in db.scalars(select(LiveProblem).order_by(LiveProblem.id)).all()
    }
    actual_problems = env["client"].get("/api/live-interview/problems").json()["problems"]
    assert len(actual_problems) == 23
    assert {p["id"]: p for p in actual_problems} == expected_problems_by_id

    # Benchmark full-entity vs projected scalar queries on fresh sessions.
    iterations = 5
    full_elapsed = 0.0
    projected_elapsed = 0.0
    for _ in range(iterations):
        s_full = TestingSessionLocal()
        try:
            t0 = time.perf_counter()
            s_full.execute(
                select(LiveSession, LiveProblem)
                .join(LiveProblem, LiveProblem.id == LiveSession.problem_id)
                .where(LiveSession.applicant_id == applicant.id)
                .order_by(LiveSession.created_at.desc())
                .limit(50)
            ).all()
            full_elapsed += time.perf_counter() - t0
        finally:
            s_full.close()

        s_proj = TestingSessionLocal()
        try:
            t0 = time.perf_counter()
            s_proj.execute(
                select(
                    LiveSession.id.label("session_id"),
                    LiveSession.status,
                    LiveSession.mode.label("session_mode"),
                    LiveSession.role_title,
                    LiveSession.role_context,
                    LiveSession.overall_score,
                    LiveSession.created_at,
                    LiveSession.started_at,
                    LiveSession.completed_at,
                    LiveProblem.id.label("problem_id"),
                    LiveProblem.title.label("problem_title"),
                    LiveProblem.difficulty,
                    LiveProblem.mode.label("problem_mode"),
                )
                .join(LiveProblem, LiveProblem.id == LiveSession.problem_id)
                .where(LiveSession.applicant_id == applicant.id)
                .order_by(LiveSession.created_at.desc())
                .limit(50)
            ).all()
            projected_elapsed += time.perf_counter() - t0
        finally:
            s_proj.close()

    assert projected_elapsed < full_elapsed, (
        f"Expected projected history query ({projected_elapsed:.4f}s) to be faster than "
        f"full-entity query ({full_elapsed:.4f}s)"
    )


def test_copilot_multi_turn_context_reload_and_debrief_log(env, monkeypatch):
    sid = _started_session(env)
    client = env["client"]
    db = env["db"]

    seen_payloads: list[list[dict]] = []

    async def _capturing_stream(*, messages, **_kwargs):
        seen_payloads.append(list(messages))
        if len(seen_payloads) == 1:
            yield "Use a deque for sliding-window timestamps."
        else:
            yield "Pop from the left while timestamps are older than window_sec."

    monkeypatch.setattr(llm_router, "agenerate_chat_completion_stream", _capturing_stream)

    r1 = client.post(
        f"/api/live-interview/{sid}/copilot",
        json={"prompt": "What data structure fits a sliding window?"},
    )
    assert r1.status_code == 200, r1.text
    assert "event: complete" in r1.text

    # Backdate pacing event so the second copilot call runs immediately.
    db.expire_all()
    for ev in db.scalars(select(LiveSessionEvent).filter_by(session_id=sid, type="COPILOT")).all():
        ev.created_at = utcnow() - datetime.timedelta(seconds=10)
    db.commit()

    r2 = client.post(
        f"/api/live-interview/{sid}/copilot",
        json={"prompt": "How do I evict stale entries from it?"},
    )
    assert r2.status_code == 200, r2.text
    assert "event: complete" in r2.text

    # Second model payload must include the first prompt and assistant reply.
    assert len(seen_payloads) == 2
    second_msgs = seen_payloads[1]
    assert {"role": "user", "content": "What data structure fits a sliding window?"} in second_msgs
    assert {
        "role": "assistant",
        "content": "Use a deque for sliding-window timestamps.",
    } in second_msgs
    assert second_msgs[-1] == {
        "role": "user",
        "content": "How do I evict stale entries from it?",
    }

    # Simulate copying a snippet from the first reply.
    ev_resp = client.post(
        f"/api/live-interview/{sid}/events",
        json={
            "events": [
                {
                    "type": "AI_ASSIST_USED",
                    "prompt": "What data structure fits a sliding window?",
                    "response_summary": "Use a deque",
                    "pasted": True,
                    "ts": "01:05",
                }
            ]
        },
    )
    assert ev_resp.status_code == 200

    # Reload via GET /active restores full copilot thread.
    active = client.get("/api/live-interview/active")
    assert active.status_code == 200
    active_log = active.json()["copilot_log"]
    assert len(active_log) == 2
    assert active_log[0]["prompt"] == "What data structure fits a sliding window?"
    assert active_log[0]["response"] == "Use a deque for sliding-window timestamps."
    assert active_log[0]["snippet_copied"] is True
    assert active_log[0]["ts"]
    assert active_log[1]["prompt"] == "How do I evict stale entries from it?"
    assert (
        active_log[1]["response"] == "Pop from the left while timestamps are older than window_sec."
    )

    # End session and verify GET /debrief includes copilot_log.
    assert (
        client.post(f"/api/live-interview/{sid}/end", json={"final_code": "pass"}).status_code
        == 200
    )
    from app.live_interview import sessions as live_sessions_mod
    from app.live_interview.schemas import DebriefPayload, RubricItem

    monkeypatch.setattr(
        live_sessions_mod,
        "grade_debrief",
        lambda _db, _sess: DebriefPayload(
            executive_summary="Good sliding-window reasoning.",
            rubric={
                "problem_solving": RubricItem(score=4, max=5, summary="Solid"),
                "code_quality": RubricItem(score=4, max=5, summary="Clean"),
                "communication": RubricItem(score=4, max=5, summary="Clear"),
                "ai_collaboration": RubricItem(score=3, max=5, summary="Used deque hint"),
            },
            key_moments=[],
            study_plan=[],
        ),
    )
    monkeypatch.setattr(live_sessions_mod, "generate_live_ai_guru_profile", lambda *a, **k: None)

    debrief = client.get(f"/api/live-interview/{sid}/debrief")
    assert debrief.status_code == 200
    debrief_body = debrief.json()
    assert debrief_body["status"] == "READY"
    assert len(debrief_body["copilot_log"]) == 2
    assert debrief_body["copilot_log"][0]["snippet_copied"] is True
    assert (
        debrief_body["copilot_log"][0]["response"] == "Use a deque for sliding-window timestamps."
    )


# ---------------------------------------------------------------------------
# Pause / resume lifecycle and elapsed-time exclusion
# ---------------------------------------------------------------------------


def _parse_sse_events(raw_text: str) -> list[tuple[str, dict]]:
    events: list[tuple[str, dict]] = []
    event_name = None
    for line in raw_text.splitlines():
        if line.startswith("event: "):
            event_name = line[len("event: ") :].strip()
        elif line.startswith("data: ") and event_name is not None:
            events.append((event_name, json.loads(line[len("data: ") :])))
            event_name = None
    return events


def test_pause_resume_preserves_remaining_time_across_active_and_turn(env, monkeypatch):
    client = env["client"]
    db = env["db"]
    sid = _started_session(env, "rate-limiter", "python")

    # Simulate 300s of active time before pausing.
    row = db.get(LiveSession, sid)
    assert row is not None
    t0 = utcnow() - datetime.timedelta(seconds=300)
    row.started_at = t0
    db.commit()

    paused = client.post(f"/api/live-interview/{sid}/pause")
    assert paused.status_code == 200, paused.text
    p_body = paused.json()
    assert p_body["status"] == "paused"
    assert p_body["paused_at"] is not None
    assert p_body["paused_total_sec"] == 0
    assert abs(p_body["remaining_sec"] - (row.duration_sec - 300)) <= 1

    # Idempotent pause keeps paused_at intact.
    paused_again = client.post(f"/api/live-interview/{sid}/pause")
    assert paused_again.status_code == 200
    assert paused_again.json()["paused_at"] == p_body["paused_at"]

    # Simulate a 2-minute (120s) pause by shifting started_at and paused_at back 120s.
    db.expire_all()
    row = db.get(LiveSession, sid)
    assert row is not None and row.paused_at is not None
    row.started_at = row.started_at - datetime.timedelta(seconds=120)
    row.paused_at = row.paused_at - datetime.timedelta(seconds=120)
    db.commit()

    # GET /active while paused returns the paused session with frozen remaining_sec.
    active_while_paused = client.get("/api/live-interview/active")
    assert active_while_paused.status_code == 200
    a_paused = active_while_paused.json()
    assert a_paused["status"] == "paused"
    assert a_paused["session_id"] == sid
    assert abs(a_paused["remaining_sec"] - (row.duration_sec - 300)) <= 1

    # Creating a new session while paused reuses the paid paused session (no extra charge).
    reused = _create(client, "lru-cache", "python")
    assert reused.status_code == 200
    assert reused.json()["session_id"] == sid
    assert reused.json()["status"] == "paused"
    assert _credits(db, env["applicant"].id) == 50

    # Resume folds the 120s pause into paused_total_sec and keeps remaining_sec intact.
    resumed = client.post(f"/api/live-interview/{sid}/resume")
    assert resumed.status_code == 200, resumed.text
    r_body = resumed.json()
    assert r_body["status"] == "active"
    assert r_body["paused_at"] is None
    assert abs(r_body["paused_total_sec"] - 120) <= 1
    assert abs(r_body["remaining_sec"] - (row.duration_sec - 300)) <= 1

    # GET /active after resume matches the preserved countdown.
    active_after = client.get("/api/live-interview/active")
    assert active_after.status_code == 200
    assert abs(active_after.json()["remaining_sec"] - (row.duration_sec - 300)) <= 1

    # POST /turn state_sync also excludes paused_total_sec.
    monkeypatch.setattr(
        llm_router,
        "agenerate_chat_completion_stream",
        _fake_stream(["Great, let's continue."]),
    )
    turn_resp = client.post(
        f"/api/live-interview/{sid}/turn",
        json={"trigger": "USER_MESSAGE", "text": "Back from pause."},
    )
    assert turn_resp.status_code == 200, turn_resp.text
    events = _parse_sse_events(turn_resp.text)
    state_sync = next(data for name, data in events if name == "state_sync")
    assert abs(state_sync["remaining_sec"] - (row.duration_sec - 300)) <= 2


def test_paused_session_rejects_turn_copilot_execute_events_with_409(env):
    client = env["client"]
    sid = _started_session(env, "rate-limiter", "python")

    assert client.post(f"/api/live-interview/{sid}/pause").status_code == 200

    assert (
        client.post(
            f"/api/live-interview/{sid}/turn",
            json={"trigger": "USER_MESSAGE", "text": "hello"},
        ).status_code
        == 409
    )
    assert (
        client.post(
            f"/api/live-interview/{sid}/copilot",
            json={"prompt": "hint please"},
        ).status_code
        == 409
    )
    assert (
        client.post(
            f"/api/live-interview/{sid}/execute",
            json={"code": "print(1)", "language": "python"},
        ).status_code
        == 409
    )
    assert (
        client.post(
            f"/api/live-interview/{sid}/events",
            json={
                "events": [
                    {
                        "type": "CODE_SNAPSHOT",
                        "code": "x = 1",
                        "language": "python",
                        "diff_summary": "+1",
                    }
                ]
            },
        ).status_code
        == 409
    )

    debrief = client.get(f"/api/live-interview/{sid}/debrief")
    assert debrief.status_code == 200
    assert debrief.json()["status"] == "NOT_ENDED"
    assert debrief.json()["session_status"] == "paused"


def test_end_and_abandon_accept_paused_sessions_and_invalid_pause_transitions_409(env):
    client = env["client"]
    db = env["db"]

    # Created session cannot be paused or resumed.
    created = _create(client, "rate-limiter", "python")
    assert created.status_code == 200
    created_sid = created.json()["session_id"]
    assert client.post(f"/api/live-interview/{created_sid}/pause").status_code == 409
    assert client.post(f"/api/live-interview/{created_sid}/resume").status_code == 409

    # Start, pause, then end while paused -> evaluating with finalized pause.
    assert client.post(f"/api/live-interview/{created_sid}/start").status_code == 200
    assert client.post(f"/api/live-interview/{created_sid}/pause").status_code == 200
    ended = client.post(
        f"/api/live-interview/{created_sid}/end", json={"final_code": "def f(): pass"}
    )
    assert ended.status_code == 200
    assert ended.json()["status"] == "evaluating"
    db.expire_all()
    ended_row = db.get(LiveSession, created_sid)
    assert ended_row is not None and ended_row.paused_at is None


def test_abandon_accepts_paused_session_and_clears_paused_at(env):
    client = env["client"]
    db = env["db"]

    sid = _started_session(env, "lru-cache", "python")
    assert client.post(f"/api/live-interview/{sid}/pause").status_code == 200
    abandoned = client.post(f"/api/live-interview/{sid}/abandon")
    assert abandoned.status_code == 200
    assert abandoned.json()["status"] == "abandoned"
    db.expire_all()
    abandoned_row = db.get(LiveSession, sid)
    assert abandoned_row is not None and abandoned_row.paused_at is None
    assert client.post(f"/api/live-interview/{sid}/resume").status_code == 409


def test_get_session_by_id_hydrates_owned_session_and_enforces_ownership(env):
    client = env["client"]
    db = env["db"]
    applicant = env["applicant"]
    holder = env["holder"]

    sid = _started_session(env, "rate-limiter", "python")
    credits_after_create = _credits(db, applicant.id)

    # Full hydration payload by ID, with zero additional credit charges.
    res = client.get(f"/api/live-interview/{sid}")
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["session_id"] == sid
    assert body["status"] == "active"
    assert body["problem"]["id"] == "rate-limiter"
    assert body["language"] == "python"
    assert isinstance(body["transcript"], list)
    assert isinstance(body["copilot_log"], list)
    assert "remaining_sec" in body and "duration_sec" in body
    assert _credits(db, applicant.id) == credits_after_create

    # Static GET routes must not be shadowed by /{session_id}.
    active_res = client.get("/api/live-interview/active")
    assert active_res.status_code == 200
    assert active_res.json()["session_id"] == sid
    assert client.get("/api/live-interview/history").status_code == 200
    assert client.get("/api/live-interview/problems").status_code == 200

    # Paused and terminal statuses are returned faithfully by ID.
    assert client.post(f"/api/live-interview/{sid}/pause").status_code == 200
    paused_res = client.get(f"/api/live-interview/{sid}")
    assert paused_res.status_code == 200
    assert paused_res.json()["status"] == "paused"

    assert client.post(f"/api/live-interview/{sid}/end", json={"final_code": ""}).status_code == 200
    eval_res = client.get(f"/api/live-interview/{sid}")
    assert eval_res.status_code == 200
    assert eval_res.json()["status"] == "evaluating"

    # Missing session ID returns 404.
    assert client.get("/api/live-interview/does-not-exist-999").status_code == 404

    # Another student cannot read this applicant's session (403).
    holder["user"] = db.get(User, OTHER_ID)
    assert client.get(f"/api/live-interview/{sid}").status_code == 403


def test_get_session_by_id_returns_abandoned_status(env):
    client = env["client"]
    sid = _started_session(env, "lru-cache", "python")
    assert client.post(f"/api/live-interview/{sid}/abandon").status_code == 200
    abandoned_res = client.get(f"/api/live-interview/{sid}")
    assert abandoned_res.status_code == 200
    assert abandoned_res.json()["status"] == "abandoned"


def test_discussion_whiteboard_lifecycle_and_guardrails(env, monkeypatch):
    client = env["client"]

    created = client.post(
        "/api/live-interview/sessions",
        json={"problem_slug": "notification-webhook-system", "role_title": "Backend Engineer"},
    )
    assert created.status_code == 200, created.text
    sid = created.json()["session_id"]
    assert client.post(f"/api/live-interview/{sid}/start").status_code == 200

    # Reject binary image files and oversized scenes with 422.
    bad_image = client.post(
        f"/api/live-interview/{sid}/events",
        json={
            "events": [
                {
                    "type": "WHITEBOARD_SNAPSHOT",
                    "scene_json": json.dumps(
                        {
                            "version": 1,
                            "elements": [{"id": "img1", "type": "image"}],
                        }
                    ),
                    "summary": "",
                    "element_count": 1,
                }
            ]
        },
    )
    assert bad_image.status_code == 422

    bad_files = client.post(
        f"/api/live-interview/{sid}/events",
        json={
            "events": [
                {
                    "type": "WHITEBOARD_SNAPSHOT",
                    "scene_json": json.dumps(
                        {
                            "version": 1,
                            "elements": [],
                            "files": {"f1": {"dataURL": "data:image/png;base64,AAAA"}},
                        }
                    ),
                    "summary": "",
                    "element_count": 0,
                }
            ]
        },
    )
    assert bad_files.status_code == 422

    oversized = client.post(
        f"/api/live-interview/{sid}/events",
        json={
            "events": [
                {
                    "type": "WHITEBOARD_SNAPSHOT",
                    "scene_json": json.dumps({"version": 1, "elements": [{"id": "x" * 100_005}]}),
                    "summary": "",
                    "element_count": 1,
                }
            ]
        },
    )
    assert oversized.status_code == 422

    # Valid WHITEBOARD_SNAPSHOT persists and restores on GET /active.
    scene_v1 = json.dumps(
        {
            "version": 1,
            "elements": [
                {"id": "box1", "type": "rectangle", "x": 10, "y": 10},
                {"id": "t1", "type": "text", "containerId": "box1", "text": "Webhook API"},
            ],
        }
    )
    summary_v1 = "Components: Webhook API"
    ok = client.post(
        f"/api/live-interview/{sid}/events",
        json={
            "events": [
                {
                    "type": "WHITEBOARD_SNAPSHOT",
                    "scene_json": scene_v1,
                    "summary": summary_v1,
                    "element_count": 2,
                }
            ]
        },
    )
    assert ok.status_code == 200, ok.text

    active = client.get("/api/live-interview/active")
    assert active.status_code == 200
    assert active.json()["whiteboard"] == {
        "scene_json": scene_v1,
        "summary": summary_v1,
        "element_count": 2,
    }

    # Final whiteboard on POST /end overwrites saved scene and reaches debrief prompt + response.
    scene_final = json.dumps(
        {
            "version": 1,
            "elements": [
                {"id": "box1", "type": "rectangle", "x": 10, "y": 10},
                {"id": "t1", "type": "text", "containerId": "box1", "text": "Webhook API"},
                {"id": "box2", "type": "rectangle", "x": 220, "y": 10},
                {"id": "t2", "type": "text", "containerId": "box2", "text": "Retry Queue"},
            ],
        }
    )
    summary_final = (
        "Components: Webhook API, Retry Queue\nConnections:\n- Webhook API -> Retry Queue"
    )
    ended = client.post(
        f"/api/live-interview/{sid}/end",
        json={
            "final_code": "At-least-once delivery with exponential backoff.",
            "final_whiteboard": {
                "scene_json": scene_final,
                "summary": summary_final,
                "element_count": 4,
            },
        },
    )
    assert ended.status_code == 200, ended.text

    seen_prompts: list[str] = []
    discussion_payload = {
        "executive_summary": "Strong webhook architecture with retry queue.",
        "rubric": {
            "problem_framing": {"score": 4, "max": 5, "summary": "Clear requirements."},
            "architecture_depth": {"score": 4.5, "max": 5, "summary": "Good retry queue flow."},
            "tradeoffs_edge_cases": {"score": 4, "max": 5, "summary": "Handled idempotency."},
            "communication": {"score": 4.5, "max": 5, "summary": "Well structured."},
        },
        "key_moments": [],
        "study_plan": [{"title": "DLQ replay", "detail": "Practice dead-letter queue replay."}],
    }

    def fake_debrief(**kwargs):
        seen_prompts.append(kwargs["messages"][-1]["content"])
        return {"content": json.dumps(discussion_payload)}

    monkeypatch.setattr(llm_router, "generate_chat_completion", fake_debrief)
    debrief_resp = client.get(f"/api/live-interview/{sid}/debrief")
    assert debrief_resp.status_code == 200, debrief_resp.text
    body = debrief_resp.json()
    assert body["status"] == "READY"
    assert body["whiteboard"] == {
        "scene_json": scene_final,
        "summary": summary_final,
        "element_count": 4,
    }
    assert seen_prompts and "Webhook API -> Retry Queue" in seen_prompts[0]


def test_behavioral_session_uses_notes_blocks_runner_and_copilot_and_scores_star(env, monkeypatch):
    client = env["client"]
    created = client.post(
        "/api/live-interview/sessions",
        json={
            "problem_slug": "cross-functional-roadmap-conflict",
            "language": "python",
            "role_title": "Product Manager",
        },
    )
    assert created.status_code == 200, created.text
    created_body = created.json()
    assert created_body["mode"] == "behavioral"
    assert created_body["language"] == "notes"
    sid = created_body["session_id"]

    assert client.post(f"/api/live-interview/{sid}/start").status_code == 200

    # Both code execution and AI copilot must stay blocked with mode-accurate 400 messages.
    exec_resp = client.post(
        f"/api/live-interview/{sid}/execute",
        json={"language": "python", "code": "print(1)"},
    )
    assert exec_resp.status_code == 400
    assert exec_resp.json()["detail"] == "Code execution is not available in behavioral mode."

    copilot_resp = client.post(
        f"/api/live-interview/{sid}/copilot",
        json={"prompt": "Write my answer", "current_code": ""},
    )
    assert copilot_resp.status_code == 400
    assert copilot_resp.json()["detail"] == "The AI assistant is not available in behavioral mode."

    ended = client.post(
        f"/api/live-interview/{sid}/end",
        json={"final_code": "Situation: Q3 roadmap clash.\nResult: Shipped on time."},
    )
    assert ended.status_code == 200, ended.text

    behavioral_payload = {
        "executive_summary": "Clear STAR structure with strong stakeholder alignment.",
        "rubric": {
            "story_structure_star": {"score": 4.5, "max": 5, "summary": "Well-structured STAR."},
            "ownership_impact": {"score": 4.0, "max": 5, "summary": "Clear personal actions."},
            "reflection_growth": {"score": 4.0, "max": 5, "summary": "Candid reflection."},
            "communication": {"score": 4.5, "max": 5, "summary": "Concise delivery."},
        },
        "key_moments": [
            {
                "id": "m1",
                "timestamp": "03:15",
                "headline": "Aligned engineering and design",
                "code_diff": "",
                "note": "Explained trade-off criteria clearly.",
            }
        ],
        "study_plan": [{"title": "Quantify baselines", "detail": "State pre-change metrics."}],
    }
    monkeypatch.setattr(
        llm_router,
        "generate_chat_completion",
        lambda **kwargs: {"content": json.dumps(behavioral_payload)},
    )
    debrief_resp = client.get(f"/api/live-interview/{sid}/debrief")
    assert debrief_resp.status_code == 200, debrief_resp.text
    body = debrief_resp.json()
    assert body["status"] == "READY"
    assert body["mode"] == "behavioral"
    assert set(body["rubric"].keys()) == {
        "story_structure_star",
        "ownership_impact",
        "reflection_growth",
        "communication",
    }


def test_reference_solution_hidden_until_debrief_ready_and_present_on_reopen(env, monkeypatch):
    client = env["client"]
    created = _create(client, slug="rate-limiter", language="python")
    assert created.status_code == 200, created.text
    assert "reference_solution" not in created.json()
    sid = created.json()["session_id"]

    # Active hydration and NOT_ENDED debrief must never leak reference solutions.
    for path in (
        "/api/live-interview/active",
        f"/api/live-interview/{sid}",
        f"/api/live-interview/{sid}/debrief",
    ):
        resp = client.get(path)
        assert resp.status_code == 200, resp.text
        assert "reference_solution" not in resp.json()

    assert client.post(f"/api/live-interview/{sid}/start").status_code == 200
    assert "reference_solution" not in client.get("/api/live-interview/active").json()
    assert "reference_solution" not in client.get(f"/api/live-interview/{sid}/debrief").json()

    assert client.post(f"/api/live-interview/{sid}/pause").status_code == 200
    assert "reference_solution" not in client.get("/api/live-interview/active").json()
    assert "reference_solution" not in client.get(f"/api/live-interview/{sid}/debrief").json()

    assert client.post(f"/api/live-interview/{sid}/resume").status_code == 200
    assert (
        client.post(
            f"/api/live-interview/{sid}/end",
            json={"final_code": "class RateLimiter:\n    pass\n"},
        ).status_code
        == 200
    )

    grading_calls = 0
    coding_payload = {
        "executive_summary": "Good baseline, optimize per-call cleanup.",
        "rubric": {
            "problem_solving": {"score": 4, "max": 5, "summary": "Sound logic."},
            "code_quality": {"score": 3.5, "max": 5, "summary": "Clean code."},
            "communication": {"score": 4, "max": 5, "summary": "Clear."},
            "ai_collaboration": {"score": 4, "max": 5, "summary": "Used hints well."},
        },
        "key_moments": [
            {
                "id": "m1",
                "timestamp": "00:10",
                "headline": "Outlined sliding window",
                "code_diff": "",
                "note": "Explained cutoff eviction.",
            }
        ],
        "study_plan": [{"title": "Sliding windows", "detail": "Practice deque eviction."}],
    }

    def fake_debrief(**_kwargs):
        nonlocal grading_calls
        grading_calls += 1
        return {"content": json.dumps(coding_payload)}

    monkeypatch.setattr(llm_router, "generate_chat_completion", fake_debrief)
    first = client.get(f"/api/live-interview/{sid}/debrief")
    assert first.status_code == 200, first.text
    first_body = first.json()
    assert first_body["status"] == "READY"
    ref = first_body["reference_solution"]
    assert ref is not None
    assert ref["time_complexity"] == "O(1) amortized"
    assert ref["space_complexity"]
    assert ref["summary"]
    assert ref["edge_cases"]
    assert ref["guide_markdown"]
    assert set(ref["code"]) == {"python", "javascript", "cpp"}
    assert "class RateLimiter" in ref["code"]["python"]
    assert grading_calls == 1

    # Reopening a previously completed READY debrief serves reference_solution without re-grading.
    reopened = client.get(f"/api/live-interview/{sid}/debrief")
    assert reopened.status_code == 200, reopened.text
    assert reopened.json()["status"] == "READY"
    assert reopened.json()["reference_solution"] == ref
    assert grading_calls == 1


def test_discussion_debrief_returns_model_architecture_reference(env, monkeypatch):
    client = env["client"]
    sid = _started_session(env, slug="notification-webhook-system", language="notes")
    assert "reference_solution" not in client.get("/api/live-interview/active").json()
    assert (
        client.post(
            f"/api/live-interview/{sid}/end",
            json={"final_code": "Outbox -> Kafka -> Delivery workers with DLQ."},
        ).status_code
        == 200
    )

    discussion_payload = {
        "executive_summary": "Solid webhook architecture.",
        "rubric": {
            "problem_framing": {"score": 4, "max": 5, "summary": "Clear scope."},
            "architecture_depth": {"score": 4, "max": 5, "summary": "Good components."},
            "tradeoffs_edge_cases": {"score": 4, "max": 5, "summary": "Addressed retries."},
            "communication": {"score": 4.5, "max": 5, "summary": "Structured."},
        },
        "key_moments": [],
        "study_plan": [{"title": "Tenant isolation", "detail": "Review circuit breakers."}],
    }
    monkeypatch.setattr(
        llm_router,
        "generate_chat_completion",
        lambda **_kwargs: {"content": json.dumps(discussion_payload)},
    )
    resp = client.get(f"/api/live-interview/{sid}/debrief")
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["status"] == "READY"
    ref = body["reference_solution"]
    assert ref is not None
    assert ref["code"] == {}
    assert ref["summary"]
    assert "HMAC-SHA256" in ref["guide_markdown"]
