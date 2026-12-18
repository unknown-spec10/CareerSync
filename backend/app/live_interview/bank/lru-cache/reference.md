---
time_complexity: O(1)
space_complexity: O(C)
summary: Combine a hash map for O(1) key lookup with a doubly linked list (or insertion-ordered map) to promote accessed keys and evict the least recently used key in O(1) time.
edge_cases: Updating an existing key via `put` must not trigger eviction; `get` on a missing key returns `-1` without mutating recency; capacity 1 evicts on every new distinct key.
---

## Approach & Intuition

An LRU cache needs two operations in `O(1)` time:
- **Lookup by key** (`O(1)` via a hash map).
- **Recency ordering & eviction** (`O(1)` via a doubly linked list where the head/back is most recent and the tail/front is least recent).

In Python (`collections.OrderedDict`) and JavaScript (`Map`), the built-in hash table preserves insertion order with `O(1)` delete and re-insert, giving us the exact same doubly-linked-list-plus-hash-map structure under the hood. In C++, we pair `std::list<std::pair<int, int>>` with `std::unordered_map<int, list::iterator>` and use `std::list::splice` to move nodes in `O(1)` without reallocating.

## Complexity Analysis

- **Time complexity:** `O(1)` average for both `get` and `put`.
- **Space complexity:** `O(C)` where `C` is the cache capacity.

## Key Edge Cases & Follow-ups

- **Update vs. insert:** Calling `put` on an existing key updates its value and moves it to most-recent; it must never evict another key even when at capacity.
- **Misses do not mutate order:** `get` for an absent key returns `-1` immediately.
- **Concurrency:** In multi-threaded systems, shard the cache by key hash into `N` striped buckets (each with its own lock) to reduce lock contention.
