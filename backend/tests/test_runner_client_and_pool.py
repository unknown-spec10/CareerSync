"""Tests for releasing the DB session around runner calls and pooling the sync runner client."""

from __future__ import annotations

import threading
import time
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, select, text
from sqlalchemy.exc import TimeoutError as SATimeoutError
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import QueuePool

from app.api_deps import get_db as live_get_db
from app.auth import get_current_user
from app.config import LIVE_INTERVIEW_CONFIG, settings
from app.db import Applicant, Base, LiveProblem, LiveSession, LiveSessionEvent, User
from app.live_interview import runner_client
from app.live_interview import sessions as live_sessions_module
from app.live_interview.seed import seed_live_problems
from app.main import app, get_db


@pytest.fixture()
def pooled_env(tmp_path, monkeypatch):
    """File-backed SQLite database with a QueuePool matching PG_POOL_SIZE=3, PG_MAX_OVERFLOW=4."""
    db_file = tmp_path / "pool_test.db"
    pool_engine = create_engine(
        f"sqlite:///{db_file.as_posix()}",
        connect_args={"check_same_thread": False, "timeout": 30},
        poolclass=QueuePool,
        pool_size=3,
        max_overflow=4,
        pool_timeout=0.15,
    )
    Base.metadata.create_all(bind=pool_engine)
    SessionMaker = sessionmaker(autocommit=False, autoflush=False, bind=pool_engine)

    seed_db = SessionMaker()
    user = User(
        id=9001,
        email="pool_student@example.com",
        password_hash="x",
        role="student",
        name="Pool Student",
        is_active=True,
        is_verified=True,
    )
    seed_db.add(user)
    seed_db.flush()
    applicant = Applicant(
        user_id=user.id,
        applicant_id="app_pool_student",
        display_name="Pool Student",
    )
    seed_db.add(applicant)
    seed_db.commit()
    seed_live_problems(seed_db)

    problem = seed_db.scalars(select(LiveProblem)).first()
    assert problem is not None
    session_id = "pool-session-1"
    seed_db.add(
        LiveSession(
            id=session_id,
            applicant_id=applicant.id,
            problem_id=problem.id,
            mode="coding",
            status="active",
            notepad={"code_state": {"language": "python", "current_code": ""}},
        )
    )
    seed_db.commit()
    seed_db.close()

    monkeypatch.setattr(settings, "RUNNER_URL", "http://runner.local:8001")

    captured_sessions: list = []
    prev_overrides = dict(app.dependency_overrides)

    def override_db():
        db = SessionMaker()
        captured_sessions.append(db)
        try:
            yield db
        finally:
            db.close()

    def override_user():
        return SimpleNamespace(id=9001, role="student", is_active=True)

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[live_get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user

    try:
        yield {
            "engine": pool_engine,
            "SessionMaker": SessionMaker,
            "session_id": session_id,
            "captured_sessions": captured_sessions,
        }
    finally:
        app.dependency_overrides.clear()
        app.dependency_overrides.update(prev_overrides)
        pool_engine.dispose()


def test_execute_releases_db_session_before_runner_call(pooled_env, monkeypatch):
    """db must have no active transaction or checked-out pool connection during run_code."""
    pool_engine = pooled_env["engine"]
    session_id = pooled_env["session_id"]
    captured_sessions = pooled_env["captured_sessions"]

    observed: dict[str, object] = {}

    def spy_run_code(language, code, harness, timeout_ms=None, expected_case_ids=None):
        req_db = captured_sessions[-1]
        observed["in_transaction"] = req_db.in_transaction()
        observed["checkedout"] = pool_engine.pool.checkedout()
        observed["language"] = language
        observed["expected_case_ids"] = expected_case_ids
        return {
            "passed": 2,
            "failed": 0,
            "exec_time_ms": 15,
            "cases": [{"name": "c1", "passed": True}],
            "console_output": "all passed",
        }

    monkeypatch.setattr(live_sessions_module.runner_client, "run_code", spy_run_code)

    client = TestClient(app)
    resp = client.post(
        f"/api/live-interview/{session_id}/execute",
        json={"code": "def solve(): return 1", "language": "python"},
    )
    assert resp.status_code == 200, resp.text
    assert observed["in_transaction"] is False
    assert observed["checkedout"] == 0
    assert observed["language"] == "python"
    assert isinstance(observed["expected_case_ids"], list)
    assert pool_engine.pool.checkedout() == 0

    verify_db = pooled_env["SessionMaker"]()
    try:
        stored = verify_db.get(LiveSession, session_id)
        assert stored is not None
        assert stored.notepad["execution_state"]["total_runs"] == 1
        assert stored.notepad["execution_state"]["consecutive_failures"] == 0
        assert (
            verify_db.scalar(
                select(func.count())
                .select_from(LiveSessionEvent)
                .filter_by(session_id=session_id, type="CODE_RUN")
            )
            == 1
        )
    finally:
        verify_db.close()


def test_execute_runner_error_returns_502_without_holding_db_or_mutating_notepad(
    pooled_env, monkeypatch
):
    """A runner failure returns 502, holds no DB connection, and leaves the notepad untouched."""
    pool_engine = pooled_env["engine"]
    session_id = pooled_env["session_id"]
    captured_sessions = pooled_env["captured_sessions"]
    observed: dict[str, object] = {}

    def failing_run_code(language, code, harness, timeout_ms=None, expected_case_ids=None):
        req_db = captured_sessions[-1]
        observed["in_transaction"] = req_db.in_transaction()
        observed["checkedout"] = pool_engine.pool.checkedout()
        raise runner_client.RunnerError("cadence-runner timed out")

    monkeypatch.setattr(live_sessions_module.runner_client, "run_code", failing_run_code)

    client = TestClient(app)
    resp = client.post(
        f"/api/live-interview/{session_id}/execute",
        json={"code": "while True: pass", "language": "python"},
    )
    assert resp.status_code == 502
    assert resp.json()["detail"] == "Code execution service is temporarily unavailable."
    assert "cadence-runner timed out" not in resp.json()["detail"]
    assert observed["in_transaction"] is False
    assert observed["checkedout"] == 0
    assert pool_engine.pool.checkedout() == 0

    verify_db = pooled_env["SessionMaker"]()
    try:
        stored = verify_db.get(LiveSession, session_id)
        assert stored is not None
        assert stored.notepad.get("execution_state", {}).get("total_runs", 0) == 0
        assert (
            verify_db.scalar(
                select(func.count())
                .select_from(LiveSessionEvent)
                .filter_by(session_id=session_id, type="CODE_RUN")
            )
            == 0
        )
    finally:
        verify_db.close()


def test_concurrent_slow_execute_does_not_exhaust_7_connection_pool(pooled_env, monkeypatch):
    """8 simultaneous slow runner calls on a 7-connection pool produce 0 TimeoutErrors."""
    pool_engine = pooled_env["engine"]
    session_id = pooled_env["session_id"]
    concurrent_runs = 8
    runner_delay_s = 0.3

    def slow_run_code(language, code, harness, timeout_ms=None, expected_case_ids=None):
        time.sleep(runner_delay_s)
        return {
            "passed": 1,
            "failed": 0,
            "exec_time_ms": int(runner_delay_s * 1000),
            "cases": [{"name": "c1", "passed": True}],
            "console_output": "ok",
        }

    monkeypatch.setattr(live_sessions_module.runner_client, "run_code", slow_run_code)
    # Executes now serialize per session; disable pacing/cap so all 8 calls still run
    # and this test keeps measuring that waiting/active requests do not hold DB connections.
    monkeypatch.setitem(LIVE_INTERVIEW_CONFIG, "EXECUTE_MIN_INTERVAL_SECONDS", 0)
    monkeypatch.setitem(LIVE_INTERVIEW_CONFIG, "MAX_EXECUTES_PER_SESSION", 100)

    barrier = threading.Barrier(concurrent_runs)
    exec_statuses: list[int] = []
    exec_errors: list[Exception] = []
    read_timeouts = 0
    read_successes = 0

    def do_execute():
        client = TestClient(app)
        barrier.wait()
        try:
            resp = client.post(
                f"/api/live-interview/{session_id}/execute",
                json={"code": "x = 1", "language": "python"},
            )
            exec_statuses.append(resp.status_code)
        except Exception as exc:  # pragma: no cover - asserted empty below
            exec_errors.append(exc)

    def do_unrelated_db_reads():
        nonlocal read_timeouts, read_successes
        time.sleep(runner_delay_s * 0.3)
        for _ in range(5):
            try:
                with pool_engine.connect() as conn:
                    assert conn.execute(text("SELECT 1")).scalar() == 1
                read_successes += 1
            except SATimeoutError:  # pragma: no cover - asserted 0 below
                read_timeouts += 1
            time.sleep(0.02)

    with ThreadPoolExecutor(max_workers=concurrent_runs + 1) as executor:
        futures = [executor.submit(do_execute) for _ in range(concurrent_runs)]
        read_future = executor.submit(do_unrelated_db_reads)
        for fut in futures:
            fut.result()
        read_future.result()

    assert exec_errors == []
    assert exec_statuses == [200] * concurrent_runs
    assert read_timeouts == 0
    assert read_successes == 5

    verify_db = pooled_env["SessionMaker"]()
    try:
        stored = verify_db.get(LiveSession, session_id)
        assert stored is not None
        assert stored.notepad["execution_state"]["total_runs"] == concurrent_runs
    finally:
        verify_db.close()


def test_runner_client_reuses_shared_client_and_closes_cleanly(monkeypatch):
    """run_code reuses a single pooled httpx.Client and close_runner_client resets it."""
    runner_client.close_runner_client()
    monkeypatch.setattr(settings, "RUNNER_URL", "http://runner.local:8001")
    monkeypatch.setattr(settings, "RUNNER_TOKEN", "secret-token")
    monkeypatch.setattr(settings, "RUNNER_TIMEOUT_SECONDS", 25.0)

    created_clients: list[httpx.Client] = []
    created_kwargs: list[dict] = []
    real_client_cls = httpx.Client

    transport = httpx.MockTransport(
        lambda request: httpx.Response(
            200,
            json={
                "passed": 1,
                "failed": 0,
                "exec_time_ms": 5,
                "cases": [{"name": "c1", "passed": True}],
                "console_output": "",
            },
        )
    )

    def spy_client_factory(*args, **kwargs):
        created_kwargs.append(dict(kwargs))
        kwargs["transport"] = transport
        client = real_client_cls(*args, **kwargs)
        created_clients.append(client)
        return client

    monkeypatch.setattr(runner_client.httpx, "Client", spy_client_factory)

    try:
        res1 = runner_client.run_code("python", "x = 1", "assert True", expected_case_ids=["c1"])
        res2 = runner_client.run_code("python", "x = 2", "assert True", expected_case_ids=["c1"])
        assert res1["passed"] == 1
        assert res2["passed"] == 1
        assert len(created_clients) == 1

        first_client = created_clients[0]
        assert not first_client.is_closed
        assert isinstance(created_kwargs[0]["limits"], httpx.Limits)
        assert created_kwargs[0]["timeout"] == httpx.Timeout(25.0, connect=5.0)

        runner_client.close_runner_client()
        assert first_client.is_closed
        assert runner_client._client is None

        # Subsequent call lazily initializes a fresh client.
        res3 = runner_client.run_code("python", "x = 3", "assert True")
        assert res3["passed"] == 1
        assert len(created_clients) == 2
        assert created_clients[1] is not first_client
        assert not created_clients[1].is_closed
    finally:
        runner_client.close_runner_client()
        assert runner_client._client is None


def test_lifespan_shutdown_calls_close_runner_client(monkeypatch):
    """FastAPI lifespan shutdown closes the shared runner client."""
    closed = {"count": 0}

    def spy_close():
        closed["count"] += 1

    monkeypatch.setattr(settings, "DB_BACKEND", "sqlite")
    monkeypatch.setattr(runner_client, "close_runner_client", spy_close)

    with TestClient(app) as client:
        resp = client.get("/health")
        assert resp.status_code == 200

    assert closed["count"] == 1
