"""Tests for DB-backed rate limiter behaviour."""
import logging
import time

from app.core import rate_limiter


def test_rate_limiter_public_api():
    rl = rate_limiter.RateLimiter(calls_per_minute=20)
    assert hasattr(rl, "acquire")
    assert hasattr(rl, "acquire_sync")
    assert hasattr(rl, "allow_call")
    assert hasattr(rl, "report_success")
    assert hasattr(rl, "report_failure")


def test_rate_limiter_fallback_no_db(monkeypatch, caplog):
    """DB unreachable → documented in-process degradation, never an exception.

    The module docstring states the contract: "When the database is
    unreachable the class degrades to the original in-process behaviour: a
    rate limiter must never be the reason an AI call fails." The real seam is
    the session loader inside ``RateLimiter._run_locked`` (it imports
    ``SessionLocal`` from ``app.db.helpers``); there is no ``_db_backed``
    switch any more. Make that session raise and assert the in-process pacing
    and circuit breaker still answer.
    """
    import app.db.helpers as helpers
    from app.config import settings

    monkeypatch.setattr(settings, "RATE_LIMIT_DB_BACKED", True)

    class UnavailableSession:
        def __init__(self):
            self.queries = 0

        def query(self, *args, **kwargs):
            self.queries += 1
            raise RuntimeError("database unavailable")

        def rollback(self):
            pass

        def close(self):
            pass

    sessions = []

    def unavailable_sessionlocal():
        session = UnavailableSession()
        sessions.append(session)
        return session

    monkeypatch.setattr(helpers, "SessionLocal", unavailable_sessionlocal)

    rl = rate_limiter.RateLimiter(calls_per_minute=10, name="test_fallback")
    rl._last_call_time = time.monotonic() - 10  # in-process path has nothing to wait for

    with caplog.at_level(logging.WARNING, logger=rate_limiter.__name__):
        rl.acquire_sync()  # must not raise into the AI call path
        assert rl.allow_call() is True

        rl.report_failure()
        assert rl.allow_call() is False  # in-process breaker tripped OPEN

        rl.report_success()
        assert rl.allow_call() is True  # in-process breaker closed again

    assert sessions, "limiter never attempted the DB-backed path"
    assert all(session.queries for session in sessions)
    assert "using in-process state" in caplog.text


def test_singletons_present():
    assert rate_limiter.groq_limiter is not None
    assert rate_limiter.opencode_limiter is not None
    assert isinstance(rate_limiter.groq_limiter, rate_limiter.RateLimiter)
    assert isinstance(rate_limiter.opencode_limiter, rate_limiter.RateLimiter)
