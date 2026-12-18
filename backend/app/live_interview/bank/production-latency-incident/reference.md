---
summary: Mitigate user impact first via canary rollback or feature flag, then diagnose DB connection pool starvation caused by either a cache-key-miss stampede or a slow synchronous audit-log write holding transactions open.
---

## 1. Immediate User Mitigation (First 5–10 Minutes)

Separate **stopping the bleeding** from **deep root-cause analysis**:
1. **Confirm blast radius & timeline:** Verify error/latency spike aligns cleanly with the deploy timestamp (20 minutes ago) and check whether any DB migration was irreversible.
2. **Capture fleeting evidence before mutating state:** Snapshot `pg_stat_activity` (active queries, wait events, idle-in-transaction counts), pool metrics, and recent deploy diff so rollback does not erase clues.
3. **Mitigate immediately:** Toggle off the audit-log feature flag (if guarded) or **roll back the release** to the previous known-good revision. Confirm p99 latency, timeout rate, and DB pool wait time return to baseline.

## 2. Why p99 Spiked While p50 and App CPU Stayed Flat

Flat app CPU (~35%) + rising DB connection pool wait time + unchanged p50 (110ms -> 125ms) + exploding p99 (180ms -> 4.2s) is a classic **queueing / pool-starvation signature**: most requests still grab a free connection quickly, while the tail queues behind a small number of slow or blocked DB connections until hitting the pool checkout timeout (3% timeouts).

## 3. Concrete Hypotheses & Targeted Diagnostic Checks

### Hypothesis A: Cache Key Format Change Caused a Cold-Cache / Stampede Spike
- **Mechanism:** Changing the cache key format invalidated 100% of cached responses simultaneously, or broke key normalization so requests miss cache and hit the DB concurrently on hot keys.
- **How to confirm/rule out:** Compare Redis/cache hit rate before vs. after deploy; check DB QPS on the read query behind the cache; inspect cache key namespace cardinality and eviction rate.

### Hypothesis B: Synchronous Audit-Log Write Holding DB Connections / Locks Open
- **Mechanism:** The new audit-log insert either runs inside an existing transaction (extending connection hold time), triggers lock contention on a hot table/index/sequence, or performs an unindexed lookup/check before inserting.
- **How to confirm/rule out:** Query `pg_stat_activity` and `pg_locks` for blocked writers or long `idle in transaction` sessions; inspect slow-query logs / `pg_stat_statements` for the new audit-log statement; check distributed traces for the 4.2s requests to see whether time is spent in `pool_acquire` vs. `INSERT audit_log`.

### Hypothesis C: Connection Leak or Unbounded Pool Hold on Error Path
- **Mechanism:** A new error branch in the audit-log write fails to close/release a DB session back to the pool, gradually shrinking effective pool capacity over 20 minutes.
- **How to confirm/rule out:** Graph checked-out connections over time since deploy — a monotonic climb toward `pool_size` confirms a leak; a step-change at deploy points to Hypothesis A or B.

## 4. Short-Term Fix & Long-Term Guardrails

- **Short-term fix:**
  - If cache-key miss: dual-read old/new key during migration or warm keys before cutover, plus singleflight / request coalescing on hot keys.
  - If audit-log contention: decouple audit writes out of the hot transaction (asynchronous durable queue / outbox or separate low-contention append table without blocking the critical path) and enforce strict statement + lock timeouts.
- **Long-term guardrails:**
  - Canary deploys (5% -> 25% -> 100%) with automated rollback on p99 latency or error-rate regression.
  - Load-test against realistic pool sizes with production-like cache cold-start scenarios.
  - Instrument DB pool wait time, checkout duration, `idle_in_transaction`, and cache hit ratio with alerts before timeouts hit users.
