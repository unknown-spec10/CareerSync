"""Process-wide per-applicant lock shared by recommendation entry points.

Both the sync profile PATCH route and the async recommendation generation route
mutate recommendation rows for one applicant, so they must serialize on the same
lock. The demo runs a single instance; a multi-instance deployment needs a
database-level guard as the backstop.
"""

from __future__ import annotations

import asyncio
import threading
import weakref

# Weak values keep the map from pinning one lock per applicant forever: a lock
# stays alive while its holder/waiters reference it and is collected afterwards.
_LOCKS: "weakref.WeakValueDictionary[int, ApplicantLock]" = weakref.WeakValueDictionary()
_LOCKS_GUARD = threading.Lock()


class ApplicantLock:
    """Lock usable from sync worker threads and async request handlers."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._waiters: list[object] = []

    def locked(self) -> bool:
        return self._lock.locked()

    def __enter__(self) -> "ApplicantLock":
        self._lock.acquire()
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self._lock.release()

    async def __aenter__(self) -> "ApplicantLock":
        if self._lock.acquire(blocking=False):
            return self
        token = object()
        self._waiters.append(token)
        try:
            delay = 0.005
            while not self._lock.acquire(blocking=False):
                await asyncio.sleep(delay)
                delay = min(delay * 2, 0.05)
            return self
        finally:
            self._waiters.remove(token)

    async def __aexit__(self, exc_type, exc, tb) -> None:
        self._lock.release()


def get_applicant_lock(applicant_id: int) -> ApplicantLock:
    """Return the process-wide lock for one applicant's recommendation work."""
    with _LOCKS_GUARD:
        lock = _LOCKS.get(applicant_id)
        if lock is None:
            lock = ApplicantLock()
            _LOCKS[applicant_id] = lock
        return lock
