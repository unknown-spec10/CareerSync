---
time_complexity: O(1) amortized
space_complexity: O(C * L)
summary: Maintain a per-client queue of admitted timestamps, evicting entries older than `timestamp - window` before checking the limit, and lazily deleting empty client queues.
edge_cases: Identical timestamps count as distinct requests; rejected requests must never be recorded; inactive client keys are lazily removed when their queue empties.
---

## Approach & Intuition

A sliding-window rate limiter needs to answer how many **admitted** requests a client has made in `(timestamp - 60, timestamp]`. Because timestamps per client arrive in non-decreasing order, a FIFO queue (deque) stores admitted timestamps in sorted order automatically.

On each `allow(client_id, timestamp)` call:
1. Compute `cutoff = timestamp - 60` (or `timestamp - 60_000` in milliseconds for C++).
2. Pop expired timestamps from the front while `queue[0] <= cutoff`.
3. If the remaining queue length is already at the limit (`5`), return `False` **without** appending the rejected timestamp.
4. Otherwise append `timestamp` and return `True`.
5. If a client's queue becomes empty and the request is rejected (or during lazy sweep), delete the client key so inactive clients do not leak memory.

## Complexity Analysis

- **Time complexity:** `O(1)` amortized per `allow` call. Every admitted timestamp is appended once and popped at most once.
- **Space complexity:** `O(C * L)` where `C` is the number of active clients and `L = 5` is the per-window limit.

## Key Edge Cases & Follow-ups

- **Rejected requests are not stored:** Storing a rejected timestamp would extend the client's lockout window unfairly.
- **Duplicate timestamps:** Two requests at the exact same timestamp are two distinct requests; keep both in the deque.
- **Distributed extension:** In a multi-node API gateway, move per-client state to Redis using a sorted set (`ZREMRANGEBYSCORE` + `ZCARD` + `ZADD` inside a Lua script for atomicity) or a sliding-window counter approximation to cut per-request memory.
