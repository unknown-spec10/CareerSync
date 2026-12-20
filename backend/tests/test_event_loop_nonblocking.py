"""Regression tests guarding event-loop responsiveness on single-worker Cloud Run.

1. Static AST guard: every HTTP route handler declared ``async def`` under
   ``backend/app/`` must contain at least one ``await``/``async for``/``async with``
   expression. Zero-await handlers must be plain ``def`` so Starlette runs their
   synchronous SQLAlchemy / bcrypt / SMTP / GCS calls in AnyIO's worker threadpool.
2. Event-loop concurrency guards: a simulated blocking SMTP wait in
   ``/api/auth/forgot-password`` and a simulated blocking database wait in
   ``get_current_user`` / ``/api/student/profile`` must not stall concurrent
   ``/health`` or ``/api/jobs`` requests on the shared asyncio event loop.
3. Thread-safety guard: ``rate_limit`` in ``app.routers.deps`` must enforce exact
   request caps under parallel worker threads without read-modify-write races.
"""

from __future__ import annotations

import ast
import asyncio
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import httpx
import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool
from starlette.requests import Request

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import app.auth as auth_module  # noqa: E402
import app.email_verification as email_verification  # noqa: E402
import app.external_jobs.adapters as adapters_module  # noqa: E402
import app.external_jobs.sync as sync_module  # noqa: E402
from app.api_deps import get_db  # noqa: E402
from app.auth import create_access_token  # noqa: E402
from app.config import settings  # noqa: E402
from app.db import Base, Employer, TrackedCompany, User  # noqa: E402
from app.main import app  # noqa: E402
from app.routers.deps import rate_limit, rate_limiting_storage  # noqa: E402

APP_ROOT = Path(__file__).resolve().parents[1] / "app"
HTTP_METHODS = frozenset(
    {"get", "post", "put", "delete", "patch", "options", "head", "trace", "api_route"}
)

SECRET = "test_secret_key_at_least_32_characters_long_for_signing_jwt"
USER_ID = 701
USER_EMAIL = "nonblocking@example.com"


def _is_route_decorator(dec: ast.expr) -> bool:
    return (
        isinstance(dec, ast.Call)
        and isinstance(dec.func, ast.Attribute)
        and dec.func.attr in HTTP_METHODS
    )


def _has_await_expression(node: ast.AsyncFunctionDef) -> bool:
    for child in ast.walk(node):
        if isinstance(child, (ast.Await, ast.AsyncFor, ast.AsyncWith)):
            return True
    return False


def test_no_zero_await_async_routes():
    """Every ``async def`` HTTP route under ``backend/app/`` must await something."""
    offenders: list[str] = []
    for path in sorted(APP_ROOT.rglob("*.py")):
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for node in ast.walk(tree):
            if isinstance(node, ast.AsyncFunctionDef) and any(
                _is_route_decorator(dec) for dec in node.decorator_list
            ):
                if not _has_await_expression(node):
                    rel = path.relative_to(APP_ROOT.parent)
                    offenders.append(f"{rel}:{node.lineno} {node.name}")

    assert offenders == [], (
        "Found zero-await `async def` route handlers (convert to plain `def` so "
        "Starlette runs them in the worker threadpool):\n  " + "\n  ".join(offenders)
    )


@pytest.fixture()
def isolated_env(monkeypatch):
    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)
    Base.metadata.create_all(bind=engine)

    seed = TestingSessionLocal()
    seed.add(
        User(
            id=USER_ID,
            email=USER_EMAIL,
            password_hash="x",
            role="student",
            name="Nonblocking Student",
            is_active=True,
            is_verified=True,
        )
    )
    seed.commit()
    seed.close()

    monkeypatch.setattr(settings, "SECRET_KEY", SECRET)

    def override_db():
        db = TestingSessionLocal()
        try:
            yield db
        finally:
            db.close()

    app.dependency_overrides[get_db] = override_db
    rate_limiting_storage.clear()
    try:
        yield {"engine": engine, "session_factory": TestingSessionLocal}
    finally:
        app.dependency_overrides.clear()
        rate_limiting_storage.clear()
        Base.metadata.drop_all(bind=engine)
        engine.dispose()


