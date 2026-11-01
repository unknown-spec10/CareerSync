# Cloud Run Migration

The demo build in this folder targets Google Cloud Run (two services) instead of
the single GCE VM. This file records what changed and what has actually been
verified — keep it honest: unverified items stay listed as gaps.

## What changed vs the VM build

| Area | VM build | This build | Why |
|---|---|---|---|
| RAG subsystem | `rag/` package, `/api/rag/*`, `/ask` page, `.rag_cache` | **removed entirely** | corpus never existed (`./docs` absent) so it indexed nothing; it also 500'd on `PermissionError: /app/resume_pipeline/.rag_cache`. Embeddings (MiniLM ONNX) kept — semantic matching still uses them |
| Resume parse | `BackgroundTasks` after the response | `POST /internal/parse` driven by **Cloud Tasks**, `BackgroundTasks` as fallback | Cloud Run throttles CPU once the response is sent; post-response work stalls or dies |
| AI rate limiter | in-process pacing + breaker | state in `rate_limit_state` table (`RATE_LIMIT_DB_BACKED`) | N instances each had their own budget → N× provider RPM and a breaker that only knew local failures |
| DB pool | SQLAlchemy defaults (5 + 10) | `PG_POOL_SIZE=2`, `PG_MAX_OVERFLOW=3`, `pool_pre_ping`, `pool_recycle=300` | 5 instances × 15 connections would exhaust Supabase |
| Files | gcsfuse mount + `STORAGE_BACKEND=local` | `STORAGE_BACKEND=gcs`, `FILE_STORAGE_PATH=/tmp/raw_files` | no fuse on Cloud Run; the GCS client path already existed |
| TLS / DNS / IP | Caddy + DuckDNS + ephemeral IP refresh + firewall rules | none | platform-provided https URL; the whole class of DNS/cert bugs disappears |
| Frontend | Vercel | `frontend/Dockerfile` → nginx on 8080, `VITE_API_URL` baked at build | one deployable image per service |

## Resume parse dispatch

Flow with `CLOUD_TASKS_ENABLED=true`:

1. Upload (or `POST /parse/{id}`) calls `dispatch_parse_task()` (`tasks/dispatch.py`).
2. `tasks/cloud_tasks.py` enqueues an HTTP task: `POST {CLOUD_TASKS_TARGET_URL}/internal/parse`,
   body `{applicant_id, applicant_dir}`, OIDC token for `CLOUD_TASKS_SERVICE_ACCOUNT`
   with `audience = CLOUD_TASKS_TARGET_URL`.
3. `/internal/parse` (`routers/internal.py`) authenticates (shared secret header
   or verified OIDC), runs `parse_resume_task` via `run_in_threadpool`, returns
   the result. Cloud Tasks retries the request on 5xx.

Safety properties:

- With `CLOUD_TASKS_ENABLED=false` the route returns **404** — no unauthenticated
  parse trigger is reachable on a public URL, and the endpoint is excluded from
  the OpenAPI schema.
- Any dispatch failure (queue missing, permissions, network) logs a warning and
  falls back to `BackgroundTasks`, so an upload never fails because of the queue.
  On Cloud Run that fallback is best-effort only — the queue must be healthy.

Required env: `CLOUD_TASKS_ENABLED`, `CLOUD_TASKS_PROJECT`, `CLOUD_TASKS_LOCATION`,
`CLOUD_TASKS_QUEUE`, `CLOUD_TASKS_TARGET_URL`, `CLOUD_TASKS_SERVICE_ACCOUNT`,
optional `CLOUD_TASKS_SECRET`.

## Rate limiting across instances

`core/rate_limiter.py` keeps the same public API (`acquire`, `acquire_sync`,
`allow_call`, `report_success`, `report_failure`, `groq_limiter`,
`opencode_limiter`) but stores pacing and breaker state in `rate_limit_state`.
Each operation runs one short transaction: `SELECT … FOR UPDATE`, compute, write,
commit — then sleeps **outside** the transaction. If the DB is unreachable the
class logs once and degrades to the original in-process behaviour.

Auth brute-force lockouts were already DB-backed (`security_attempts`), so they
were left alone; the remaining in-memory IP guards in `routers/deps.py` are a
soft DoS check only.

## Local run (what was verified)

```bash
docker compose -f docker-compose.local.yml up --build
# api  http://localhost:8000   (real Dockerfile, STORAGE_BACKEND=local, CLOUD_TASKS_ENABLED=false)
# web  http://localhost:8090   (nginx :8080, VITE_API_URL=http://localhost:8000)
```

Verified against the local SQLite demo database:

- `/health` 200, `/health/deep` 200 (db + storage), `/api/jobs` 200, `/docs` 200
- `/internal/parse` → 404 while Cloud Tasks is disabled
- OpenAPI: 70 paths, no `/api/rag/*`, no `/internal/*`
- CORS preflight from `http://localhost:3000` allowed
- web `/` 200, `/health` → `ok`, `/student/dashboard` 200 (SPA fallback),
  bundle contains exactly one `localhost:8000`
- rate limiter on the real DB: pacing honoured (~0.7 s gap at 60 rpm),
  `report_failure()` flipped the row to `OPEN`, and a **second limiter instance**
  immediately saw `allow_call=False` — cross-instance breaker confirmed

## Latency budget (measured 2026-10-29)

Supabase lives in **Incheon, South Korea** (AWS `ap-northeast-2`; the pooler resolves
to `aws-1-ap-northeast-2.pooler.supabase.com`). Raw TCP connect times measured with
`socket.connect` to the pooler on :5432:

| From | TCP connect / round trip |
|---|---|
| Cloud Run target region `us-central1` (measured on the `career-sync` VM) | **158–163 ms** |
| Local dev machine, Kolkata | **137–142 ms** |
| `asia-northeast3` (Seoul), same metro as the DB | ~2 ms (not yet measured, same-region) |

Consequences:

- Every DB round trip costs ~160 ms from `us-central1`. A handler that runs 7
  queries sequentially (e.g. `/api/admin/overview`) therefore spends ~1.1 s in
  pure network wait; the student dashboard (5 API calls, 1–3 queries each) is
  ~1.5–3 s on a cold cache.
- Server-side query cost is negligible: `EXPLAIN ANALYZE count(*) from users`
  is 2.4 ms on 2,014 rows, `jobs` is 2,115 rows / 2.1 MB.
- The one-off ~2.7 s on the first query after a process starts is TLS/connection
  set-up to the pooler, not query time. `init_db()` at startup warms it.

So dashboard latency is `round trips × ~160 ms`. What actually works, measured:

1. **Remove round trips, not "add concurrency".** Running independent queries on
   separate pooled sessions was measured and is *counter-productive* on this
   pooler: 2 queries in one session = 275 ms, the same 2 on separate sessions =
   553–1269 ms, 5 on separate sessions = 1255 ms vs ~690 ms serial. Every
   checkout pays connection validation (~140–190 ms), so fan-out multiplies the
   very thing it was meant to hide. `core/db_concurrency.py` was written, measured,
   and deleted.
2. **Consolidate statements.** `admin/overview`'s seven aggregates are now one
   statement of correlated sub-selects (135 ms instead of ~1,300 ms); warm
   endpoint time went 1,279 ms → 690 ms with the two row-set reads that SQLite
   compatibility keeps separate.
3. **Kill N+1s** — the single biggest win so far: `GET /api/jobs` 3.6 s → 0.7 s,
   `/api/admin/jobs` same class of bug (~20 employer round trips per page).
4. Then per-card endpoints / SSE for LLM-backed cards, and short-TTL caching for
   aggregates that tolerate staleness.

## Demo profile: SQLite instead of Postgres

The demo runs on a **single SQLite file baked into the image**, not Postgres.
Measured on the same endpoints, same code:

| Endpoint | Postgres (Supabase, ~160 ms RTT) | SQLite file |
|---|---|---|
| `GET /api/jobs` | 690–1,550 ms | **7–26 ms** |
| `GET /api/admin/overview` | 690–1,279 ms | **3 ms** warm (127 ms first call) |
| `GET /api/admin/users` | 566 ms | **6 ms** |
| `GET /api/admin/jobs` | 562 ms | **10 ms** |
| `GET /api/admin/audit-logs` | 559 ms | **5 ms** |

What that buys and costs:

- **Buys:** the whole class of network-latency problems disappears; dashboards go
  from seconds to tens of milliseconds, and the scorecard's market-demand scan
  is now a local read instead of pulling 2 MB over the wire.
- **Costs:** exactly one instance may run (`--max-instances=1`), writes are
  per-instance and vanish when the instance recycles, and there is no
  concurrency control across processes. It is a demo profile, not a data store.

How the file gets there: `backend/data/demo.db` is produced by
`backend/scripts/seed_demo_db.py`, which copies a small coherent slice
(20 users / 10 employers / 20 jobs / applicants + their credits, uploads and
parsed records) out of production with read-only SELECTs. The Dockerfile bakes
it at `/app/demo.db`; `docker-entrypoint.py` copies it to `$SQLITE_PATH`
(`/tmp/careersync.db`) on first boot because Cloud Run mounts the image
read-only.

Other deliberate simplifications in this profile:

- **Resume parsing runs inside the upload request** (`ASYNC_PARSE_ENABLED=false`).
  No `BackgroundTasks` (throttled after the response) and no Cloud Tasks (needs
  the SDK, a queue and a service account) — the request owns the CPU for its
  whole duration.
- **Runtime dependencies pruned** to what the SQLite profile actually imports:
  no `psycopg2`, `alembic`, `pgvector`, `watchdog` or `google-cloud-*` SDKs;
  `pytest`/`pytest-asyncio` moved to `requirements-dev.txt`. `psycopg2` remains
  a dev dependency because the seed script reads Postgres.
- **Backend layout flattened**: `resume_pipeline/resume_pipeline/` →
  `backend/app/`, entrypoint `app.main:app`, tests and scripts beside it.

## Deploy

See `deploy/cloudrun/README.md` and `deploy/cloudrun/deploy.sh`.

## Open gaps

- **Cold start unmeasured** until the first Cloud Run deploy (1.44 GB API image,
  ONNX model pre-baked at build).
- **Upload → parse end-to-end not yet run** — it writes an applicant and spends
  an LLM call against the shared production DB, so it waits on the owner's OK.
- Job listing was ~3.6 s from India against Supabase because the handler lazily
  loaded `job.employer` per row (~130 ms × 20 round trips). Fixed with
  `joinedload(Job.employer)`; measured 0.69–1.55 s after the change.
- Pre-existing: `job_embeddings_cache.embedding` is `json`, not `vector`, so
  `CREATE INDEX … USING ivfflat (embedding vector_cosine_ops)` fails every boot
  (warning only).
- Frontend tests are **flaky, not broken**: a first run showed 6 failures in
  `src/pages/LoginPage.test.jsx` (OAuth exchange error text), and two follow-up
  runs were fully green (29 files / 171 tests). Load-sensitive async timing in
  the existing tests; `frontend/src` is untouched except the removed `/ask` page.
