# System overview

> The shape of the running system: what the pieces are, how a request moves through them,
> and which rules hold everywhere.
> Source of truth: `backend/app/main.py`, `backend/app/config.py`, `backend/app/routers/`,
> `backend/app/core/`, `docker-compose.local.yml`.

## What this repository is

A FastAPI + React career-guidance application, packaged as the **demo profile**: a
single-instance Cloud Run deployment that serves a seeded SQLite database.

The distinction matters for almost every decision below. This is *not* durable production
storage, and the hosted instance is disposable:

| Property | This repo (demo) | Production (separate repo, `D:/Projects/CareerSync`) |
|---|---|---|
| Compute | Cloud Run services `careersync-api` and `careersync-web` | GCE Spot VM |
| Database | SQLite file copied to `/tmp` at boot | Supabase PostgreSQL |
| Writes | Reset when the instance recycles | Durable |
| Backend package | `backend/app/` | its own package layout, ported by file copy, never merged |
| Release gate | `pytest` + `npm test` run by hand | its own pipeline |

The two codebases have unrelated git histories. Porting between them is a file copy, never
a merge.

## Runtime topology

```
Browser ──HTTPS──┬─▶ careersync-web  (nginx :8080)     SPA bundle, frontend/Dockerfile
                  │     serves static files only — no proxy_pass, no API proxy
                  └─▶ careersync-api  (uvicorn :8080)    JSON + SSE, cross-origin
                        CORS_ORIGINS must list the web origin; VITE_API_URL is baked in
```

The SPA calls the API directly at the absolute base URL compiled into the bundle, so the two
services are genuinely separate origins and CORS is load-bearing rather than incidental.

Two more properties drive the rest of the documentation:

- **The API must stay at one instance.** SQLite lives in `/tmp`, so a second instance would
  be a second independent database. `--max-instances=1` is a correctness constraint, not a
  cost setting.
- **Cold start restores state and migrates.** `backend/docker-entrypoint.py` restores the
  SQLite replica from Cloud Storage (or copies the baked seed), checks that the local storage
  path is writable, loads secrets, and brings the schema to the Alembic head — in that order —
  before uvicorn starts. Startup only verifies the head; it never runs DDL. The entrypoint does
  **not** probe the object store; that is `/health/deep`'s job. See
  [deployment.md](../operations/deployment.md).

## Layers

| Layer | Path | Responsibility |
|---|---|---|
| Composition root | `backend/app/main.py` | Creates the app, CORS, cache headers, startup/shutdown, health probes, registers routers. No business logic. |
| HTTP routers | `backend/app/routers/`, `backend/app/live_interview/`, `backend/app/learning/` | Parse and validate the request, enforce auth and ownership, call a service, shape the response. |
| Domain packages | `backend/app/resume/`, `recommendation/`, `live_interview/`, `learning/` | The actual behaviour: parsing, scoring, generation, evaluation. |
| Shared services | `backend/app/core/` | Cross-cutting machinery: LLM routing, credits, rate limiting, storage, embeddings. |
| Persistence | `backend/app/db/`, `backend/alembic/` | SQLAlchemy models and session; dialect differences live in `base.py`; Alembic owns schema changes. |
| Dispatch | `backend/app/tasks/` | Schedules the parse as an in-process `BackgroundTask`; the demo instead parses inline. |

`backend/app/main.py` is only a composition root on purpose: a route added there is a route
nobody finds later. Handlers belong in a router.

## Three request traces

**Upload and parse a resume** — the hot path, and the one that must never touch the network
for parsing:

1. `POST /api/upload/resume` (`backend/app/routers/resume.py`) validates auth and file type
   and size, stores the file through `core/storage.py`, and creates the `applicants` and
   `uploads` rows.
2. It calls `tasks/dispatch.py` only when `ASYNC_PARSE_ENABLED` is true, and that dispatch
   is an in-process `BackgroundTask` — there is no external queue. The Cloud Run demo sets
   `ASYNC_PARSE_ENABLED=false`, so nothing is dispatched and the SPA calls
   `POST /parse/{applicant_id}` itself.
3. `resume/parse_service.py` runs `ingest → preprocess_ocr → segmenter → extractors →
   rule_parser`, offline, and returns a normalised dict. Persistence belongs to the caller:
   `embedding_tasks.parse_resume_task()` in the background path, `routers/resume.py` in the
   synchronous one. The row lands in `llm_parsed_records`.
