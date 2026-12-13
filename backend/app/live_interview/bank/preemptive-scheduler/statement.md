## Preemptive Priority Scheduler Timeline

Simulate a single CPU and output the exact **execution timeline**.

**Interface:** `timeline(tasks) -> list of [task_id, units]` segments

Each task carries `id`, `start`, `duration` (≥1) and `priority`
(higher wins). One task runs at each integer time unit:

Rules:
1. At time `t` the running task is the highest-priority task that has
   arrived (`start <= t`) and is not finished.
2. Ties break by earlier `start`, then by the alphabetically smaller `id`.
3. Preemption is immediate: a newly arrived higher-priority task takes the
   next unit.
4. Consecutive units by the same task merge into **one** output segment;
   a resumed task gets a new segment. Idle gaps produce no output.

Follow-up (be ready to discuss): why unit simulation is O(n·u) and how an
event-queue formulation reaches O(n log n), plus what a real OS changes
(quantums, caches, fairness).
