"""The daily LLM-call ceiling is durable and atomic.

The old counter was process memory, so a cold start reset it. These tests drive
the real consumption function against a file-backed SQLite database (separate
connections, like separate processes) and prove the exact cap under concurrent
threads, day rollover, the unlimited setting, and fail-closed behaviour.
"""

from __future__ import annotations

import threading

import pytest
from sqlalchemy import create_engine, event, func, select
from sqlalchemy.dialects import postgresql
from sqlalchemy.orm import sessionmaker

from app.core import llm_budget
from app.core.llm_budget import LLMCallBudgetExceeded, consume_llm_call
from app.core.time import utcnow
from app.db import Base
from app.db.rate_limit import LlmCallBudget


@pytest.fixture()
def budget_db(tmp_path, monkeypatch):
    engine = create_engine(
        f"sqlite:///{tmp_path / 'llm_budget.db'}",
        connect_args={"check_same_thread": False, "timeout": 10},
    )
    Base.metadata.create_all(engine)
    Session = sessionmaker(autocommit=False, autoflush=False, bind=engine)
    monkeypatch.setattr(llm_budget, "SessionLocal", Session)
    try:
        yield Session
    finally:
        engine.dispose()


def _calls(Session) -> int:
    db = Session()
    try:
        row = db.scalars(
            select(LlmCallBudget).where(LlmCallBudget.day == utcnow().date().isoformat())
        ).first()
        return int(row.calls) if row else 0
    finally:
        db.close()