4. The client polls the applicant record; `GET /api/student/resume/scorecard` reports the
   ATS view of the result.

**Get job recommendations**:

1. `POST /api/applicant/{applicant_id}/generate-recommendations`
   (`backend/app/routers/recommendations.py`) authorises the owner, checks the 24-hour cooldown
   (`max(computed_at)`; only full `jobs` runs write it), and charges the optional bypass.
2. `recommendation/service.py` runs retrieval (TF-IDF over active jobs) → ranking (scorers plus
   aggregator) → reranking (diversity, gap blend, explanations) on a worker session. Only the
   `jobs` purpose persists to `job_recommendations`.
3. `GET /api/recommendations/{applicant_id}` authorises the caller and returns the stored rows; a
   cooldown hit returns the existing set with the bypass price rather than recomputing.

**Run one interview turn**:

1. `POST /api/live-interview/sessions` (`backend/app/live_interview/sessions.py`) creates the
   session and then charges the flat live cost (10 credits). Reuse of an existing
   CREATED/ACTIVE session never charges twice. Starting is the only interview action that costs credits.
2. Turns carry no ledger touch: `POST /api/live-interview/{id}/turn` streams the deterministic
   machine's directive through `core/llm_router.py` (paced by
   `backend/app/live_interview/limiter.py`); `POST /{id}/copilot` answers coach-mode questions.
3. Debrief grading (`backend/app/live_interview/debrief.py`) runs inline inside
   `GET /api/live-interview/{id}/debrief`, never in a task that outlives the response. If the
   provider fails, the debrief stays retryable (`ERROR` with an attempt budget) and
   `overall_score` remains null — never a fabricated score.
4. Interviewer and copilot streams are named-event SSE from
   `backend/app/live_interview/turns.py`, with sentence frames for TTS.

## Cross-cutting rules

These apply everywhere; violating one is a bug even if the feature works.

| Concern | Implemented in | Rule |
|---|---|---|
| Authentication | `backend/app/auth.py` | JWT bearer, revoked after a password change or reset via the `iat` claim. |
| Authorisation | `backend/app/routers/deps.py` (`authorize_applicant_access`) | Every applicant-scoped endpoint checks ownership; a student only ever sees their own data. |
| Credits | `backend/app/core/credit_service.py` | `check_eligibility()` before the work, then `charge_for_success()` (persist first) or `charge_for_attempt()` (charge first, refund on failure); never call `spend_credits()` directly. |
| AI calls | `backend/app/core/llm_router.py` | One provider per call, exactly one attempt, raises on failure; callers own their fallback. Paced by `core/rate_limiter.py`. |
| Rate limiting | `backend/app/routers/deps.py`, `backend/app/core/rate_limiter.py` | Two different limits: an in-process HTTP throttle (single instance only) and a DB-backed AI pacer plus circuit breaker shared across instances. |
| File storage | `backend/app/core/storage.py` | `STORAGE_BACKEND` selects local disk or Cloud Storage behind one interface. |
| Embeddings | `backend/app/core/minilm_onnx.py` | Offline ONNX MiniLM is the only encoder; no embedding API keys, no network. |
| Caching | `backend/app/main.py` | `no-cache` on API paths so a recycles-behind-CDN demo never serves a stale applicant; `/api/media/` sets its own. |

## Deliberately absent

Stated here once so no future document implies otherwise:

- **No automated CD.** GitHub Actions (`.github/workflows/ci.yml`) runs the pytest, lint,
  Vitest, and build gates in [testing.md](../operations/testing.md) on PRs and pushes to
  `master`, while Cloud Run deployment (`deploy/cloudrun/deploy.sh`) is run manually by a person.
- **No Postgres in this profile** — and no vector column. Embeddings are stored as JSON.
  Schema changes are versioned with Alembic (SQLite batch mode); the demo file is seeded through
  the same migration chain by `backend/scripts/seed_demo_db.py`.
- **No RAG layer**, no employer portal, no mentor network, and no WebSocket transport (the
  live interview streams over SSE instead).
  The admin surface is real but narrow: three pages (`/admin/dashboard`, `/admin/users`,
  `/admin/jobs`) over the `/api/admin/*` routes. Per-feature truth is in
  [status.md](../reference/status.md).

## Next

- Package-by-package map: [backend.md](backend.md)
- Tables and identifiers: [data-model.md](data-model.md)
- Frontend: [frontend.md](frontend.md)
