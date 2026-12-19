"""Native async httpx streaming, offloaded notepad commits, and abort hygiene.

Covers:
1. 8 simultaneous /turn and /copilot streams on a 5-worker ThreadPoolExecutor
   complete without timeouts while /health responds promptly, pinning 0 default
   executor threads while waiting for LLM tokens.
2. Aborting a slow httpx stream closes the upstream httpx response immediately,
   drops uncommitted notepad mutations, releases the per-session async turn
   lock, and lets the follow-up turn succeed.
3. LLMRouter.agenerate_chat_completion_stream enforces allow_call, acquire,
   daily call budget consumption, report_success, report_failure,
   AdapterClientError, and _empty_content_guard identically to sync streaming.
4. Sync OpenCodeAdapter.stream closes its requests.post response via context
   manager on normal completion, HTTP errors, and early generator close.
5. Regression guard: interviewer_turn and copilot never run edit_notepad on
   the event-loop thread.
"""

from __future__ import annotations

import asyncio
import datetime
import json
import logging
import tempfile
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import httpx
import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker

from app.api_deps import get_db as live_get_db
from app.auth import get_current_user
from app.config import settings
from app.core import llm_budget, rate_limiter
from app.core import llm_router as router_module
from app.core.llm_router import AdapterClientError, OpenCodeAdapter, llm_router
from app.core.time import utcnow
from app.db import Applicant, Base, CreditAccount, LiveSession, LiveTurn, User
from app.db.rate_limit import LlmCallBudget
from app.live_interview import common as live_common
from app.live_interview import state as live_state
from app.live_interview import turns as live_turns
from app.live_interview.seed import seed_live_problems
from app.live_interview.state import Notepad
from app.main import app, get_db


class _TrackingExecutor(ThreadPoolExecutor):
    """ThreadPoolExecutor that tracks active worker count."""

    def __init__(self, max_workers: int):
        super().__init__(max_workers=max_workers)
        self._lock = threading.Lock()
        self.active = 0

    def submit(self, fn, /, *args, **kwargs):
        def wrapped(*a, **kw):
            with self._lock:
                self.active += 1
            try:
                return fn(*a, **kw)
            finally:
                with self._lock:
                    self.active -= 1

        return super().submit(wrapped, *args, **kwargs)