def test_limit_is_enforced_exactly_under_concurrency(budget_db):
    successes = []
    refusals = []

    def worker():
        try:
            consume_llm_call(2)
            successes.append(1)
        except LLMCallBudgetExceeded:
            refusals.append(1)

    threads = [threading.Thread(target=worker) for _ in range(6)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert len(successes) == 2
    assert len(refusals) == 4
    assert _calls(budget_db) == 2


def test_a_new_day_starts_at_zero(budget_db):
    db = budget_db()
    try:
        # A previous day's exhausted row must not count today.
        db.add(
            LlmCallBudget(
                day="2000-01-01",
                calls=999,
                updated_at=utcnow(),
            )
        )
        db.commit()
    finally:
        db.close()

    assert consume_llm_call(1) == 1
    assert _calls(budget_db) == 1


def test_zero_means_unlimited_and_touches_no_row(budget_db):
    for _ in range(5):
        assert consume_llm_call(0) == 0

    db = budget_db()
    try:
        assert db.scalar(select(func.count()).select_from(LlmCallBudget)) == 0
    finally:
        db.close()


def test_database_failure_fails_closed(monkeypatch):
    def broken_session():
        raise RuntimeError("database unavailable")

    monkeypatch.setattr(llm_budget, "SessionLocal", broken_session)

    with pytest.raises(LLMCallBudgetExceeded, match="budget unavailable"):
        consume_llm_call(10)


def test_allowed_consume_executes_single_sql_statement(budget_db):
    engine = budget_db.kw["bind"]
    statements: list[str] = []

    def _before_cursor_execute(_conn, _cursor, statement, _parameters, _context, _executemany):
        statements.append(statement)

    event.listen(engine, "before_cursor_execute", _before_cursor_execute)
    try:
        for expected in range(1, 101):
            before = len(statements)
            assert consume_llm_call(1000) == expected
            assert len(statements) - before == 1
    finally:
        event.remove(engine, "before_cursor_execute", _before_cursor_execute)

    assert len(statements) == 100
    assert _calls(budget_db) == 100


def test_limit_one_allows_first_call_and_refuses_second(budget_db):
    assert consume_llm_call(1) == 1
    assert _calls(budget_db) == 1

    with pytest.raises(
        LLMCallBudgetExceeded,
        match=r"LLM_MAX_CALLS_PER_DAY=1 reached \(1/1\)",
    ):
        consume_llm_call(1)

    assert _calls(budget_db) == 1


def test_lowered_midday_limit_refuses_and_reports_exact_usage(budget_db):
    for expected in range(1, 6):
        assert consume_llm_call(10) == expected

    with pytest.raises(
        LLMCallBudgetExceeded,
        match=r"LLM_MAX_CALLS_PER_DAY=3 reached \(5/3\)",
    ):
        consume_llm_call(3)

    assert _calls(budget_db) == 5


def test_database_error_during_upsert_fails_closed(budget_db):
    LlmCallBudget.__table__.drop(budget_db.kw["bind"])

    with pytest.raises(LLMCallBudgetExceeded, match="budget unavailable"):
        consume_llm_call(10)


def test_postgresql_upsert_compiles_with_where_and_returning():
    now = utcnow()
    statement = (
        llm_budget.pg_insert(LlmCallBudget)
        .values(day="2026-01-01", calls=1, updated_at=now)
        .on_conflict_do_update(
            index_elements=[LlmCallBudget.day],
            set_={"calls": LlmCallBudget.calls + 1, "updated_at": now},
            where=LlmCallBudget.calls < 50,
        )
        .returning(LlmCallBudget.calls)
    )
    compiled = str(statement.compile(dialect=postgresql.dialect()))
    assert "ON CONFLICT (day) DO UPDATE SET" in compiled
    assert "WHERE llm_call_budget.calls <" in compiled
    assert "RETURNING llm_call_budget.calls" in compiled


def test_prune_removes_old_days_only(budget_db):
    db = budget_db()
    try:
        db.add_all(
            [
                LlmCallBudget(day="2000-01-01", calls=5, updated_at=utcnow()),
                LlmCallBudget(day=utcnow().date().isoformat(), calls=1, updated_at=utcnow()),
            ]
        )
        db.commit()
    finally:
        db.close()

    assert llm_budget.prune_llm_budget(days=7) == 1
    db = budget_db()
    try:
        assert [row.day for row in db.scalars(select(LlmCallBudget)).all()] == [
            utcnow().date().isoformat()
        ]
    finally:
        db.close()


# ---------------------------------------------------------------------------
# Every outbound adapter call — chat, SSE, explanations and STT — shares one
# pre-flight seam that consumes the daily budget. OPEN-breaker refusals spend
# nothing, because consumption happens immediately before the transport call.
# ---------------------------------------------------------------------------


def _isolate_llm_state(monkeypatch):
    from app.config import settings
    from app.core import rate_limiter

    monkeypatch.setattr(settings, "RATE_LIMIT_DB_BACKED", False)
    monkeypatch.setattr(settings, "LLM_MAX_CALLS_PER_DAY", 10)
    monkeypatch.setattr(settings, "OPENCODE_API_KEY", "test-key")
    for limiter in (rate_limiter.opencode_limiter, rate_limiter.groq_limiter):
        limiter.state = rate_limiter.STATE_CLOSED
        limiter.last_state_change = 0.0
        limiter.trial_in_progress = False
        limiter.trial_start_time = 0.0
        limiter._last_call_time = 0.0


def test_three_chat_adapter_calls_consume_three_budget_units(budget_db, monkeypatch):
    from app.core import llm_router as router_module

    _isolate_llm_state(monkeypatch)
    adapter = router_module.llm_router.get_adapter("opencode")
    monkeypatch.setattr(adapter, "chat", lambda **kwargs: "ok")
    messages = [{"role": "user", "content": "hi"}]

    for _ in range(3):
        result = router_module.llm_router.generate_chat_completion(messages, provider="opencode")
        assert result["content"] == "ok"

    assert _calls(budget_db) == 3


def test_explainer_adapter_calls_consume_budget(budget_db, monkeypatch):
    """The old direct adapter call in explainer.py bypassed the ceiling entirely."""
    from app.core import llm_router as router_module
    from app.recommendation import explainer

    _isolate_llm_state(monkeypatch)
    adapter = router_module.llm_router.get_adapter("opencode")
    monkeypatch.setattr(adapter, "chat", lambda **kwargs: "ok")

    for _ in range(3):
        assert explainer._try_opencode_once("prompt") == "ok"

    assert _calls(budget_db) == 3


def test_open_breaker_refusals_consume_no_budget(budget_db, monkeypatch):
    from app.core import llm_router as router_module
    from app.core import rate_limiter

    _isolate_llm_state(monkeypatch)
    adapter = router_module.llm_router.get_adapter("opencode")
    monkeypatch.setattr(adapter, "chat", lambda **kwargs: "ok")
    rate_limiter.opencode_limiter.report_failure()
    assert rate_limiter.opencode_limiter.state == rate_limiter.STATE_OPEN

    for _ in range(3):
        with pytest.raises(RuntimeError, match="circuit breaker is OPEN"):
            router_module.llm_router.generate_chat_completion(
                [{"role": "user", "content": "hi"}], provider="opencode"
            )

    assert _calls(budget_db) == 0


def test_sse_stream_with_an_open_breaker_raises_and_spends_nothing(budget_db, monkeypatch):
    """The SSE seam must use the same pre-flight as chat: OPEN spends nothing.

    The generator used to be lazy about the seam, so an OPEN breaker's refusal
    could be missed entirely on the stream path. Iterating it must raise before
    the adapter transport is touched and before a daily-budget row is written.
    """
    from app.core import llm_router as router_module
    from app.core import rate_limiter

    _isolate_llm_state(monkeypatch)
    adapter = router_module.llm_router.get_adapter("opencode")
    calls = []

    def stream(**_kwargs):
        calls.append(1)
        yield "must never be reached"

    monkeypatch.setattr(adapter, "stream", stream)
    rate_limiter.opencode_limiter.report_failure()
    assert rate_limiter.opencode_limiter.state == rate_limiter.STATE_OPEN

    with pytest.raises(RuntimeError, match="circuit breaker is OPEN"):
        list(
            router_module.llm_router.generate_chat_completion_stream(
                [{"role": "user", "content": "hi"}], provider="opencode"
            )
        )

    assert calls == []
    assert _calls(budget_db) == 0


def test_transcribe_consumes_budget(budget_db, monkeypatch):
    from app.core import llm_router as router_module

    _isolate_llm_state(monkeypatch)
    monkeypatch.setattr(
        router_module.llm_router.get_adapter("groq"),
        "transcribe",
        lambda **kwargs: "hello",
    )

    assert router_module.llm_router.transcribe_audio(b"bytes", "audio.webm") == "hello"
    assert _calls(budget_db) == 1


def test_empty_sse_stream_with_stop_reason_raises(budget_db, monkeypatch):
    """L: an empty 200 stream must raise like an empty chat body, not return ''."""
    from app.core import llm_router as router_module

    _isolate_llm_state(monkeypatch)

    class _Response:
        status_code = 200
        text = ""

        def iter_lines(self):
            return iter(
                [
                    b'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
                    b"data: [DONE]",
                ]
            )

    monkeypatch.setattr(router_module.requests.Session, "post", lambda self, *a, **kw: _Response())
    with pytest.raises(RuntimeError, match="Empty response candidates"):
        list(
            router_module.llm_router.generate_chat_completion_stream(
                [{"role": "user", "content": "hi"}], provider="opencode"
            )
        )
    router_module.llm_router.close()
