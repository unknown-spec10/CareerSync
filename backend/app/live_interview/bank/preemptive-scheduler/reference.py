import heapq


def timeline(tasks: list[dict]) -> list[tuple[str, int]]:
    """Event-driven O(N log N) preemptive priority scheduler timeline."""
    if not tasks:
        return []
    ordered = sorted(tasks, key=lambda t: (t["start"], -t["priority"], t["id"]))
    n = len(ordered)
    ready: list[tuple[int, int, str, int]] = []  # (-priority, start, id, remaining)
    segments: list[list] = []
    idx = 0
    now = 0

    while idx < n or ready:
        if not ready:
            now = max(now, ordered[idx]["start"])
        while idx < n and ordered[idx]["start"] <= now:
            t = ordered[idx]
            heapq.heappush(ready, (-t["priority"], t["start"], t["id"], t["duration"]))
            idx += 1

        neg_prio, start, task_id, remaining = heapq.heappop(ready)
        if idx < n:
            run = min(remaining, ordered[idx]["start"] - now)
        else:
            run = remaining

        if segments and segments[-1][0] == task_id:
            segments[-1][1] += run
        else:
            segments.append([task_id, run])

        now += run
        remaining -= run
        if remaining > 0:
            heapq.heappush(ready, (neg_prio, start, task_id, remaining))

    return [(task_id, units) for task_id, units in segments]