@pytest.fixture()
def async_live_env(monkeypatch):
    db_path = Path(tempfile.gettempdir()) / f"careersync_async_live_{uuid.uuid4().hex}.db"
    engine = create_engine(
        f"sqlite:///{db_path.as_posix()}",
        connect_args={"check_same_thread": False, "timeout": 30},
    )
    TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)
    Base.metadata.create_all(bind=engine)

    db = TestingSessionLocal()
    user = User(
        id=1,
        email="async-student@example.com",
        password_hash="x",
        role="student",
        name="Async Student",
        is_active=True,
        is_verified=True,
    )
    db.add(user)
    db.commit()
    applicant = Applicant(
        user_id=user.id,
        applicant_id="app_async_student",
        display_name="Async Student",
    )
    db.add(applicant)
    db.commit()
    db.refresh(applicant)
    db.add(
        CreditAccount(
            applicant_id=applicant.id,
            current_credits=200,
            weekly_credit_limit=200,
            total_earned=200,
            total_spent=0,
            is_premium=False,
            last_refill_at=utcnow(),
            next_refill_at=utcnow() + datetime.timedelta(days=7),
        )
    )
    seed_live_problems(db)

    def create_active_session() -> str:
        sid = str(uuid.uuid4())
        db.add(
            LiveSession(
                id=sid,
                applicant_id=applicant.id,
                problem_id="rate-limiter",
                status="active",
                started_at=utcnow(),
                notepad=Notepad().model_dump(mode="json"),
            )
        )
        db.commit()
        return sid

    monkeypatch.setattr(live_turns, "SessionLocal", TestingSessionLocal)

    previous_overrides = dict(app.dependency_overrides)

    def override_db():
        s = TestingSessionLocal()
        try:
            yield s
        finally:
            s.close()

    def override_user():
        return user

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[live_get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user

    try:
        yield {
            "db": db,
            "SessionLocal": TestingSessionLocal,
            "create_session": create_active_session,
        }
    finally:
        app.dependency_overrides.clear()
        app.dependency_overrides.update(previous_overrides)
        db.close()
        engine.dispose()
        for suffix in ("", "-journal", "-wal", "-shm"):
            Path(str(db_path) + suffix).unlink(missing_ok=True)


def _isolate_router(monkeypatch, budget_session=None):
    llm_router.close()
    monkeypatch.setattr(settings, "RATE_LIMIT_DB_BACKED", False)
    monkeypatch.setattr(settings, "OPENCODE_API_KEY", "oc_test_key")
    monkeypatch.setattr(settings, "MODEL_CHAT_PRIMARY_PROVIDER", "opencode")
    monkeypatch.setattr(settings, "MODEL_CHAT_PRIMARY_NAME", "")
    monkeypatch.setattr(settings, "OPENCODE_DISABLE_REASONING", False)
    monkeypatch.setattr(settings, "LLM_MAX_CALLS_PER_DAY", 10 if budget_session else 0)
    if budget_session is not None:
        monkeypatch.setattr(llm_budget, "SessionLocal", budget_session)
    for limiter in (rate_limiter.opencode_limiter, rate_limiter.groq_limiter):
        limiter.state = rate_limiter.STATE_CLOSED
        limiter.last_state_change = 0.0
        limiter.trial_in_progress = False
        limiter.trial_start_time = 0.0
        limiter._last_call_time = 0.0


def _sse_line(content: str) -> str:
    return "data: " + json.dumps({"choices": [{"delta": {"content": content}}]})


# ---------------------------------------------------------------------------
# 1. Concurrency: 8 simultaneous /turn + /copilot streams on 5-worker executor
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_eight_concurrent_streams_complete_without_pinning_executor(
    async_live_env, monkeypatch
):
    session_ids = [async_live_env["create_session"]() for _ in range(8)]
    executor = _TrackingExecutor(max_workers=5)
    loop = asyncio.get_running_loop()
    loop.set_default_executor(executor)

    all_streaming = asyncio.Event()
    entered = 0
    active_threads_while_streaming: list[int] = []

    async def fake_astream(**_kwargs):
        nonlocal entered
        entered += 1
        if entered == 8:
            all_streaming.set()
        await asyncio.wait_for(all_streaming.wait(), timeout=5.0)
        # Once all 8 streams are waiting on LLM tokens, 0 default executor
        # threads should be pinned by active streams.
        active_threads_while_streaming.append(executor.active)
        for i in range(12):
            await asyncio.sleep(0.02)
            yield f"token{i}. "

    monkeypatch.setattr(llm_router, "agenerate_chat_completion_stream", fake_astream)

    transport = httpx.ASGITransport(app=app)
    try:
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:

            async def run_stream(idx: int, sid: str):
                if idx % 2 == 0:
                    resp = await asyncio.wait_for(
                        client.post(
                            f"/api/live-interview/{sid}/turn",
                            json={"trigger": "USER_MESSAGE", "text": f"turn {idx}"},
                        ),
                        timeout=10.0,
                    )
                    assert resp.status_code == 200, resp.text
                    assert "event: state_sync" in resp.text
                    assert "event: token" in resp.text
                    assert "event: sentence" in resp.text
                    assert "event: turn_complete" in resp.text
                else:
                    resp = await asyncio.wait_for(
                        client.post(
                            f"/api/live-interview/{sid}/copilot",
                            json={"prompt": f"hint {idx}"},
                        ),
                        timeout=10.0,
                    )
                    assert resp.status_code == 200, resp.text
                    assert "event: token" in resp.text
                    assert "event: complete" in resp.text

            async def probe_health():
                await asyncio.wait_for(all_streaming.wait(), timeout=5.0)
                r = await asyncio.wait_for(client.get("/health"), timeout=2.0)
                assert r.status_code == 200
                assert r.json() == {"status": "ok"}

            await asyncio.gather(
                *(run_stream(i, sid) for i, sid in enumerate(session_ids)),
                probe_health(),
            )
    finally:
        executor.shutdown(wait=True)

    assert len(active_threads_while_streaming) == 8
    assert max(active_threads_while_streaming) == 0


# ---------------------------------------------------------------------------
# 2. Abort & barge-in: closes upstream httpx response, drops notepad, releases lock
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_abort_closes_httpx_stream_drops_notepad_and_releases_lock(
    async_live_env, monkeypatch, caplog
):
    _isolate_router(monkeypatch)
    sid = async_live_env["create_session"]()
    db = async_live_env["db"]

    upstream_closed = asyncio.Event()

    class _FakeHttpxStreamResponse:
        status_code = 200

        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            upstream_closed.set()
            return False

        async def aiter_lines(self):
            yield _sse_line("Opening sentence. ")
            # Simulate a slow upstream waiting for the next token forever.
            await asyncio.sleep(30.0)
            yield _sse_line("Never reached.")

    class _FakeAsyncClient:
        def __init__(self, **_kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

        def stream(self, _method, _url, **_kwargs):
            return _FakeHttpxStreamResponse()

    RealAsyncClient = httpx.AsyncClient
    monkeypatch.setattr(router_module.httpx, "AsyncClient", _FakeAsyncClient)

    disconnect_now = asyncio.Event()
    received_chunks: list[bytes] = []
    request_body = json.dumps(
        {
            "trigger": "USER_MESSAGE",
            "text": "first attempt",
            "current_code": "aborted_code = 1",
        }
    ).encode("utf-8")
    body_sent = False

    async def asgi_receive():
        nonlocal body_sent
        if not body_sent:
            body_sent = True
            return {"type": "http.request", "body": request_body, "more_body": False}
        await disconnect_now.wait()
        return {"type": "http.disconnect"}

    async def asgi_send(message):
        if message["type"] == "http.response.body":
            chunk = message.get("body", b"")
            if chunk:
                received_chunks.append(chunk)
                if b"Opening sentence." in chunk:
                    disconnect_now.set()

    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "path": f"/api/live-interview/{sid}/turn",
        "raw_path": f"/api/live-interview/{sid}/turn".encode(),
        "query_string": b"",
        "headers": [
            (b"content-type", b"application/json"),
            (b"content-length", str(len(request_body)).encode("utf-8")),
        ],
        "client": ("127.0.0.1", 12345),
        "server": ("test", 80),
    }

    with caplog.at_level(logging.WARNING, logger="app.live_interview.sse"):
        # Must finish promptly on disconnect (not wait for the 30s upstream sleep).
        await asyncio.wait_for(app(scope, asgi_receive, asgi_send), timeout=3.0)

        assert any(b"Opening sentence." in c for c in received_chunks)
        # Upstream httpx response must have closed immediately inside the request lifecycle.
        assert upstream_closed.is_set()
        assert "asynchronous generator is already running" not in caplog.text

        # Per-session async turn lock must be released immediately.
        _h, lock = live_common.turn_locks.acquire_handle(sid)
        assert not lock.locked()

        # Uncommitted notepad mutations (current_code, turns_in_phase) must
        # have been dropped, and no interviewer turn row was persisted.
        db.expire_all()
        stored = db.get(LiveSession, sid)
        assert stored.notepad["code_state"]["current_code"] == ""
        assert stored.notepad["turns_in_phase"] == 0
        interviewer_rows = db.scalars(
            select(LiveTurn).filter_by(session_id=sid, role="interviewer")
        ).all()
        assert interviewer_rows == []

        # Backdate candidate turn for pacing, then follow-up turn succeeds.
        for t in db.scalars(select(LiveTurn).filter_by(session_id=sid)).all():
            t.ts = utcnow() - datetime.timedelta(seconds=10)
        db.commit()

        async def follow_astream(**_kwargs):
            yield "Follow-up reply."

        monkeypatch.setattr(llm_router, "agenerate_chat_completion_stream", follow_astream)
        transport = httpx.ASGITransport(app=app)
        async with RealAsyncClient(transport=transport, base_url="http://test") as client:
            follow = await client.post(
                f"/api/live-interview/{sid}/turn",
                json={"trigger": "USER_MESSAGE", "text": "barge in now"},
            )
            assert follow.status_code == 200, follow.text
            assert "event: turn_complete" in follow.text


# ---------------------------------------------------------------------------
# 3. Regression: edit_notepad must NEVER run on the event-loop thread
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_interviewer_turn_and_copilot_offload_edit_notepad_off_event_loop(
    async_live_env, monkeypatch
):
    sid = async_live_env["create_session"]()
    event_loop_thread_id = threading.get_ident()
    edit_notepad_threads: list[int] = []

    orig_edit_notepad = live_state.edit_notepad

    def spy_edit_notepad(*args, **kwargs):
        edit_notepad_threads.append(threading.get_ident())
        return orig_edit_notepad(*args, **kwargs)

    monkeypatch.setattr(live_turns, "edit_notepad", spy_edit_notepad)

    async def fake_astream(**_kwargs):
        yield "Helpful response."

    monkeypatch.setattr(llm_router, "agenerate_chat_completion_stream", fake_astream)

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        turn_resp = await client.post(
            f"/api/live-interview/{sid}/turn",
            json={"trigger": "USER_MESSAGE", "text": "hello"},
        )
        assert turn_resp.status_code == 200, turn_resp.text
        assert "event: turn_complete" in turn_resp.text

        copilot_resp = await client.post(
            f"/api/live-interview/{sid}/copilot",
            json={"prompt": "hint please"},
        )
        assert copilot_resp.status_code == 200, copilot_resp.text
        assert "event: complete" in copilot_resp.text

    assert len(edit_notepad_threads) == 2
    assert all(tid != event_loop_thread_id for tid in edit_notepad_threads)


# ---------------------------------------------------------------------------
# 4. Unit tests: agenerate_chat_completion_stream parity with sync stream
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_agenerate_chat_completion_stream_enforces_breaker_acquire_budget_and_guards(
    tmp_path, monkeypatch
):
    engine = create_engine(
        f"sqlite:///{tmp_path / 'async_budget.db'}",
        connect_args={"check_same_thread": False, "timeout": 10},
    )
    Base.metadata.create_all(engine)
    BudgetSession = sessionmaker(autocommit=False, autoflush=False, bind=engine)

    try:
        _isolate_router(monkeypatch, budget_session=BudgetSession)

        def budget_used() -> int:
            with BudgetSession() as s:
                row = s.scalars(
                    select(LlmCallBudget).where(LlmCallBudget.day == utcnow().date().isoformat())
                ).first()
                return int(row.calls) if row else 0

        acquire_calls = 0
        orig_acquire = rate_limiter.opencode_limiter.acquire

        async def spy_acquire():
            nonlocal acquire_calls
            acquire_calls += 1
            await orig_acquire()

        monkeypatch.setattr(rate_limiter.opencode_limiter, "acquire", spy_acquire)

        def _make_client_class(status_code: int, lines=None, body_bytes: bytes = b""):
            class _Resp:
                def __init__(self):
                    self.status_code = status_code

                async def __aenter__(self):
                    return self

                async def __aexit__(self, exc_type, exc, tb):
                    return False

                async def aread(self):
                    return body_bytes

                async def aiter_lines(self):
                    for line in lines or []:
                        yield line

            class _Client:
                def __init__(self, **_kwargs):
                    pass

                async def __aenter__(self):
                    return self

                async def __aexit__(self, exc_type, exc, tb):
                    return False

                def stream(self, _method, _url, **_kwargs):
                    return _Resp()

            return _Client

        # (a) Happy path: consumes 1 budget unit, calls acquire(), reports success.
        monkeypatch.setattr(
            router_module.httpx,
            "AsyncClient",
            _make_client_class(200, [_sse_line("hello "), _sse_line("async"), "data: [DONE]"]),
        )
        chunks = [
            c
            async for c in llm_router.agenerate_chat_completion_stream(
                [{"role": "user", "content": "hi"}], provider="opencode"
            )
        ]
        assert "".join(chunks) == "hello async"
        assert acquire_calls == 1
        assert budget_used() == 1
        assert rate_limiter.opencode_limiter.state == rate_limiter.STATE_CLOSED

        # (b) 401 raises AdapterClientError and does NOT trip circuit breaker.
        await llm_router.aclose()
        rate_limiter.opencode_limiter._last_call_time = 0.0
        monkeypatch.setattr(
            router_module.httpx,
            "AsyncClient",
            _make_client_class(401, body_bytes=b"bad key"),
        )
        with pytest.raises(AdapterClientError, match="OpenCode API status 401"):
            [
                c
                async for c in llm_router.agenerate_chat_completion_stream(
                    [{"role": "user", "content": "hi"}], provider="opencode"
                )
            ]
        assert rate_limiter.opencode_limiter.state == rate_limiter.STATE_CLOSED
        assert budget_used() == 2

        # (c) Empty stream with finish_reason=length triggers _empty_content_guard
        #     and reports failure (trips breaker).
        await llm_router.aclose()
        rate_limiter.opencode_limiter._last_call_time = 0.0
        monkeypatch.setattr(
            router_module.httpx,
            "AsyncClient",
            _make_client_class(
                200,
                [
                    'data: {"choices":[{"delta":{},"finish_reason":"length"}],'
                    '"usage":{"completion_tokens":600,'
                    '"completion_tokens_details":{"reasoning_tokens":600}}}',
                    "data: [DONE]",
                ],
            ),
        )
        with pytest.raises(RuntimeError, match="reasoning_tokens=600"):
            [
                c
                async for c in llm_router.agenerate_chat_completion_stream(
                    [{"role": "user", "content": "hi"}], provider="opencode", max_tokens=600
                )
            ]
        assert rate_limiter.opencode_limiter.state == rate_limiter.STATE_OPEN
        assert budget_used() == 3

        # (d) OPEN breaker refuses immediately without spending budget or calling acquire.
        prev_acquire = acquire_calls
        with pytest.raises(RuntimeError, match="circuit breaker is OPEN"):
            [
                c
                async for c in llm_router.agenerate_chat_completion_stream(
                    [{"role": "user", "content": "hi"}], provider="opencode"
                )
            ]
        assert acquire_calls == prev_acquire
        assert budget_used() == 3

        # (e) Reset breaker; 500 raises RuntimeError and trips breaker.
        await llm_router.aclose()
        rate_limiter.opencode_limiter.report_success()
        rate_limiter.opencode_limiter._last_call_time = 0.0
        monkeypatch.setattr(
            router_module.httpx,
            "AsyncClient",
            _make_client_class(500, body_bytes=b"upstream down"),
        )
        with pytest.raises(RuntimeError, match="OpenCode API status 500"):
            [
                c
                async for c in llm_router.agenerate_chat_completion_stream(
                    [{"role": "user", "content": "hi"}], provider="opencode"
                )
            ]
        assert rate_limiter.opencode_limiter.state == rate_limiter.STATE_OPEN
    finally:
        await llm_router.aclose()
        engine.dispose()


# ---------------------------------------------------------------------------
# 5. Sync OpenCodeAdapter.stream closes requests.post response in context manager
# ---------------------------------------------------------------------------


def test_sync_opencode_stream_closes_response_on_complete_abort_and_error(monkeypatch):
    _isolate_router(monkeypatch)
    adapter = OpenCodeAdapter()

    class _ContextManagedResponse:
        def __init__(self, status_code=200, lines=None, text=""):
            self.status_code = status_code
            self._lines = lines or []
            self.text = text
            self.entered = False
            self.exited = False

        def __enter__(self):
            self.entered = True
            return self

        def __exit__(self, exc_type, exc, tb):
            self.exited = True
            return False

        def iter_lines(self):
            return iter(self._lines)

    # Normal completion
    resp_ok = _ContextManagedResponse(200, [_sse_line("a"), _sse_line("b"), "data: [DONE]"])
    monkeypatch.setattr(router_module.requests.Session, "post", lambda self, *a, **kw: resp_ok)
    assert list(adapter.stream([{"role": "user", "content": "hi"}], "m", 0.2, 64, 30)) == ["a", "b"]
    assert resp_ok.entered and resp_ok.exited

    # Early generator close (abort)
    resp_abort = _ContextManagedResponse(200, [_sse_line("a"), _sse_line("b")])
    monkeypatch.setattr(router_module.requests.Session, "post", lambda self, *a, **kw: resp_abort)
    gen = adapter.stream([{"role": "user", "content": "hi"}], "m", 0.2, 64, 30)
    assert next(gen) == "a"
    gen.close()
    assert resp_abort.entered and resp_abort.exited

    # HTTP error status
    resp_err = _ContextManagedResponse(500, text="boom")
    monkeypatch.setattr(router_module.requests.Session, "post", lambda self, *a, **kw: resp_err)
    with pytest.raises(RuntimeError, match="OpenCode API status 500"):
        list(adapter.stream([{"role": "user", "content": "hi"}], "m", 0.2, 64, 30))
    assert resp_err.entered and resp_err.exited
    adapter.close()
