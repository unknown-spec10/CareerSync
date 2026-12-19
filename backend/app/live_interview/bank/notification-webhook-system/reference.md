---
summary: Decouple event ingestion from outbound HTTP delivery with a durable log, per-endpoint rate/concurrency isolation, exponential backoff retries + DLQ, and HMAC-SHA256 signed payloads with timestamp replay protection.
---

## 1. Requirements & Delivery Guarantees

- **Delivery semantics:** **At-least-once** delivery with an immutable `event_id` (UUID/ULID) and `Idempotency-Key` header so receivers can deduplicate safely. Exactly-once over arbitrary external HTTP endpoints is impossible without distributed two-phase commit.
- **Ordering:** Best-effort per endpoint (strict global ordering amplifies head-of-line blocking when a single request stalls). Include monotonic `event_created_at` / sequence numbers so receivers can ignore stale state updates.
- **Timeouts & payload caps:** Cap payloads (e.g., 64–256 KB; send resource IDs rather than giant blobs) and enforce strict outbound HTTP connect (2s) and read (5–10s) timeouts.

## 2. End-to-End Architecture & Data Flow

1. **Event Producers -> Transactional Outbox / Ingest API:** Core services write domain events atomically (via a DB outbox table or direct durable publish) to a partitioned event log (Kafka / Pub/Sub) so events are never lost between DB commit and webhook dispatch.
2. **Fan-Out Router:** Consumes domain events, looks up active `webhook_subscriptions` (cached in Redis with short TTL + invalidation), creates a `delivery_attempt` record per matching endpoint, and enqueues delivery jobs.
3. **Delivery Workers (Async HTTP Pool):** Pull jobs, sign payloads, send `POST` requests with strict timeouts, record HTTP status / latency / truncated response body in `delivery_logs`, and either mark `succeeded` or schedule a retry.
4. **Retry Scheduler & Dead-Letter Queue (DLQ):** Failed deliveries (`5xx`, `429`, timeouts, network errors — not `4xx` except `408`/`429`) move to delayed retry queues with exponential backoff + jitter (e.g., 5s, 30s, 2m, 15m, 1h, 6h up to 24–72h). Exhausted deliveries land in a DLQ and trigger customer alerts/auto-disable rules.
5. **Delivery Logs & Replay API:** Append-only log store (partitioned Postgres/ClickHouse) powers the customer dashboard for inspecting attempt payloads, response codes, latency, and one-click manual replay.

## 3. Tenant Isolation & Noisy-Neighbor Protection

A single customer endpoint hanging for 30 seconds must never starve the other 9,999 endpoints:

- **Per-endpoint concurrency semaphores & rate limits:** Cap in-flight requests per `endpoint_id` (e.g., max 5–20 concurrent connections via Redis token bucket / semaphore) so a slow receiver cannot monopolize worker threads.
- **Tiered queues (Fast lane vs. Slow/Retry lane):** Separate fresh deliveries from retries, and demote endpoints whose recent p95 latency or failure rate exceeds a threshold into a dedicated slow-lane worker pool.
- **Circuit breaker per endpoint:** After consecutive failures (e.g., 100% failure over 5 minutes), open the circuit: park new events for delayed retry or pause the endpoint with customer notification instead of burning outbound sockets.

## 4. Security, Observability & Traffic Spikes

- **Authenticity & Replay Protection:** Sign every request with `HMAC-SHA256(secret, timestamp + "." + raw_body)` in a header like `X-Webhook-Signature: t=...,v1=...`. Support **dual active secrets** during key rotation, and advise receivers to reject timestamps older than 5 minutes.
- **SSRF Protection:** Resolve DNS at egress proxy time and block private/link-local IP ranges (`10.0.0.0/8`, `169.254.169.254`, `127.0.0.0/8`, IPv6 ULA); disable automatic HTTP redirects.
- **Spike absorption:** The durable queue absorbs ingestion bursts (e.g., 5k -> 50k events/s) while workers scale horizontally on queue lag and per-endpoint concurrency caps protect downstream customer servers from accidental DDoS.
- **Key metrics:** Queue lag per lane, delivery success rate by status class, p50/p95/p99 end-to-end delivery latency, circuit-open endpoint count, and DLQ growth rate.
