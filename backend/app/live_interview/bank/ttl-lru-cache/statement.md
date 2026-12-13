## LRU Cache with TTL Eviction

A fixed-capacity cache where every entry also **expires**.

**Interface:** `TTLCache(capacity)`, `put(key, value, ttl_seconds, now)`,
`get(key, now) -> value` (an empty string means a miss; test values are never empty)

Rules:
1. At most `capacity` entries. `put` on an existing key updates the value and
   TTL and refreshes recency — it is not an insertion and never evicts.
2. `put` of a **new** key while at capacity evicts the least recently *used*
   (get hit or put) entry. An expired entry is never "recent", so expired
   slots are evicted first.
3. An entry is expired when `now - its_put_now >= ttl_seconds` at query
   time. `get` on an expired key is a miss and must not resurrect or refresh
   anything.
4. `get` on a live entry returns it and refreshes recency.
5. Timestamps per key arrive non-decreasing; memory must stay bounded no
   matter how many keys cycle through.

Follow-up (be ready to discuss): lazy versus active expiry, why the classic
one-empty-slot ring trick does not port here, and how you would instrument
eviction reasons in production.
