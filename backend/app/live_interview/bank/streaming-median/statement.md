## Running Median of a Stream

Maintain the **median** of every integer observed so far.

**Interface:** `MedianStream`, `observe(value)`, `median() -> float`

Rules:
1. `observe(value)` records one integer; duplicates and negatives count.
2. `median()` returns the middle value for an odd count, or the mean of the
   two middle values for an even count, as a float.
3. The answer reflects the observations at the moment `median()` is called;
   there is no windowing.

Follow-up (be ready to discuss): the two-heap invariant (max-heap below,
min-heap above, sizes within one), rebalancing on every observe, and how a
sliding-window median changes the data-structure choice.
