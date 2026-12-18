---
time_complexity: O(N log N)
space_complexity: O(N)
summary: Sort tasks by arrival time and simulate event-to-event using a priority queue ordered by `(-priority, start, id)`, advancing time directly to the next arrival or task completion and coalescing adjacent segments of the same task.
edge_cases: Idle gaps produce no segments; consecutive units by the same task merge into one segment; a preempted and later resumed task produces a new segment; ties break by earlier `start` then smaller `id`.
---

## Approach & Intuition

Stepping one unit at a time takes `O(N * U)` where `U` is total duration and stalls on large durations or sparse start times. Instead, the running task can only change at two kinds of events:
1. A new task **arrives** (`start`).
2. The currently running task **finishes** (`remaining == 0`).

Algorithm:
1. Sort all tasks by `start` ascending.
2. Maintain a priority queue of ready tasks ordered by `(-priority, start, id)`.
3. Track `t` (current clock) and `i` (next unarrived task):
   - If the ready queue is empty, jump `t` directly to `tasks[i].start` (skipping idle gaps).
   - Push all tasks with `start <= t` into the ready queue.
   - Pop the highest-priority task. Compute `run = min(remaining, tasks[i].start - t)` (or `remaining` if no more arrivals remain).
   - Advance `t += run`, decrement `remaining -= run`, and merge `(id, run)` into the output timeline if the last segment has the same `id`.
   - If `remaining > 0`, push the task back into the ready queue.

## Complexity Analysis

- **Time complexity:** `O(N log N)`. Each of the `N` tasks arrives once and completes once, so at most `2N` heap operations occur regardless of how large task durations are.
- **Space complexity:** `O(N)` for the sorted list, priority queue, and output segments.

## Key Edge Cases & Follow-ups

- **Same-task coalescing:** If a lower-priority task arrives while a higher-priority task is running, the higher-priority task is popped again immediately and its two slices merge into a single `[id, units]` segment.
- **Real OS schedulers:** Production schedulers add time slices (quantums), aging to prevent starvation of low-priority tasks, and CPU-affinity to preserve L1/L2 cache locality.
