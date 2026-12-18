---
time_complexity: O(1) observe, O(U log K) top
space_complexity: O(U)
summary: Accumulate item counts in an O(1) hash map on `observe`, and extract the top `k` items on `top()` using a bounded heap or partial sort ordered by count descending then item ascending.
edge_cases: Calling `top()` with `k <= 0` or zero observations returns `[]`; fewer than `k` distinct items returns all items sorted; ties break alphabetically ascending.
---

## Approach & Intuition

Because `observe(item)` is called far more frequently than `top()` in high-throughput streams, keeping `observe` `O(1)` avoids paying a sorting or rebalancing penalty on every event.

1. Maintain a frequency hash map `counts[item] += 1` in `O(1)` per `observe`.
2. On `top()`:
   - Rank entries by `(-count, item)` and return the first `min(k, U)` item keys.
   - Using `heapq.nsmallest(k, ...)` (Python) or `std::partial_sort` (C++) gives `O(U log k)` time instead of sorting all `U` distinct keys when `k << U`.

## Complexity Analysis

- **Time complexity:** `O(1)` average per `observe(item)`; `O(U log k)` per `top()` (or `O(U log U)` with full sort in JS where `U` is the number of distinct items).
- **Space complexity:** `O(U)` for the frequency map.

## Key Edge Cases & Follow-ups

- **Late-rising items:** Because counts are authoritative for all observed items, a late burst can overtake earlier leaders immediately.
- **Read-heavy streams:** If `top()` is called after every `observe()`, pair the frequency map with an ordered set / indexed heap so each `observe()` updates rank in `O(log U)` and `top()` reads the top `k` in `O(k)`.
- **Sliding time window:** Combine bucketed time slices (e.g., 1-second ring buckets) or a Count-Min Sketch for approximate heavy hitters under strict memory caps.
