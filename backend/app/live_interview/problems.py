"""Problem bank definitions (copied from Cadence; seeded into live_problems).

Each problem: statement (markdown), difficulty, duration, and per-language
starter code. Test harnesses live in live_interview/harnesses/ and are read
at seed time into the problem's test_harness JSON column. Adding a problem
later is data here plus its three harness files (see seed.py).
"""

from pathlib import Path

from ..db.live_interview import DEFAULT_DURATION_SEC

HARNESS_DIR = Path(__file__).parent / "harnesses"

# slug -> harness file prefix inside HARNESS_DIR
_HARNESS_PREFIX = {
    "rate-limiter": "rate_limiter_harness",
    "lru-cache": "lru_cache_harness",
    "merge-intervals": "merge_intervals_harness",
}

RATE_LIMITER_STATEMENT = """## Sliding-Window Rate Limiter

Design and implement an in-memory rate limiter for an API gateway.

**Rule:** a client is allowed at most **5 requests in any 60-second sliding window**.
Requests over the limit are rejected (`allow` returns `False`) and do not reset the window.

**Interface:** `allow(client_id, timestamp) -> bool`

Requirements:
1. The window is **sliding**, not fixed buckets — a burst of 5 requests at t=0 is
   followed by another allowed request only after t=60.
2. Timestamps per client arrive in non-decreasing order; handle identical timestamps.
3. Memory must not grow unbounded with client count — inactive clients must be evicted eventually.
4. Target O(1) amortized time per call.

Follow-up (be ready to discuss): burst behavior across many keys, worst-case memory, and how you
would extend this to a distributed setting.
"""

LRU_CACHE_STATEMENT = """## LRU Cache

Design a fixed-capacity in-memory cache with **O(1)** operations.

**Interface:** `LRUCache(capacity)`, `get(key) -> value or -1`, `put(key, value)`

Semantics:
1. `get` refreshes the key's recency; `put` on an existing key updates the value and
   refreshes it — it does **not** count as a new insertion.
2. When `put` adds a *new* key while the cache is at capacity, the least recently
   *used* key (by get or put) is evicted first.
3. `get` on a missing key returns `-1` and must not change any recency order.
4. Both operations must be O(1) amortized.

Follow-up (be ready to discuss): why an insertion-ordered dict alone is enough in Python,
and the equivalent structure in C++ (`std::list` + hash map).
"""

MERGE_INTERVALS_STATEMENT = """## Merge Intervals

Given a collection of `[start, end]` intervals, return the merged, sorted,
non-overlapping set.

**Interface:** `merge(intervals) -> list of [start, end]`

Rules:
1. Overlapping intervals merge into one covering both: `[1,3]` + `[2,6]` -> `[1,6]`.
2. **Touching intervals merge too**: `[1,3]` and `[3,5]` -> `[1,5]`.
3. An interval fully contained in another disappears: `[2,3]` inside `[1,10]`.
4. Input may be unsorted; output must be sorted by start with no overlaps.
5. Empty input returns an empty list.

Follow-up (be ready to discuss): the sort-then-sweep complexity, and how this
changes for streaming or insertion-ordered inputs.
"""


def _starter(python: str, javascript: str, cpp: str) -> dict[str, str]:
    return {"python": python, "javascript": javascript, "cpp": cpp}


