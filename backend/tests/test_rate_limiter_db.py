"""Tests for DB-backed rate limiter behaviour."""

import asyncio
import logging
import threading
import time

import pytest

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

        def scalars(self, *args, **kwargs):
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


def test_sqlite_uses_the_in_process_lock_so_two_threads_reserve_one_slot(monkeypatch):
    """M: SELECT FOR UPDATE is a no-op on SQLite, so the DB path must be skipped.

    Two threads calling ``acquire_sync`` would both read the same last_call_at
    and both proceed immediately if the row "lock" were trusted. The in-process
    lock serializes them: the second caller waits one full min_interval.
    """
    import app.db.helpers as helpers
    from app.config import settings

    monkeypatch.setattr(settings, "RATE_LIMIT_DB_BACKED", True)

    # The bound SessionLocal is SQLite in this environment; the DB path must be
    # skipped entirely rather than pretending FOR UPDATE locks anything. Keep
    # the factory's bound dialect visible so _db_enabled() can detect it, but
    # fail loudly if anything actually opens a session.
    real_factory = helpers.SessionLocal

    def forbidden_session():
        pytest.fail("the SQLite path must not use SELECT FOR UPDATE")

    forbidden_session.kw = real_factory.kw
    monkeypatch.setattr(helpers, "SessionLocal", forbidden_session)

    rl = rate_limiter.RateLimiter(calls_per_minute=600, name="sqlite_pacing")  # 0.1s
    rl._last_call_time = 0.0
    assert rl._db_enabled() is False

    timestamps = []

    def worker():
        rl.acquire_sync()
        timestamps.append(time.monotonic())

    threads = [threading.Thread(target=worker) for _ in range(2)]
    start = time.monotonic()
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    elapsed = time.monotonic() - start

    assert len(timestamps) == 2
    assert elapsed >= rl.min_interval * 0.8, (
        "both callers reserved a slot at once; the in-process lock was not used"
    )


def test_acquire_offloads_reserve_slot_to_worker_thread_without_stalling_event_loop(monkeypatch):
    """RateLimiter.acquire must run _reserve_slot on a worker thread so DB locks do not stall the loop."""
    rl = rate_limiter.RateLimiter(calls_per_minute=600, name="async_db_offload")
    loop_thread = threading.get_ident()
    reserve_threads: list[int] = []

    def slow_reserve_slot():
        time.sleep(0.15)
        reserve_threads.append(threading.get_ident())
        return 0.0

    monkeypatch.setattr(rl, "_reserve_slot", slow_reserve_slot)

    async def scenario():
        ticks = 0
        done = False

        async def ticker():
            nonlocal ticks
            while not done:
                await asyncio.sleep(0.005)
                if not done:
                    ticks += 1

        task = asyncio.create_task(ticker())
        try:
            await rl.acquire()
        finally:
            done = True
            await asyncio.gather(task, return_exceptions=True)
        return ticks

    ticks = asyncio.run(scenario())
    assert reserve_threads and all(tid != loop_thread for tid in reserve_threads), (
        "_reserve_slot ran on the event-loop thread"
    )
    assert ticks >= 5, f"event loop stalled during _reserve_slot (only {ticks} ticks)"


