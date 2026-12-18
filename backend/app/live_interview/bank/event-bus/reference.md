---
time_complexity: O(1) subscribe/unsubscribe, O(H) emit
space_complexity: O(E + H)
summary: Store per-event listeners in an insertion-ordered map keyed by unique subscription IDs, snapshot listeners during `emit`, isolate exceptions per handler, and remove `once` listeners before invocation.
edge_cases: Unsubscribe must be idempotent; throwing handlers still count as invoked and must not block subsequent handlers; emitting an unknown event returns `0`; `once` handlers must never fire twice even if they throw.
---

## Approach & Intuition

A production event bus needs deterministic delivery order, safe unsubscribe, and fault isolation:

1. **Insertion-ordered listener registry:** Assign each subscription a monotonically increasing ID stored in an ordered map (`dict` in Python 3.7+, `Map` in JS, or `std::list` + ID map in C++). Insertion and deletion by ID are both `O(1)` while preserving subscription order.
2. **Idempotent unsubscribe:** The returned closure deletes its subscription ID from the event's listener map (and cleans up the event key when empty). Calling it multiple times is a safe no-op.
3. **`once()` semantics:** Remove the subscription *before* invoking the handler (or via a wrapper that calls `unsubscribe()` first), guaranteeing it runs at most once even if it raises or re-emits the same event.
4. **Snapshot & error isolation in `emit()`:** Iterate over a snapshot of the current listeners so mutations during delivery (like `once` removal or dynamic unsubscribe) never skip or duplicate handlers. Wrap each handler call in `try/except` (`try/catch`) so failures are isolated and every handler is counted.

## Complexity Analysis

- **Time complexity:** `O(1)` for `subscribe`, `once`, and `unsubscribe`; `O(H)` for `emit` where `H` is the number of active handlers on that event.
- **Space complexity:** `O(E + H)` across `E` active events and `H` total subscriptions.

## Key Edge Cases & Follow-ups

- **Re-entrancy:** Snapshotting listeners at the start of `emit` guarantees handlers added during an `emit` wait until the next `emit`, preventing infinite loops.
- **Memory leaks:** Always dispose returned unsubscribe handles on component unmount (or pair with `AbortSignal` / weak references in UI frameworks).
