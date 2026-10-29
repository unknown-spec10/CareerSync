"""Small in-process TTL cache for expensive-but-stable read paths.

Scope is deliberately tiny: values that are cheap to recompute, expensive to
fetch, and tolerable to serve slightly stale (dashboard aggregates, derived
market statistics). It is per-process — on Cloud Run each instance keeps its
own copy, which is exactly what we want for read-through data with no shared
invalidation problem.

Do not put per-user data or anything that must be consistent across instances
in here; use the database for that.
"""

import threading
import time
from typing import Any, Callable, Dict, Hashable, Optional, Tuple


class TTLCache:
    def __init__(self, ttl_seconds: float, max_entries: int = 128):
        self._ttl = float(ttl_seconds)
        self._max_entries = max_entries
        self._lock = threading.Lock()
        self._store: Dict[Hashable, Tuple[float, Any]] = {}

    def get_or_compute(self, key: Hashable, compute: Callable[[], Any]) -> Any:
        """Return the cached value or compute and store it.

        The compute call runs outside the lock: slow work must not block readers
        of other keys, and a duplicate computation under contention is cheaper
        than serialising every reader behind one query.
        """
        now = time.monotonic()
        with self._lock:
            entry = self._store.get(key)
            if entry is not None and entry[0] > now:
                return entry[1]

        value = compute()

        with self._lock:
            if len(self._store) >= self._max_entries:
                self._prune(now)
                if len(self._store) >= self._max_entries:
                    oldest_key = min(self._store, key=lambda k: self._store[k][0])
                    self._store.pop(oldest_key, None)
            self._store[key] = (now + self._ttl, value)
        return value

    def invalidate(self, key: Optional[Hashable] = None) -> None:
        with self._lock:
            if key is None:
                self._store.clear()
            else:
                self._store.pop(key, None)

    def _prune(self, now: float) -> None:
        for expired in [k for k, (expires, _) in self._store.items() if expires <= now]:
            self._store.pop(expired, None)
