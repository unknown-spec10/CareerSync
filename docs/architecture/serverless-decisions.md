# Serverless constraints and decisions

> Why this profile is shaped the way it is, and the decisions taken where the parent
> application's design and the Cloud Run runtime disagree.
> Source of truth: `deploy/cloudrun/deploy.sh`, `backend/Dockerfile`,
> `backend/docker-entrypoint.py`, `backend/app/main.py`, `backend/app/tasks/dispatch.py`.

This codebase was cloned from the VM-based application, so it arrived carrying designs that
assume a process which lives for days and holds state in memory. It now runs on Cloud Run,
which provides the opposite: processes that appear on demand, lose their disk, and lose their
CPU the moment a response is sent. Each section below records a decision taken with that
difference in mind.

## The runtime we actually have

| Property | Value | Consequence |
|---|---|---|
| Platform | Cloud Run service `careersync-api`, `us-central1` | No host to log into, no cron, no supervisor |
| Instances | `--min-instances 0`, `--max-instances 1` | Scales to zero; **never** two instances |
| CPU / memory / concurrency | 1 vCPU, 2 GiB, concurrency 8 | Eight in-flight requests share one core |
| Processes | `uvicorn --workers 1` | One interpreter: module-level state is per-instance |
| Request cap | 900 s timeout | Long work must fit in a request or not happen |
| CPU outside a request | Throttled to ~0 (no `--no-cpu-throttling`) | Work started after the response is frozen |
| Disk | `/tmp`, per instance, discarded on recycle | Only the database replica and object storage persist |
| Startup | Entrypoint restores the replica, runs the Alembic bootstrap, then uvicorn; lifespan verifies the head | Cold start is a user-visible cost |

## The five rules that follow

1. **No work after the response.** A thread or `BackgroundTask` started inside a request is
   frozen when the response is sent. Anything that must finish has to finish before the
   response, or be driven by an explicit follow-up request.
2. **No state that must outlive the instance, except in the database or object storage.**
   In-process counters, caches and breakers reset on every cold start and are invisible to
   any other instance.
3. **One writer.** SQLite means one instance, and one instance means no horizontal scaling.
   This is a property of the demo, not a bug to be fixed by adding instances.
4. **Cold start is part of the product.** Restoring the replica, creating the schema and
   loading the embedding model all happen before the first request is served.
5. **Never block the event loop.** CPU-heavy work (parse, embeddings, streaming producers)
   goes through `asyncio.to_thread` or a worker thread, or it stalls every concurrent request.

## Decisions taken

| # | Decision | Choice | Why | Accepted consequence |
|---|---|---|---|---|
| D1 | Database | **Keep SQLite in `/tmp` with `--max-instances=1`**, replicated by Litestream | Zero-config demo; queries in microseconds instead of a 150 ms round trip; the replica survives recycles | No scale-out, no zero-downtime deploy, writes are disposable, one revision serves traffic at a time |
| D2 | Async parsing | **Delete the Cloud Tasks path** (the Cloud Tasks dispatcher and the `POST /internal/parse` route), keeping only the in-process `BackgroundTasks` dispatcher in `backend/app/tasks/dispatch.py` | The SDK is not installed, the flag was always false, and the route answered 404; enabling it needs a queue, a service account and an OIDC audience | Parsing runs inside the request; a slow parse is a long request, not a queued job |
| D3 | Post-response taxonomy expansion | **Delete the daemon thread**; expand offline with `backend/scripts/expand_unrecognized_skills.py` | Cloud Run freezes CPU once the response is sent, so the thread was routinely killed mid-call to Google Search | New skills enter the taxonomy only when someone runs the job — the parser returns them and `persist_parse_result` records them in the `unrecognized_skills_queue` table |
| D4 | Database provisioning at boot | **Delete the Supabase / `PG_HOST` / `PG_DSN` startup branches** and the Postgres-only DDL block | Nothing in this profile opens a Postgres connection at boot; the branches were dead weight executed on every cold start | Startup is `validate_env → verify_schema_at_head → admin seed → job-expiry sweep → learning-path retention → scheduled-deletion sweep → LLM-budget prune`; the entrypoint owns migrations. A Postgres target is still supported by the model layer and by the seed script, which reads the source database through `PG_*` |
| D5 | Pricing for non-existent features | **Delete** `LIVE_INTERVIEW_COST`, `MICRO_SESSION_COST`, `CODING_QUESTION_COST`, `PROJECT_IDEA_COST`, their caps and token budgets, and the v1 `INTERVIEW_CONFIG` block | A price with no endpoint is a promise the product does not keep, and it kept the credit service branching for flows that cannot be reached | `CREDIT_CONFIG` now prices only full interviews, learning paths and the recommendation refresh. The unused `credit_usage_stats` columns and `activity_type` values remain until a migration removes them; nothing increments them (the daily/weekly reset only zeroes them). **Superseded in part:** `LIVE_INTERVIEW_COST` (10, flat) returned when the live engine shipped under the `full_interview` activity; the other deleted prices stay deleted |
| D6 | HTTP rate limiting | **Keep the in-process limiter**, documented as per-instance, with the client resolved from trusted-proxy `X-Forwarded-For` | The single instance makes it correct enough for a demo; the AI limiter is the DB-backed one that matters for cost | Counters reset on cold start and would be wrong the moment a second instance exists |
| D7 | Embeddings | **Keep ONNX MiniLM in-process** | Offline, no provider key, shared by parsing and recommendations | Model load is part of cold start; a 1 vCPU instance pays it in the first request |
| D8 | Schema ownership | **Alembic baseline plus an entrypoint bootstrap**, not `create_all` at boot | A restored replica predates Alembic; `create_all` cannot alter an existing table, and the old shims ran destructive DDL on every cold start | A one-time convergence pass remains for pre-Alembic files until every known replica is stamped; startup never runs DDL |

## What "really serverless" would cost

If the demo ever needs to scale, these are the changes — in order, because each unlocks the
next:

1. **Move the database off the instance** (Cloud SQL or Supabase) → then `--max-instances`
   can rise, Litestream disappears, and the single-writer constraint goes with it.
2. **Move parsing to a queue** (Cloud Tasks plus the SDK, a queue, a service account and an
   OIDC audience, and re-adding an authenticated internal callback route) → uploads stop being
   900-second requests.
3. **Serve cold starts from a warm instance** (`--min-instances 1`) or precompute the
   embedding model into the image cache more aggressively.
4. **Make the limiter and any cache shared** (the DB-backed limiter already is; the HTTP
   throttle is not).

None of these are worth doing for a demo whose data resets on recycle. They are listed so a
future reader knows the ceiling is a choice, not an oversight.

## The rule for future work

Before adding anything, ask:

- Does it need CPU **after** the response is sent? → it cannot work here; do it inline or
  offline.
- Does it hold state that must survive a recycle? → put it in the database or object storage.
- Does it assume a **second instance** exists or is impossible? → say which, explicitly.
- Does it **block the event loop**? → move it to `asyncio.to_thread`.
- Does it lengthen **cold start**? → weigh it against `--min-instances 0`.

Where the answer is "this cannot work here", delete the code rather than leaving it
configured and disabled — that is what D2 and D4 were.

Related: [deployment.md](../operations/deployment.md) for the runtime and release procedure,
[backend.md](backend.md) for where dispatch and startup live, and
[status.md](../reference/status.md) for what is implemented today.
