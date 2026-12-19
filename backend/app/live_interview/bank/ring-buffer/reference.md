---
time_complexity: O(1)
space_complexity: O(C)
summary: Pre-allocate a fixed-size array of `capacity` slots with modulo-wrapping `head` and `tail` indices plus an explicit `count` field to distinguish full from empty in O(1) without reallocation.
edge_cases: `push` on a full buffer returns `False` without overwriting; `pop` on an empty buffer returns `""`; popped slots are cleared so old string references are not retained in GC languages.
---

## Approach & Intuition

Using `list.pop(0)` or `Array.shift()` shifts every remaining element in `O(C)` time and triggers hidden reallocations. A ring buffer keeps memory fixed and every operation `O(1)` by treating a single pre-allocated array as circular:

- `buf`: fixed array of length `capacity`, allocated once in the constructor.
- `head`: index of the oldest item to pop next.
- `tail`: index where the next pushed item will be written.
- `count`: number of live elements (`0 <= count <= capacity`).

Operations:
- **`push(item)`:** If `count == capacity`, return `False`. Otherwise write `buf[tail] = item`, advance `tail = (tail + 1) % capacity`, increment `count`, and return `True`.
- **`pop()`:** If `count == 0`, return `""`. Otherwise read `item = buf[head]`, clear `buf[head] = ""`, advance `head = (head + 1) % capacity`, decrement `count`, and return `item`.
- **`size()`:** Return `count`.

## Complexity Analysis

- **Time complexity:** `O(1)` worst-case for `push`, `pop`, and `size`.
- **Space complexity:** `O(C)` fixed allocation up front; zero heap growth during operation.

## Key Edge Cases & Follow-ups

- **Full vs. empty disambiguation:** Tracking `count` uses all `C` slots cleanly. An alternative is reserving one wasted slot (`(tail + 1) % (C + 1) == head`), which avoids a shared counter in lock-free single-producer single-consumer (SPSC) queues using atomic `head`/`tail` acquire-release indices.
- **Zero capacity:** Guard `capacity <= 0` so `push` always returns `False` and never divides by zero.
