"""Regression tests for live-interview per-session caps, throttling, and
sanitized runner 502 errors."""

from __future__ import annotations

import datetime
import logging
import tempfile
import uuid
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import sessionmaker

from app.api_deps import get_db as live_get_db
from app.auth import get_current_user
from app.config import LIVE_INTERVIEW_CONFIG, settings
from app.core.llm_router import llm_router
from app.core.time import utcnow
from app.db import (
    Applicant,
    Base,
    CreditAccount,
    LiveSession,
    LiveSessionEvent,
    User,
)
from app.live_interview import runner_client
from app.live_interview import sessions as live_sessions_module
from app.live_interview.seed import seed_live_problems
from app.main import app, get_db
from app.routers.deps import rate_limiting_storage

STUDENT_ID = 7101
OTHER_ID = 7102

DB_PATH = Path(tempfile.gettempdir()) / f"careersync_live_limits_{uuid.uuid4().hex}.db"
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
    rate_limiting_storage.clear()
    db = TestingSessionLocal()
    db.add_all(
        [
            User(
                id=STUDENT_ID,
                email="limits_student@example.com",
                password_hash="x",
                role="student",
                name="Student",
                is_active=True,
                is_verified=True,
            ),
            User(
                id=OTHER_ID,
                email="limits_other@example.com",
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
        user_id=STUDENT_ID, applicant_id="app_limits_student", display_name="Student"
    )
    other = Applicant(user_id=OTHER_ID, applicant_id="app_limits_other", display_name="Other")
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
    db.commit()
    seed_live_problems(db)

    monkeypatch.setattr(settings, "RUNNER_URL", "")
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
        rate_limiting_storage.clear()
        app.dependency_overrides.clear()
        app.dependency_overrides.update(previous_overrides)
        db.close()
        Base.metadata.drop_all(bind=engine)


def _started_session(env, slug="rate-limiter", language="python") -> str:
    created = env["client"].post(
        "/api/live-interview/sessions", json={"problem_slug": slug, "language": language}
    )
    assert created.status_code == 200, created.text
    sid = created.json()["session_id"]
    started = env["client"].post(f"/api/live-interview/{sid}/start")
    assert started.status_code == 200, started.text
    return sid


def _snapshot_event(idx: int) -> dict:
    return {
        "type": "CODE_SNAPSHOT",
        "code": f"x = {idx}",
        "language": "python",
        "diff_summary": f"+{idx}",
    }


def test_events_rapid_batches_hit_rate_limit_429(env):
    sid = _started_session(env)
    client = env["client"]
    db = env["db"]

    statuses = []
    for i in range(25):
        resp = client.post(
            f"/api/live-interview/{sid}/events",
            json={"events": [_snapshot_event(i)]},
        )
        statuses.append(resp.status_code)

    max_req = int(LIVE_INTERVIEW_CONFIG["EVENTS_RATE_LIMIT_MAX_REQUESTS"])
    assert statuses[:max_req] == [200] * max_req
    assert statuses[max_req:] == [429] * (25 - max_req)
    db.expire_all()
    assert (
        db.scalar(select(func.count()).select_from(LiveSessionEvent).filter_by(session_id=sid))
        == max_req
    )


def test_events_per_session_cap_rejects_batch_without_partial_inserts(env, monkeypatch):
    monkeypatch.setitem(LIVE_INTERVIEW_CONFIG, "MAX_EVENTS_PER_SESSION", 5)
    sid = _started_session(env)
    client = env["client"]
    db = env["db"]

    # Insert 3 events -> 3/5 used.
    first = client.post(
        f"/api/live-interview/{sid}/events",
        json={"events": [_snapshot_event(i) for i in range(3)]},
    )
    assert first.status_code == 200, first.text

    # Batch of 3 would reach 6 > 5 -> must reject with 429 and insert 0 rows.
    over_cap = client.post(
        f"/api/live-interview/{sid}/events",
        json={"events": [_snapshot_event(i) for i in range(3, 6)]},
    )
    assert over_cap.status_code == 429
    assert "event limit" in over_cap.json()["detail"].lower()
    db.expire_all()
    assert (
        db.scalar(select(func.count()).select_from(LiveSessionEvent).filter_by(session_id=sid)) == 3
    )

    # Exact-fit batch of 2 -> 5/5 used.
    exact = client.post(
        f"/api/live-interview/{sid}/events",
        json={"events": [_snapshot_event(10), _snapshot_event(11)]},
    )
    assert exact.status_code == 200, exact.text
    db.expire_all()
    assert (
        db.scalar(select(func.count()).select_from(LiveSessionEvent).filter_by(session_id=sid)) == 5
    )

    # One more event -> 429.
    extra = client.post(
        f"/api/live-interview/{sid}/events",
        json={"events": [_snapshot_event(12)]},
    )
    assert extra.status_code == 429


def test_copilot_log_is_capped_in_record_ai_usage(env, monkeypatch):
    monkeypatch.setitem(LIVE_INTERVIEW_CONFIG, "MAX_COPILOT_LOG_ENTRIES", 4)
    sid = _started_session(env)
    client = env["client"]
    db = env["db"]

    events = [
        {
            "type": "AI_ASSIST_USED",
            "prompt": f"prompt-{i}",
            "response_summary": "ok",
            "pasted": False,
            "ts": f"00:0{i}",
        }
        for i in range(7)
    ]
    resp = client.post(f"/api/live-interview/{sid}/events", json={"events": events})
    assert resp.status_code == 200, resp.text

    db.expire_all()
    stored = db.get(LiveSession, sid)
    log = stored.notepad["copilot_log"]
    assert len(log) == 4
    assert [entry["prompt"] for entry in log] == ["prompt-3", "prompt-4", "prompt-5", "prompt-6"]


def test_execute_pacing_and_per_session_cap(env, monkeypatch):
    monkeypatch.setattr(settings, "RUNNER_URL", "http://runner.internal:8001")
    monkeypatch.setitem(LIVE_INTERVIEW_CONFIG, "MAX_EXECUTES_PER_SESSION", 2)
    sid = _started_session(env)
    client = env["client"]
    db = env["db"]

    monkeypatch.setattr(
        live_sessions_module.runner_client,
        "run_code",
        lambda *a, **k: {
            "passed": 1,
            "failed": 0,
            "exec_time_ms": 5,
            "cases": [{"name": "c1", "passed": True}],
            "console_output": "ok",
        },
    )

    first = client.post(
        f"/api/live-interview/{sid}/execute",
        json={"code": "pass", "language": "python"},
    )
    assert first.status_code == 200, first.text

    # Immediate second call hits EXECUTE_MIN_INTERVAL_SECONDS pacing (429).
    paced = client.post(
        f"/api/live-interview/{sid}/execute",
        json={"code": "pass", "language": "python"},
    )
    assert paced.status_code == 429
    assert "wait" in paced.json()["detail"].lower()

    # Backdate the CODE_RUN event so pacing passes, then reach MAX_EXECUTES_PER_SESSION.
    db.expire_all()
    for ev in db.scalars(select(LiveSessionEvent).filter_by(session_id=sid, type="CODE_RUN")).all():
        ev.created_at = utcnow() - datetime.timedelta(seconds=10)
    db.commit()

    second = client.post(
        f"/api/live-interview/{sid}/execute",
        json={"code": "pass", "language": "python"},
    )
    assert second.status_code == 200, second.text

    db.expire_all()
    for ev in db.scalars(select(LiveSessionEvent).filter_by(session_id=sid, type="CODE_RUN")).all():
        ev.created_at = utcnow() - datetime.timedelta(seconds=10)
    db.commit()

    capped = client.post(
        f"/api/live-interview/{sid}/execute",
        json={"code": "pass", "language": "python"},
    )
    assert capped.status_code == 429
    assert "execution limit" in capped.json()["detail"].lower()


def test_execute_rate_limit_blocks_rapid_failing_calls(env, monkeypatch):
    monkeypatch.setattr(settings, "RUNNER_URL", "http://runner.internal:8001")
    monkeypatch.setitem(LIVE_INTERVIEW_CONFIG, "EXECUTE_RATE_LIMIT_MAX_REQUESTS", 3)
    sid = _started_session(env)
    client = env["client"]

    def failing_run(*_a, **_k):
        raise runner_client.RunnerError("upstream failure")

    monkeypatch.setattr(live_sessions_module.runner_client, "run_code", failing_run)

    statuses = [
        client.post(
            f"/api/live-interview/{sid}/execute",
            json={"code": "pass", "language": "python"},
        ).status_code
        for _ in range(5)
    ]
    assert statuses == [502, 502, 502, 429, 429]


def test_execute_502_sanitizes_runner_url_and_upstream_body(env, monkeypatch, caplog):
    runner_canary = "http://secret-runner-canary.internal:9999"
    body_canary = "SUPER_SECRET_UPSTREAM_STACKTRACE_TOKEN"
    monkeypatch.setattr(settings, "RUNNER_URL", runner_canary)
    sid = _started_session(env)
    client = env["client"]

    # Case 1: runner_client raises httpx.ConnectError (network failure).
    runner_client.close_runner_client()
    real_client_cls = httpx.Client

    def connect_error_transport(request: httpx.Request):
        raise httpx.ConnectError(f"failed connecting to {runner_canary}", request=request)

    monkeypatch.setattr(
        runner_client.httpx,
        "Client",
        lambda *a, **k: real_client_cls(
            *a, **{**k, "transport": httpx.MockTransport(connect_error_transport)}
        ),
    )
    try:
        with caplog.at_level(logging.WARNING):
            resp1 = client.post(
                f"/api/live-interview/{sid}/execute",
                json={"code": "pass", "language": "python"},
            )
        assert resp1.status_code == 502
        detail1 = str(resp1.json().get("detail", ""))
        assert detail1 == "Code execution service is temporarily unavailable."
        assert runner_canary not in detail1
        assert runner_canary in caplog.text

        # Case 2: runner returns HTTP 500 with raw upstream body.
        runner_client.close_runner_client()
        caplog.clear()
        monkeypatch.setattr(
            runner_client.httpx,
            "Client",
            lambda *a, **k: real_client_cls(
                *a,
                **{
                    **k,
                    "transport": httpx.MockTransport(
                        lambda _req: httpx.Response(500, text=body_canary)
                    ),
                },
            ),
        )
        with caplog.at_level(logging.WARNING):
            resp2 = client.post(
                f"/api/live-interview/{sid}/execute",
                json={"code": "pass", "language": "python"},
            )
        assert resp2.status_code == 502
        detail2 = str(resp2.json().get("detail", ""))
        assert detail2 == "Code execution service is temporarily unavailable."
        assert runner_canary not in detail2
        assert body_canary not in detail2
        assert body_canary in caplog.text
    finally:
        runner_client.close_runner_client()


def test_retry_eval_enforces_cumulative_cap_across_resets(env, monkeypatch):
    sid = _started_session(env)
    client = env["client"]
    db = env["db"]

    def failing(**_kwargs):
        raise RuntimeError("provider down")

    monkeypatch.setattr(llm_router, "generate_chat_completion", failing)
    assert client.post(f"/api/live-interview/{sid}/end", json={}).status_code == 200

    max_retries = int(LIVE_INTERVIEW_CONFIG["MAX_DEBRIEF_RETRIES_PER_SESSION"])
    retry_statuses = []
    for _ in range(max_retries + 2):
        debrief = client.get(f"/api/live-interview/{sid}/debrief")
        assert debrief.status_code == 200
        assert debrief.json()["status"] == "ERROR"
        # Clear in-memory rate_limit storage to prove durability comes from EVAL_RETRY rows.
        rate_limiting_storage.clear()
        rt = client.post(f"/api/live-interview/{sid}/retry-eval")
        retry_statuses.append(rt.status_code)

    assert retry_statuses[:max_retries] == [200] * max_retries
    assert retry_statuses[max_retries:] == [429, 429]

    db.expire_all()
    assert db.scalar(
        select(func.count())
        .select_from(LiveSessionEvent)
        .filter_by(session_id=sid, type="EVAL_RETRY")
    ) == (max_retries)


def test_invalid_requests_do_not_spend_rate_limit_or_retry_quota(env, monkeypatch):
    monkeypatch.setitem(LIVE_INTERVIEW_CONFIG, "EVENTS_RATE_LIMIT_MAX_REQUESTS", 1)
    monkeypatch.setitem(LIVE_INTERVIEW_CONFIG, "RETRY_EVAL_RATE_LIMIT_MAX_REQUESTS", 1)
    monkeypatch.setitem(LIVE_INTERVIEW_CONFIG, "EXECUTE_RATE_LIMIT_MAX_REQUESTS", 1)
    monkeypatch.setattr(settings, "RUNNER_URL", "http://runner.internal:8001")
    monkeypatch.setattr(
        live_sessions_module.runner_client,
        "run_code",
        lambda *a, **k: {
            "passed": 1,
            "failed": 0,
            "exec_time_ms": 5,
            "cases": [{"name": "c1", "passed": True}],
            "console_output": "ok",
        },
    )

    client = env["client"]
    db = env["db"]

    # Create (not yet started) session: status is "created" -> 409 on /events and /execute.
    created = client.post(
        "/api/live-interview/sessions", json={"problem_slug": "rate-limiter", "language": "python"}
    )
    assert created.status_code == 200
    sid = created.json()["session_id"]

    # 404 unknown session and 409 non-active session must not exhaust quota.
    assert (
        client.post(
            f"/api/live-interview/{uuid.uuid4()}/events", json={"events": [_snapshot_event(0)]}
        ).status_code
        == 404
    )
    assert (
        client.post(
            f"/api/live-interview/{sid}/events", json={"events": [_snapshot_event(0)]}
        ).status_code
        == 409
    )
    assert (
        client.post(
            f"/api/live-interview/{sid}/execute", json={"code": "pass", "language": "python"}
        ).status_code
        == 409
    )
    assert client.post(f"/api/live-interview/{sid}/retry-eval").status_code == 409

    # 403 from another user must not exhaust owner's quota.
    env["holder"]["user"] = db.scalars(select(User).where(User.id == OTHER_ID)).first()
    assert (
        client.post(
            f"/api/live-interview/{sid}/events", json={"events": [_snapshot_event(0)]}
        ).status_code
        == 403
    )
    assert (
        client.post(
            f"/api/live-interview/{sid}/execute", json={"code": "pass", "language": "python"}
        ).status_code
        == 403
    )
    assert client.post(f"/api/live-interview/{sid}/retry-eval").status_code == 403

    # Restore owner, start session, and verify first valid /events and /execute still succeed!
    env["holder"]["user"] = db.scalars(select(User).where(User.id == STUDENT_ID)).first()
    assert client.post(f"/api/live-interview/{sid}/start").status_code == 200

    assert (
        client.post(
            f"/api/live-interview/{sid}/events", json={"events": [_snapshot_event(1)]}
        ).status_code
        == 200
    )
    assert (
        client.post(
            f"/api/live-interview/{sid}/execute", json={"code": "pass", "language": "python"}
        ).status_code
        == 200
    )


def test_rate_limit_bucket_is_shared_across_parameterized_paths():
    """Route buckets override the path so per-session IDs share one user quota."""
    from starlette.requests import Request

    from app.routers.deps import rate_limit

    def make_request(path: str) -> Request:
        return Request(
            {
                "type": "http",
                "method": "POST",
                "path": path,
                "headers": [],
                "client": ("127.0.0.1", 12345),
            }
        )

    rate_limiting_storage.clear()
    try:
        rate_limit(
            make_request("/api/live-interview/session-a/events"),
            max_requests=1,
            window=60,
            key="user:shared-bucket-test",
            bucket="live-interview/events",
        )
        with pytest.raises(Exception) as excinfo:
            rate_limit(
                make_request("/api/live-interview/session-b/events"),
                max_requests=1,
                window=60,
                key="user:shared-bucket-test",
                bucket="live-interview/events",
            )
        assert getattr(excinfo.value, "status_code", None) == 429
    finally:
        rate_limiting_storage.clear()


def test_live_event_limiters_exact_429_details_and_retry_eval_skips_interval_query(
    env, monkeypatch
):
    """Verify exact HTTP 429 messages for copilot/execute/retry-eval and that
    check_live_retry_eval_limits performs no second query when under cap."""
    from fastapi import HTTPException

    from app.live_interview.limiter import (
        check_live_copilot_limits,
        check_live_execute_limits,
        check_live_retry_eval_limits,
    )

    sid = _started_session(env)
    db = env["db"]

    monkeypatch.setitem(LIVE_INTERVIEW_CONFIG, "MAX_COPILOT_CALLS_PER_SESSION", 2)
    monkeypatch.setitem(LIVE_INTERVIEW_CONFIG, "COPILOT_MIN_INTERVAL_SECONDS", 5)
    monkeypatch.setitem(LIVE_INTERVIEW_CONFIG, "MAX_EXECUTES_PER_SESSION", 2)
    monkeypatch.setitem(LIVE_INTERVIEW_CONFIG, "EXECUTE_MIN_INTERVAL_SECONDS", 5)
    monkeypatch.setitem(LIVE_INTERVIEW_CONFIG, "MAX_DEBRIEF_RETRIES_PER_SESSION", 2)

    # Copilot: pacing detail, then cap detail.
    db.add(LiveSessionEvent(session_id=sid, type="COPILOT", payload={}, created_at=utcnow()))
    db.commit()
    with pytest.raises(HTTPException) as copilot_wait:
        check_live_copilot_limits(db, sid)
    assert copilot_wait.value.status_code == 429
    assert copilot_wait.value.detail.startswith("Please wait ")
    assert copilot_wait.value.detail.endswith("s between copilot messages.")

    db.add(LiveSessionEvent(session_id=sid, type="COPILOT", payload={}, created_at=utcnow()))
    db.commit()
    with pytest.raises(HTTPException) as copilot_cap:
        check_live_copilot_limits(db, sid)
    assert copilot_cap.value.status_code == 429
    assert copilot_cap.value.detail == "This live session has reached its copilot call limit."

    # Execute: pacing detail, then cap detail.
    db.add(LiveSessionEvent(session_id=sid, type="CODE_RUN", payload={}, created_at=utcnow()))
    db.commit()
    with pytest.raises(HTTPException) as exec_wait:
        check_live_execute_limits(db, sid)
    assert exec_wait.value.status_code == 429
    assert exec_wait.value.detail.startswith("Please wait ")
    assert exec_wait.value.detail.endswith("s between code executions.")

    db.add(LiveSessionEvent(session_id=sid, type="CODE_RUN", payload={}, created_at=utcnow()))
    db.commit()
    with pytest.raises(HTTPException) as exec_cap:
        check_live_execute_limits(db, sid)
    assert exec_cap.value.status_code == 429
    assert exec_cap.value.detail == "This live session has reached its code execution limit."

    # Retry-eval: under cap does not call db.scalars (no interval query), at cap raises exact detail.
    db.add(LiveSessionEvent(session_id=sid, type="EVAL_RETRY", payload={}, created_at=utcnow()))
    db.commit()
    scalars_called = False

    def _fail_scalars(*_args, **_kwargs):
        nonlocal scalars_called
        scalars_called = True
        raise AssertionError("check_live_retry_eval_limits should not run interval query")

    monkeypatch.setattr(db, "scalars", _fail_scalars)
    check_live_retry_eval_limits(db, sid)
    assert not scalars_called

    db.add(LiveSessionEvent(session_id=sid, type="EVAL_RETRY", payload={}, created_at=utcnow()))
    db.commit()
    with pytest.raises(HTTPException) as retry_cap:
        check_live_retry_eval_limits(db, sid)
    assert retry_cap.value.status_code == 429
    assert retry_cap.value.detail == "This live session has reached its evaluation retry limit."
