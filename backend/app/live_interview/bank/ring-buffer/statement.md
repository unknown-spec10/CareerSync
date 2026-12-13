## Fixed-Capacity Ring Buffer

The workhorse queue of embedded systems: a FIFO with **fixed** memory.

**Interface:** `RingBuffer(capacity)`, `push(item) -> bool`,
`pop() -> value` (an empty string means empty; test values are never empty),
`size() -> int`

Rules:
1. FIFO: `pop` returns the oldest item.
2. `push` on a full buffer returns `False` and stores nothing — no
   overwrite, no silent drop.
3. `pop` on an empty buffer is a miss (`""`).
4. Memory is allocated once: no reallocation or unbounded growth however
   many push/pop cycles run, and every operation is O(1).

Follow-up (be ready to discuss): the full/empty ambiguity (count field
versus one wasted slot), interrupt-safety without locks (single-producer
single-consumer), and why `pop(0)` on a list quietly turns O(n).
