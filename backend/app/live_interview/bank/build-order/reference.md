---
time_complexity: O((V + E) log V)
space_complexity: O(V + E)
summary: Run Kahn's topological sort using a min-heap over ready steps so the alphabetically smallest runnable step is always chosen next, ignoring external dependencies that never appear as steps.
edge_cases: Empty input returns `[]`; external dependencies (never listed as `step`) are ignored; duplicate dependency edges must be deduplicated; any cycle produces fewer than `V` scheduled steps and returns `[]`.
---

## Approach & Intuition

Deterministic build ordering is Kahn's topological sort with a priority queue (min-heap) instead of a plain FIFO queue:

1. Collect the set of schedulable `steps` (every `pair[0]`).
2. Build directed edges `depends_on -> step` **only** when `depends_on` is itself in `steps` (rule 3: external dependencies do not block anything). Deduplicate edges so duplicate pairs do not double-count in-degree.
3. Push all steps with `in_degree == 0` into a min-heap.
4. Repeatedly pop the alphabetically smallest step, append it to the result, and decrement the in-degree of each dependent step — pushing any step whose in-degree reaches `0`.
5. If `len(result) != len(steps)`, a cycle exists; return `[]`.

## Complexity Analysis

- **Time complexity:** `O((V + E) log V)` where `V` is the number of distinct steps and `E` is the number of unique internal dependency edges.
- **Space complexity:** `O(V + E)` for the adjacency lists, in-degree table, and min-heap.

## Key Edge Cases & Follow-ups

- **External inputs:** A dependency like `"stdlib"` that never appears as `pair[0]` is excluded from `steps` and ignored.
- **Cycle reporting:** To report which steps form a cycle, inspect the remaining nodes with `in_degree > 0` after Kahn's loop and run a quick DFS to extract a concrete cycle path.
