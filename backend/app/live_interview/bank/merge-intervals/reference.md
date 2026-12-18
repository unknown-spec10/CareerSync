---
time_complexity: O(N log N)
space_complexity: O(N)
summary: Sort intervals by start coordinate and perform a single linear sweep, merging any interval whose start is less than or equal to the current merged interval's end.
edge_cases: Empty input returns `[]`; touching intervals like `[1, 3]` and `[3, 5]` must merge (`<=`); fully contained intervals must preserve `max(end, current_end)`.
---

## Approach & Intuition

Once intervals are sorted by their start coordinate (breaking ties by end), any intervals that overlap or touch must appear contiguously.

Perform a single pass maintaining the active merged interval:
1. If the result list is empty or `start > merged[-1][1]`, append `[start, end]` as a new disjoint interval.
2. Otherwise (`start <= merged[-1][1]`), extend the last merged interval's end to `max(merged[-1][1], end)`.

## Complexity Analysis

- **Time complexity:** `O(N log N)` dominated by sorting `N` intervals; the merge sweep itself is `O(N)`.
- **Space complexity:** `O(N)` for the sorted copy and output array (`O(log N)` auxiliary if sorting in place).

## Key Edge Cases & Follow-ups

- **Touching endpoints:** Using `start <= last_end` (not `<`) ensures `[1, 3]` and `[3, 5]` merge into `[1, 5]`.
- **Contained intervals:** Using `max(last_end, end)` ensures `[2, 3]` inside `[1, 10]` does not shrink the end to `3`.
- **Single-point intervals:** `[4, 4]` behaves naturally under the same condition.
- **Streaming follow-up:** For online interval insertions, maintain disjoint intervals in a balanced BST (e.g., `std::map` / Treap) keyed by start to merge affected neighbors in `O(log N)` amortized time per insert.
