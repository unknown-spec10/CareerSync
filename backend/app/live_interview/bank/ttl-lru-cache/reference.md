---
time_complexity: O(1) get, O(log C) amortized put
space_complexity: O(C)
summary: Pair an insertion-ordered LRU map with a lazy expiry min-heap keyed by `expires_at` so expired slots are reclaimed before any live LRU entry is evicted.
edge_cases: Updating an existing key refreshes both its TTL and recency without evicting; `now - put_now >= ttl_seconds` is expired and must not resurrect on `get`; expired entries are evicted before live least-recently-used entries.
---

## Approach & Intuition

A plain LRU cache only tracks recency, whereas a TTL-LRU cache must also guarantee that **expired entries are evicted before live entries** regardless of recency.

Combine two structures:
1. **LRU ordered map (`OrderedDict` / `Map` / `std::list` + `unordered_map`):** Stores `key -> (value, expires_at, version)` in recency order for `O(1)` hits and LRU eviction.
2. **Lazy expiry min-heap:** Stores `(expires_at, version, key)` ordered by earliest expiration.

When `put(key, value, ttl_seconds, now)` runs:
- Purge any expired entries from the top of the min-heap (`expires_at <= now`), skipping stale versions that were already updated or evicted.
- Insert or update `key` with a fresh `version` and `expires_at = now + ttl_seconds`, refreshing its recency and pushing `(expires_at, version, key)` to the heap.
- If the live cache size still exceeds `capacity`, evict the least-recently-used key from the ordered map.

When `get(key, now)` runs:
- If `key` is absent, return `""`.
- If `now >= expires_at`, delete `key` immediately and return `""` without refreshing recency.
- Otherwise promote `key` to most-recent and return `value`.

## Complexity Analysis

- **Time complexity:** `O(1)` average for `get`; `O(log C)` amortized for `put` where `C` is the cache capacity (each heap entry is pushed once and popped at most once).
- **Space complexity:** `O(C)` live entries; periodic heap compaction keeps stale version entries bounded by `O(C)`.

## Key Edge Cases & Follow-ups

- **Boundary expiry:** `age == ttl_seconds` (`now >= put_now + ttl_seconds`) is already expired.
- **Lazy vs. active expiry:** Checking expiry on `get` plus draining the min-heap on `put` bounds memory without background threads.
