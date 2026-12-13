## Merge Intervals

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