PROBLEMS: dict[str, dict] = {
    "rate-limiter": {
        "title": "Design a Sliding-Window Rate Limiter",
        "statement": RATE_LIMITER_STATEMENT,
        "difficulty": "medium",
        "duration_sec": DEFAULT_DURATION_SEC,
        "starter_code": _starter(
            python='''from collections import defaultdict, deque


class RateLimiter:
    """allow(client_id, timestamp) -> True if the request is within limits."""

    def __init__(self) -> None:
        # your data structures here
        ...

    def allow(self, client_id: str, timestamp: float) -> bool:
        ...
''',
            javascript='''class RateLimiter {
  // Rule: at most 5 requests per client in any 60-second sliding window.
  constructor() {
    // your data structures here
  }

  // allow(clientId, timestamp) -> true if the request is within limits
  allow(clientId, timestamp) {
    // your code here
    return true;
  }
}

module.exports = RateLimiter;
''',
            cpp='''#include <deque>
#include <string>
#include <unordered_map>

class RateLimiter {
public:
    // Rule: at most 5 requests per client in any 60-second sliding window.
    bool allow(const std::string& client_id, long long timestamp) {
        // your code here
        return true;
    }
};
''',
        ),
    },
    "lru-cache": {
        "title": "Design an LRU Cache",
        "statement": LRU_CACHE_STATEMENT,
        "difficulty": "medium",
        "duration_sec": DEFAULT_DURATION_SEC,
        "starter_code": _starter(
            python='''class LRUCache:
    """get(key) -> value or -1; put(key, value); O(1) operations."""

    def __init__(self, capacity: int) -> None:
        # your data structures here
        ...

    def get(self, key: int) -> int:
        ...

    def put(self, key: int, value: int) -> None:
        ...
''',
            javascript='''class LRUCache {
  // get(key) -> value or -1; put(key, value); O(1) operations.
  constructor(capacity) {
    // your data structures here
  }

  get(key) {
    // your code here
    return -1;
  }

  put(key, value) {
    // your code here
  }
}

module.exports = LRUCache;
''',
            cpp='''#include <list>
#include <unordered_map>

class LRUCache {
public:
    // get(key) -> value or -1; put(key, value); O(1) operations.
    LRUCache(int capacity) {
        // your code here
    }

    int get(int key) {
        // your code here
        return -1;
    }

    void put(int key, int value) {
        // your code here
    }
};
''',
        ),
    },
    "merge-intervals": {
        "title": "Merge Overlapping Intervals",
        "statement": MERGE_INTERVALS_STATEMENT,
        "difficulty": "medium",
        "duration_sec": DEFAULT_DURATION_SEC,
        "starter_code": _starter(
            python='''def merge(intervals: list[list[int]]) -> list[list[int]]:
    """Merge overlapping/touching [start, end] intervals; sorted output."""
    ...
''',
            javascript='''// Merge overlapping/touching [start, end] intervals; sorted output.
function merge(intervals) {
  // your code here
  return intervals;
}

module.exports = merge;
''',
            cpp='''#include <algorithm>
#include <utility>
#include <vector>

// Merge overlapping/touching [start, end] intervals; sorted output.
std::vector<std::pair<int, int>> merge(std::vector<std::pair<int, int>> intervals) {
    // your code here
    return intervals;
}
''',
        ),
    },
}


# Exact case suites for host-side result validation. Every language harness for
# a problem must emit these IDs once each, in any order.
CASE_IDS: dict[str, list[str]] = {
    "rate-limiter": [
        "basic_burst", "sliding_eviction", "rejects_not_stored", "stress_20k_ops",
    ],
    "lru-cache": [
        "basic_eviction", "update_refreshes", "get_refreshes", "capacity_one",
        "stress_20k_ops",
    ],
    "merge-intervals": [
        "overlapping_pair", "touching_merges", "unsorted_input", "contained_dropped",
        "empty_input", "single_point", "stress_5k_intervals",
    ],
}


def harness_for(slug: str) -> dict:
    """Per-language harness sources plus the expected case IDs for host validation."""
    prefix = _HARNESS_PREFIX[slug]
    return {
        "python": (HARNESS_DIR / f"{prefix}.py").read_text(encoding="utf-8"),
        "javascript": (HARNESS_DIR / f"{prefix}.js").read_text(encoding="utf-8"),
        "cpp": (HARNESS_DIR / f"{prefix}.cpp").read_text(encoding="utf-8"),
        "case_ids": CASE_IDS[slug],
    }
