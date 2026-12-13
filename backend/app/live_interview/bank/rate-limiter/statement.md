## Sliding-Window Rate Limiter

Design and implement an in-memory rate limiter for an API gateway.

**Rule:** a client is allowed at most **5 requests in any 60-second sliding window**.
Requests over the limit are rejected (`allow` returns `False`) and do not reset the window.

**Interface:** `allow(client_id, timestamp) -> bool`

Requirements:
1. The window is **sliding**, not fixed buckets — a burst of 5 requests at t=0 is
   followed by another allowed request only after t=60.
2. Timestamps per client arrive in non-decreasing order; handle identical timestamps.
3. Memory must not grow unbounded with client count — inactive clients must be evicted eventually.
4. Target O(1) amortized time per call.

Follow-up (be ready to discuss): burst behavior across many keys, worst-case memory, and how you
would extend this to a distributed setting.