def test_slow_smtp_does_not_block_event_loop(isolated_env, monkeypatch):
    """A blocking SMTP wait in /api/auth/forgot-password must not stall /health or /api/jobs."""
    block_seconds = 0.4

    def slow_smtp(*_args, **_kwargs):
        time.sleep(block_seconds)
        return True

    monkeypatch.setattr(email_verification, "send_password_reset_code_email", slow_smtp)

    async def _run():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            # Warmup
            assert (await client.get("/health")).status_code == 200
            assert (await client.get("/api/jobs")).status_code == 200

            t_start = time.perf_counter()

            async def slow_forgot():
                resp = await client.post("/api/auth/forgot-password", json={"email": USER_EMAIL})
                return resp.status_code, time.perf_counter() - t_start

            async def fast_get(path: str, delay: float = 0.05):
                await asyncio.sleep(delay)
                resp = await client.get(path)
                return resp.status_code, (time.perf_counter() - t_start - delay)

            return await asyncio.gather(
                slow_forgot(),
                fast_get("/health"),
                fast_get("/api/jobs"),
            )

    slow_res, health_res, jobs_res = asyncio.run(_run())
    assert slow_res[0] == 200
    assert slow_res[1] >= block_seconds * 0.9
    assert health_res[0] == 200
    assert jobs_res[0] == 200
    assert health_res[1] < 0.2, f"/health was blocked by slow SMTP: {health_res[1]:.3f}s"
    assert jobs_res[1] < 0.2, f"/api/jobs was blocked by slow SMTP: {jobs_res[1]:.3f}s"


def test_slow_auth_db_and_profile_route_do_not_block_event_loop(isolated_env, monkeypatch):
    """A blocking DB lookup in get_current_user must not stall concurrent /health."""
    block_seconds = 0.4
    real_active_user = auth_module._active_user

    def slow_active_user(db, token, allow_purpose=None):
        time.sleep(block_seconds)
        return real_active_user(db, token, allow_purpose=allow_purpose)

    monkeypatch.setattr(auth_module, "_active_user", slow_active_user)
    token = create_access_token({"sub": str(USER_ID)})

    async def _run():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            assert (await client.get("/health")).status_code == 200

            t_start = time.perf_counter()

            async def slow_profile():
                resp = await client.get(
                    "/api/student/profile",
                    headers={"Authorization": f"Bearer {token}"},
                )
                return resp.status_code, time.perf_counter() - t_start

            async def fast_health(delay: float = 0.05):
                await asyncio.sleep(delay)
                resp = await client.get("/health")
                return resp.status_code, (time.perf_counter() - t_start - delay)

            return await asyncio.gather(slow_profile(), fast_health())

    profile_res, health_res = asyncio.run(_run())
    assert profile_res[0] == 200
    assert profile_res[1] >= block_seconds * 0.9
    assert health_res[0] == 200
    assert health_res[1] < 0.2, f"/health was blocked by slow auth DB lookup: {health_res[1]:.3f}s"


