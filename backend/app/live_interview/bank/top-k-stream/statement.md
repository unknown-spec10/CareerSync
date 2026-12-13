## Top-K Items in a Stream

Maintain the **k hottest items** observed in a stream.

**Interface:** `TopK(k)`, `observe(item)`, `top() -> list of items`

Rules:
1. `observe(item)` records one occurrence; items may repeat indefinitely.
2. `top()` returns the k most frequent items, most frequent first, with ties
   broken **alphabetically** — the answer must be deterministic.
3. Fewer than k distinct items observed so far returns all of them, sorted
   by the same rules.
4. A late item can displace an early one: the answer is whatever the counts
   say at the moment `top()` is called.

Follow-up (be ready to discuss): the O(n log k) heap solution versus a full
count-then-sort, and how you would extend it to a sliding time window.
