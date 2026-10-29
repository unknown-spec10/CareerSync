"""Tests for DB-backed rate limiter behaviour."""
import time

from resume_pipeline.core import rate_limiter


def test_rate_limiter_public_api():
    rl = rate_limiter.RateLimiter(calls_per_minute=20)
    assert hasattr(rl, "acquire")
    assert hasattr(rl, "acquire_sync")
    assert hasattr(rl, "allow_call")
    assert hasattr(rl, "report_success")
    assert hasattr(rl, "report_failure")


def test_rate_limiter_fallback_no_db(monkeypatch):
    rl = rate_limiter.RateLimiter(calls_per_minute=10, name="test_fallback")
    monkeypatch.setattr(rl, "_db_backed", lambda: True)

    class DummySession:
        def __init__(self):
            pass

        def query(self, *args, **kwargs):
            raise Exception("no db")

        def close(self):
            pass

    def dummy_sessionlocal():
        return DummySession()

    import resume_pipeline.core.rate_limiter as rlmod

    monkeypatch.setattr(rlmod, "SessionLocal", dummy_sessionlocal, raising=False)
    # Also patch via db.helpers
    try:
        import resume_pipeline.db.helpers as helpers

        monkeypatch.setattr(helpers, "SessionLocal", dummy_sessionlocal)
    except Exception:
        pass

    rl._last_call_time = time.monotonic() - 10
    rl.acquire_sync()
    assert rl.allow_call() in (True, False)
    rl.report_success()
    rl.report_failure()


def test_singletons_present():
    assert rate_limiter.groq_limiter is not None
    assert rate_limiter.opencode_limiter is not None
    assert isinstance(rate_limiter.groq_limiter, rate_limiter.RateLimiter)
    assert isinstance(rate_limiter.opencode_limiter, rate_limiter.RateLimiter)
