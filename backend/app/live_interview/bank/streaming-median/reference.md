---
time_complexity: O(log N) observe, O(1) median
space_complexity: O(N)
summary: Split observations across a max-heap for the lower half and a min-heap for the upper half, rebalancing after each insert so their sizes differ by at most 1 and the median sits at the heap tops.
edge_cases: Even counts must use floating-point division `(low + high) / 2.0` (avoiding integer truncation); duplicates and negative integers are preserved without special casing.
---

## Approach & Intuition

To answer `median()` in `O(1)` time without re-sorting the stream on every query, maintain two heaps that partition all seen values into two balanced halves:
- **`low` (max-heap):** Holds the smaller half of observations. Its top is the largest element in the lower half.
- **`high` (min-heap):** Holds the larger half of observations. Its top is the smallest element in the upper half.

**Invariant:**
1. Every element in `low` is `<=` every element in `high`.
2. `len(low) == len(high)` or `len(low) == len(high) + 1`.

On `observe(value)`:
1. Push `value` into `low`, then move `low`'s maximum into `high` (this guarantees ordering between the halves).
2. If `len(high) > len(low)`, move `high`'s minimum back into `low` (this restores the size balance).

On `median()`:
- If `len(low) > len(high)`, return `float(max(low))`.
- Otherwise return `(max(low) + min(high)) / 2.0`.

## Complexity Analysis

- **Time complexity:** `O(log N)` per `observe`, `O(1)` per `median`.
- **Space complexity:** `O(N)` to store all `N` observed integers.

## Key Edge Cases & Follow-ups

- **Integer overflow in C++:** Cast to `double` before adding (`(static_cast<double>(low.top()) + high.top()) / 2.0`) to prevent signed 32-bit overflow on extreme values.
- **Sliding-window median:** Pair the two heaps with lazy deletion (a hash map of pending-delete counts) or use a balanced BST / order-statistic tree to support `O(log W)` removals.