def test_admin_external_job_sync_does_not_block_event_loop(isolated_env, monkeypatch):
    """Blocking DB and parsing work in POST /api/admin/jobs/sync must not stall /health or /api/jobs."""
    admin_user_id = 702
    block_seconds = 0.25
    session_factory = isolated_env["session_factory"]

    with session_factory() as seed:
        seed.add(
            User(
                id=admin_user_id,
                email="admin-nonblocking@example.com",
                password_hash="x",
                role="admin",
                name="Nonblocking Admin",
                is_active=True,
                is_verified=True,
            )
        )
        good_employer = Employer(user_id=None, company_name="Acme Good")
        bad_employer = Employer(user_id=None, company_name="Acme Failing")
        seed.add_all([good_employer, bad_employer])
        seed.flush()
        seed.add_all(
            [
                TrackedCompany(
                    name="Acme Good",
                    ats_type="greenhouse",
                    board_token="acme-good",
                    employer_id=good_employer.id,
                    is_active=True,
                ),
                TrackedCompany(
                    name="Acme Failing",
                    ats_type="greenhouse",
                    board_token="acme-failing",
                    employer_id=bad_employer.id,
                    is_active=True,
                ),
            ]
        )
        seed.commit()

    def _mock_ats_handler(request: httpx.Request) -> httpx.Response:
        if "acme-good" in str(request.url):
            return httpx.Response(
                200,
                json={
                    "jobs": [
                        {
                            "id": 101,
                            "title": "Software Engineer",
                            "absolute_url": "https://example.com/jobs/101",
                            "content": "<p>Requirements: Python, FastAPI, SQL</p>",
                            "location": {"name": "Bengaluru, India"},
                            "offices": [],
                            "departments": [{"name": "Engineering"}],
                            "updated_at": "2026-12-01T10:00:00Z",
                        }
                    ]
                },
            )
        return httpx.Response(404)

    monkeypatch.setattr(
        sync_module,
        "make_client",
        lambda: httpx.AsyncClient(transport=httpx.MockTransport(_mock_ats_handler)),
    )
    monkeypatch.setattr(sync_module, "POLITE_DELAY_RANGE", (0.0, 0.0))

    observed_threads: dict[str, list[int]] = {
        "load_snapshots": [],
        "parse_payload": [],
        "apply_success": [],
        "record_failure": [],
    }

    real_load_snapshots = sync_module._load_company_snapshots
    real_parse_payload = adapters_module._parse_payload
    real_apply_success = sync_module._apply_sync_success
    real_record_failure = sync_module._record_sync_failure

    def slow_load_snapshots(db, company_id=None):
        observed_threads["load_snapshots"].append(threading.get_ident())
        time.sleep(block_seconds)
        return real_load_snapshots(db, company_id=company_id)

    def slow_parse_payload(ats_type, payload):
        observed_threads["parse_payload"].append(threading.get_ident())
        time.sleep(block_seconds)
        return real_parse_payload(ats_type, payload)

    def slow_apply_success(db, company, raw_jobs, sync_started_at):
        observed_threads["apply_success"].append(threading.get_ident())
        time.sleep(block_seconds)
        return real_apply_success(db, company, raw_jobs, sync_started_at)

    def slow_record_failure(factory, company_id, error):
        observed_threads["record_failure"].append(threading.get_ident())
        time.sleep(block_seconds)
        return real_record_failure(factory, company_id, error)

    monkeypatch.setattr(sync_module, "_load_company_snapshots", slow_load_snapshots)
    monkeypatch.setattr(adapters_module, "_parse_payload", slow_parse_payload)
    monkeypatch.setattr(sync_module, "_apply_sync_success", slow_apply_success)
    monkeypatch.setattr(sync_module, "_record_sync_failure", slow_record_failure)

    admin_token = create_access_token({"sub": str(admin_user_id)})
    event_loop_thread_id: int | None = None

    async def _run():
        nonlocal event_loop_thread_id
        event_loop_thread_id = threading.get_ident()
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            assert (await client.get("/health")).status_code == 200
            assert (await client.get("/api/jobs")).status_code == 200

            t_start = time.perf_counter()

            async def slow_sync():
                resp = await client.post(
                    "/api/admin/jobs/sync",
                    headers={"Authorization": f"Bearer {admin_token}"},
                )
                return resp.status_code, resp.json(), time.perf_counter() - t_start

            async def fast_get(path: str, delay: float):
                await asyncio.sleep(delay)
                resp = await client.get(path)
                return path, resp.status_code, (time.perf_counter() - t_start - delay)

            return await asyncio.gather(
                slow_sync(),
                fast_get("/health", 0.05),
                fast_get("/api/jobs", 0.05),
                fast_get("/health", 0.30),
                fast_get("/api/jobs", 0.30),
                fast_get("/health", 0.55),
                fast_get("/api/jobs", 0.55),
            )

    sync_res, *probe_results = asyncio.run(_run())
    status_code, payload, elapsed = sync_res
    assert status_code == 200, payload
    assert payload["total"] == 2
    assert payload["companies_synced"] == 1
    assert payload["companies_failed"] == 1
    assert elapsed >= block_seconds * 3.5

    assert event_loop_thread_id is not None
    for phase, thread_ids in observed_threads.items():
        assert thread_ids, f"Expected {phase} to be called during sync"
        assert all(tid != event_loop_thread_id for tid in thread_ids), (
            f"{phase} ran on the asyncio event loop thread"
        )

    for path, probe_status, probe_elapsed in probe_results:
        assert probe_status == 200, f"{path} returned {probe_status}"
        assert probe_elapsed < 0.2, (
            f"{path} was blocked by POST /api/admin/jobs/sync: {probe_elapsed:.3f}s"
        )


def test_rate_limit_is_thread_safe_under_concurrent_workers():
    """Parallel worker threads calling rate_limit must observe exact max_requests."""
    rate_limiting_storage.clear()
    num_threads = 32
    max_requests = 5
    barrier = threading.Barrier(num_threads)

    def _make_request() -> Request:
        return Request(
            {
                "type": "http",
                "method": "POST",
                "path": "/api/auth/forgot-password",
                "headers": [],
                "client": ("127.0.0.1", 12345),
                "scheme": "http",
                "server": ("testserver", 80),
                "query_string": b"",
                "root_path": "",
            }
        )

    def _worker() -> str:
        req = _make_request()
        barrier.wait()
        try:
            rate_limit(req, max_requests=max_requests, window=60, key="thread-safety-test")
            return "ok"
        except HTTPException as exc:
            assert exc.status_code == 429
            return "limited"

    try:
        with ThreadPoolExecutor(max_workers=num_threads) as pool:
            results = list(pool.map(lambda _: _worker(), range(num_threads)))
    finally:
        rate_limiting_storage.clear()

    assert results.count("ok") == max_requests
    assert results.count("limited") == num_threads - max_requests
