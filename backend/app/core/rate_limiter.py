"""AI-call pacing and a circuit breaker that survive across instances.

State lives in the ``rate_limit_state`` table so N Cloud Run instances share one
pacing budget and one breaker instead of each keeping private copies. When the
database is unreachable the class degrades to the original in-process behaviour:
a rate limiter must never be the reason an AI call fails.

Public API (used by ``core/llm_router.py`` and ``recommendation/explainer.py``):
``acquire()``, ``acquire_sync()``, ``allow_call()``, ``report_success()``,
``report_failure()``, plus the ``groq_limiter`` / ``opencode_limiter`` singletons.
"""

import asyncio
import logging
import threading
import time
from collections.abc import Callable

from sqlalchemy import select

logger = logging.getLogger(__name__)

# Circuit breaker states
STATE_CLOSED = "CLOSED"
STATE_OPEN = "OPEN"
STATE_HALF_OPEN = "HALF_OPEN"

# A half-open trial call that never reports back is assumed dead after this long.
TRIAL_TIMEOUT_SECONDS = 15.0

# Sentinel meaning "database unusable, use the in-process path".
_DB_UNAVAILABLE = object()


class RateLimiter:
    def __init__(self, calls_per_minute: int, name: str | None = None):
        self.min_interval = 60.0 / calls_per_minute
        self.name = name

        self._last_call_time = 0.0
        self._async_lock = asyncio.Lock()
        self._sync_lock = threading.Lock()

        # In-process fallback state
        self.state = STATE_CLOSED
        self.last_state_change = 0.0
        self.cooldown_duration = 60.0  # seconds the circuit stays OPEN before testing
        self.trial_in_progress = False
        self.trial_start_time = 0.0

        self._db_warned = False

    # ------------------------------------------------------------------
    # Database plumbing
    # ------------------------------------------------------------------

    def _db_enabled(self) -> bool:
        if not self.name:
            return False
        try:
            from ..config import settings

            if not bool(settings.RATE_LIMIT_DB_BACKED):
                return False
            # ``SELECT ... FOR UPDATE`` is a no-op on SQLite. Two sessions can
            # read the same last_call_at and both claim the slot, so the DB path
            # is unsafe there. Detect the dialect actually bound to the session
            # factory (not just the configured backend) and fall back to the
            # in-process lock. An unfamiliar/mocked factory is still tried: its
            # failure degrades to in-process state in ``_run_locked``.
            from ..db import helpers

            factory = getattr(helpers, "SessionLocal", None)
            kw = getattr(factory, "kw", {}) or {}
            bind = kw.get("bind")
            dialect = getattr(getattr(bind, "dialect", None), "name", None)
            if dialect == "sqlite":
                return False
            return True
        except Exception:
            return True

    def _select_for_update(self, db, model):
        return db.scalars(select(model).where(model.name == self.name).with_for_update()).first()

    def _run_locked(self, mutate: Callable):
        """Run ``mutate(row, now)`` under a row lock and return its result.

        Returns ``_DB_UNAVAILABLE`` when the database cannot be used, so callers
        degrade to in-process state instead of raising into the AI call path.
        """
        if not self._db_enabled():
            return _DB_UNAVAILABLE

        from ..db.helpers import SessionLocal
        from ..db.rate_limit import RateLimitState

        db = SessionLocal()
        try:
            now = time.time()
            row = self._select_for_update(db, RateLimitState)
            if row is None:
                db.add(
                    RateLimitState(
                        name=self.name,
                        last_call_at=0.0,
                        state=STATE_CLOSED,
                        last_state_change=0.0,
                        trial_start_time=0.0,
                    )
                )
                try:
                    db.flush()
                except Exception:
                    # Another instance created the row first — re-read it.
                    db.rollback()
                row = self._select_for_update(db, RateLimitState)
                if row is None:
                    raise RuntimeError("rate_limit_state row unavailable")

            result = mutate(row, now)
            db.commit()
            return result
        except Exception as exc:
            try:
                db.rollback()
            except Exception:
                pass
            if not self._db_warned:
                logger.warning(
                    "DB-backed rate limiter unavailable (%s); using in-process state", exc
                )
                self._db_warned = True
            return _DB_UNAVAILABLE
        finally:
            try:
                db.close()
            except Exception:
                pass

    # ------------------------------------------------------------------
    # Pacing
    # ------------------------------------------------------------------

    def _reserve_slot(self):
        """Claim the next call slot; returns seconds to wait, or the sentinel."""

        def mutate(row, now):
            last_call_at = float(row.last_call_at or 0.0)
            wait = max(0.0, last_call_at + self.min_interval - now)
            row.last_call_at = max(now, last_call_at + self.min_interval)
            return wait

        return self._run_locked(mutate)

    async def acquire(self):
        """Async — await this before every AI API call."""
        wait = await asyncio.to_thread(self._reserve_slot)
        if wait is not _DB_UNAVAILABLE:
            if wait > 0:
                logger.debug(f"Rate limiter sleeping {wait:.1f}s")
                await asyncio.sleep(wait)
            return

        async with self._async_lock:
            now = time.monotonic()
            next_slot = max(now, self._last_call_time + self.min_interval)
            wait = next_slot - now
            self._last_call_time = next_slot

        if wait > 0:
            logger.debug(f"Rate limiter sleeping {wait:.1f}s")
            await asyncio.sleep(wait)

    def acquire_sync(self):
        """Sync — for non-async callers (backfill scripts, sync background tasks)."""
        wait = self._reserve_slot()
        if wait is not _DB_UNAVAILABLE:
            if wait > 0:
                logger.debug(f"Rate limiter sleeping {wait:.1f}s")
                time.sleep(wait)
            return

        with self._sync_lock:
            now = time.monotonic()
            next_slot = max(now, self._last_call_time + self.min_interval)
            wait = next_slot - now
            self._last_call_time = next_slot

        if wait > 0:
            logger.debug(f"Rate limiter sleeping {wait:.1f}s")
            time.sleep(wait)

    # ------------------------------------------------------------------
    # Circuit Breaker API
    # ------------------------------------------------------------------

    def allow_call(self) -> bool:
        """Check whether the breaker permits a call, advancing OPEN→HALF_OPEN."""

        def mutate(row, now):
            state = row.state or STATE_CLOSED
            if state == STATE_CLOSED:
                return True
            if state == STATE_OPEN:
                if now - float(row.last_state_change or 0.0) >= self.cooldown_duration:
                    row.state = STATE_HALF_OPEN
                    row.last_state_change = now
                    row.trial_start_time = now
                    logger.info("Circuit breaker transitioned to HALF_OPEN. Allowing trial call.")
                    return True
                return False
            # HALF_OPEN: one trial call at a time
            trial_start = float(row.trial_start_time or 0.0)
            if trial_start and (now - trial_start < TRIAL_TIMEOUT_SECONDS):
                return False
            row.trial_start_time = now
            return True

        allowed = self._run_locked(mutate)
        if allowed is not _DB_UNAVAILABLE:
            return bool(allowed)

        with self._sync_lock:
            now = time.monotonic()
            if self.state == STATE_CLOSED:
                return True
            if self.state == STATE_OPEN:
                if now - self.last_state_change >= self.cooldown_duration:
                    self.state = STATE_HALF_OPEN
                    self.trial_in_progress = True
                    self.trial_start_time = now
                    logger.info("Circuit breaker transitioned to HALF_OPEN. Allowing trial call.")
                    return True
                return False
            if self.trial_in_progress and (now - self.trial_start_time < TRIAL_TIMEOUT_SECONDS):
                return False
            self.trial_in_progress = True
            self.trial_start_time = now
            return True

    def report_success(self):
        """Report a successful call. Closes the circuit breaker."""

        def mutate(row, now):
            if row.state != STATE_CLOSED:
                logger.info(f"Circuit breaker transitioned from {row.state} to CLOSED (success).")
                row.state = STATE_CLOSED
            row.trial_start_time = 0.0

        if self._run_locked(mutate) is not _DB_UNAVAILABLE:
            return

        with self._sync_lock:
            if self.state != STATE_CLOSED:
                logger.info(f"Circuit breaker transitioned from {self.state} to CLOSED (success).")
                self.state = STATE_CLOSED
            self.trial_in_progress = False
            self.trial_start_time = 0.0

    def report_failure(self):
        """Report a failed call. Trips the circuit breaker."""

        def mutate(row, now):
            if row.state != STATE_OPEN:
                logger.warning(
                    f"Circuit breaker tripped to OPEN for {self.cooldown_duration}s (failure)."
                )
                row.state = STATE_OPEN
                row.last_state_change = now
            row.trial_start_time = 0.0

        if self._run_locked(mutate) is not _DB_UNAVAILABLE:
            return

        with self._sync_lock:
            now = time.monotonic()
            if self.state != STATE_OPEN:
                logger.warning(
                    f"Circuit breaker tripped to OPEN for {self.cooldown_duration}s (failure)."
                )
                self.state = STATE_OPEN
                self.last_state_change = now
            self.trial_in_progress = False
            self.trial_start_time = 0.0


# Shared singletons — import these wherever you call AI
groq_limiter = RateLimiter(calls_per_minute=20, name="groq")  # Groq is generous, 20 is safe
opencode_limiter = RateLimiter(calls_per_minute=20, name="opencode")  # OpenAI-compatible endpoint
