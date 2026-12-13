## LRU Cache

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