def test_fallback_acquire_releases_async_lock_before_sleeping(monkeypatch):
    """Two concurrent fallback callers must reserve staggered slots and sleep without holding _async_lock."""
    from app.config import settings

    monkeypatch.setattr(settings, "RATE_LIMIT_DB_BACKED", False)

    rl = rate_limiter.RateLimiter(calls_per_minute=600, name="fallback_parallel")  # 0.1s interval
    sleep_records: list[tuple[bool, float]] = []
    real_sleep = asyncio.sleep

    async def recording_sleep(delay, *args, **kwargs):
        sleep_records.append((rl._async_lock.locked(), float(delay)))
        return await real_sleep(delay, *args, **kwargs)

    monkeypatch.setattr(rate_limiter.asyncio, "sleep", recording_sleep)

    async def scenario():
        rl._last_call_time = time.monotonic()
        start = time.monotonic()
        await asyncio.gather(rl.acquire(), rl.acquire())
        return time.monotonic() - start

    elapsed = asyncio.run(scenario())

    assert len(sleep_records) == 2
    assert all(not locked for locked, _delay in sleep_records), (
        f"_async_lock was still held during asyncio.sleep: {sleep_records}"
    )
    delays = sorted(delay for _locked, delay in sleep_records)
    assert delays[1] - delays[0] >= rl.min_interval * 0.7, (
        f"concurrent callers did not reserve staggered slots: {delays}"
    )
    # Sleeping in parallel on slots +0.1s and +0.2s finishes in ~0.2s rather than serial ~0.3s.
    assert elapsed < rl.min_interval * 2.7, (
        f"fallback callers appear to have serialized behind _async_lock (elapsed={elapsed:.3f}s)"
    )


def test_fallback_acquire_sync_releases_sync_lock_before_sleeping(monkeypatch):
    """Two concurrent sync fallback callers must reserve staggered slots and sleep without holding _sync_lock."""
    from app.config import settings

    monkeypatch.setattr(settings, "RATE_LIMIT_DB_BACKED", False)

    rl = rate_limiter.RateLimiter(calls_per_minute=600, name="fallback_sync_parallel")  # 0.1s
    sleep_records: list[tuple[bool, float]] = []
    records_lock = threading.Lock()
    real_sleep = time.sleep

    def recording_sleep(delay):
        with records_lock:
            sleep_records.append((rl._sync_lock.locked(), float(delay)))
        real_sleep(delay)

    monkeypatch.setattr(rate_limiter.time, "sleep", recording_sleep)

    rl._last_call_time = time.monotonic()
    threads = [threading.Thread(target=rl.acquire_sync) for _ in range(2)]
    start = time.monotonic()
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    elapsed = time.monotonic() - start

    assert len(sleep_records) == 2
    assert all(not locked for locked, _delay in sleep_records), (
        f"_sync_lock was still held during time.sleep: {sleep_records}"
    )
    delays = sorted(delay for _locked, delay in sleep_records)
    assert delays[1] - delays[0] >= rl.min_interval * 0.7, (
        f"concurrent sync callers did not reserve staggered slots: {delays}"
    )
    # Sleeping in parallel on slots +0.1s and +0.2s finishes in ~0.2s rather than serial ~0.3s.
    assert elapsed < rl.min_interval * 2.7, (
        f"fallback sync callers appear to have serialized behind _sync_lock (elapsed={elapsed:.3f}s)"
    )


def test_fallback_acquire_sync_does_not_block_circuit_breaker_calls(monkeypatch):
    """allow_call, report_failure, and report_success must return immediately while another thread sleeps in acquire_sync."""
    from app.config import settings

    monkeypatch.setattr(settings, "RATE_LIMIT_DB_BACKED", False)

    rl = rate_limiter.RateLimiter(calls_per_minute=300, name="fallback_sync_breaker")  # 0.2s
    sleeping = threading.Event()
    release_sleep = threading.Event()

    def controlled_sleep(_delay):
        sleeping.set()
        release_sleep.wait(timeout=0.5)

    monkeypatch.setattr(rate_limiter.time, "sleep", controlled_sleep)

    rl._last_call_time = time.monotonic()
    worker = threading.Thread(target=rl.acquire_sync)
    worker.start()
    try:
        assert sleeping.wait(timeout=1.0), "acquire_sync did not enter time.sleep"

        start = time.monotonic()
        assert rl.allow_call() is True
        rl.report_failure()
        assert rl.allow_call() is False
        rl.report_success()
        assert rl.allow_call() is True
        elapsed = time.monotonic() - start
    finally:
        release_sleep.set()
        worker.join(timeout=2.0)

    assert not worker.is_alive()
    assert elapsed < 0.05, (
        f"circuit breaker operations blocked behind sleeping acquire_sync (elapsed={elapsed:.3f}s)"
    )
