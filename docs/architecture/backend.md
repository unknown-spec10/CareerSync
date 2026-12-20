# Backend

> Scope: the FastAPI package — how it is assembled, where a request lands, and the
> conventions a change has to follow.
> Source of truth: `backend/app/main.py`, `backend/app/api_deps.py`,
> `backend/app/routers/deps.py`, `backend/app/db/base.py`, `backend/app/config.py`.

## Responsibilities

`backend/app/` exposes one HTTP API and owns every persisted rule. Resumes are parsed
offline, jobs are matched and scored, interviews are generated and evaluated, and credits
gate the expensive paths. The frontend reads this API; it derives presentation state (the
trash countdown, the six-card journey cap) but writes nothing that outlives the page.

## File map

| Path | Role |
|---|---|
| `backend/app/main.py` | Composition root: app, CORS, cache headers, `lifespan` startup, 13 routers, and the health surface (`/`, `/health`, `/health/deep`, plus the `/api/*` aliases). |
| `backend/app/config.py` | `Settings` (pydantic-settings, env-read), DB URL building, `IS_SUPABASE`, `CREDIT_CONFIG`, `INTERVIEW_CONFIG_V2`, `AI_INPUT_CONFIG`. Env-facing knobs live here; behaviour constants (scoring, acceptance bars, retrieval bounds) live beside their readers — see [configuration.md](../operations/configuration.md). |
| `backend/app/auth.py` | Password hashing, JWT creation/decoding, `get_current_user`, `require_role`, token revocation on password change. |
| `backend/app/api_deps.py` | The only `get_db` (session factory) and `_get_applicant`. Both feature packages import these from here; session ownership helpers live with their feature (`live_interview/common.py::get_owned_live_session`, used by `learning/router.py`). |
| `backend/app/schemas.py` | Shared Pydantic request/response models and `UserRole`. |
| `backend/app/routers/` | One module per domain, plus `deps.py` for shared helpers and `auth/` as a package with one router per flow. `deps.py` owns `validate_env` (including the Cloud Run storage/async guards), `_client_ip` (trusted-proxy X-Forwarded-For parsing), `rate_limit` (IP for unauthenticated routes, user id for authenticated ones), `resolve_applicant`, `authorize_applicant_access` and the `security_attempts` code lockout (5 failures / 900 s). |
| `backend/app/core/` | Cross-cutting services: `llm_router` (provider routing), `llm_budget` (durable daily call ceiling), `logging_config` (JSON logs + request/user context), `credit_service` (the two charge helpers — see the credits invariant), `rate_limiter` (DB-backed AI limiter), `storage`, `minilm_onnx` / `semantic_matching` (offline MiniLM embeddings and cached free-form text embedding), `time.py` (`utcnow`, the single time source), `interfaces`. |
| `backend/app/db/` | Models split by domain (`core`, `jobs`, `credits`, `interview`, `resume_models`, `rate_limit`), `base.py` for dialect selection, `helpers.py` for engine/session/pragmas and schema verification, `schema_version.py` for the expected head, `alembic_bootstrap.py` for the one-time legacy convergence, and `active_job_criteria`. A new model must be imported in `db/__init__.py` and captured in an Alembic revision. |
| `backend/app/resume/` | The offline parser, `profile_view.py` (the single accessor for the parsed record), `uploads.py` (the shared parse-persistence path) and `signals.py` (shared detection constants). See [resume-pipeline.md](resume-pipeline.md). |
| `backend/app/recommendation/` | Retrieval, scorers, aggregation, reranking, and `persistence.py` (the cross-domain interview-score read). See [recommendations.md](recommendations.md). |
| `backend/app/live_interview/` | Live interview engine: deterministic machine, Notepad state, turn/copilot SSE, poll-driven debrief. See [interview.md](interview.md). |
| `backend/app/learning/` | Learning-path orchestration and CRUD, with discovery (`discovery.py`) and prompts (`prompts.py`) split out. See [learning-paths.md](learning-paths.md). |
| `backend/app/tasks/` | `dispatch.py` queues the parse as an in-process FastAPI `BackgroundTask`, **only when `ASYNC_PARSE_ENABLED` is true**. The demo sets it false and parses inside the request ([serverless-decisions.md](serverless-decisions.md)). There is no external queue. |
| `backend/app/background_tasks.py` | Startup sweeps: the job-expiry sweep, the learning-path legacy-bookkeeping normaliser and 30-day purge, plus the synchronous `expand_unrecognized_skills()` that the offline curation script calls. |
| `backend/app/admin_seed.py` | Idempotent admin bootstrap from `ADMIN_EMAIL` / `ADMIN_PASSWORD`. |
| `backend/app/email_verification.py` | Verification/reset/primary-email-change codes, email-change security notices and account-deletion cancellation links, SMTP delivery over STARTTLS, code TTLs; logs never include email addresses or codes. |
| `backend/app/account_lifecycle.py` | Shared account deletion, 7-day grace scheduling/cancellation/purge, bounded ZIP export (including live-interview Notepad/whiteboard state), and storage cleanup. |
| `backend/app/services/` | Cross-router domain services, currently `job_alerts.py` (shared job-filter clauses plus synchronous post-approval saved-search alert dispatch). |
| `backend/app/embedding_tasks.py` | The parse-completion task (`parse_resume_task`: persist, embedding, recommendations) plus embedding/index helpers used by scripts and backfills. |
| `backend/app/utils.py` | Text sanitising and small shared helpers. |

## How a request flows

1. **Middleware.** Registration order is CORS from `CORS_ORIGINS`, then the cache-header
   layer; Starlette adds the newest outermost, so the cache header executes **first** on the
   request path. It stamps `no-cache` on `/api/*`, `/upload*` and `/parse/` (avatar responses
   opt out; `/static/` is not stamped).
2. **Router.** The path decides the module. `main.py` is the only place routers attach to the
   app; `routers/auth/`, `live_interview/router.py` and `learning/router.py`
   aggregate their own before being included.
3. **Dependencies.** `get_db` yields a session. Auth comes from `get_current_user` (bearer) or
   `require_role("student" | "admin")`. Handlers that touch applicant data then call
   `authorize_applicant_access` — admin reaches any applicant, a student only their own row, an
   employer only applicants who applied to one of their jobs (while `employer_scoped=True`).
   Authentication alone is not authorisation.
4. **Handler.** Validate, load with `joinedload` where relations are read, delegate to the
   domain package, write once, return the declared response model (a few handlers return a
   plain dict).
5. **Failure.** Raise `HTTPException` with an explicit status: 401 auth, 402 insufficient
   credits, 403 ownership, 409 state conflict, 429 throttled. Two exceptions are real: the
   recommendation cooldown answers 400, and `oauth_account_unavailable` is 401 while the rest
   of the `oauth_*` family is 400. Auth refusals also carry a stable `code`
   (`backend/app/routers/auth/refusals.py`) so clients branch on the token, never on the
   prose. `/api/auth/verify-email` is registered but always answers 410; verification happens
   through `/api/auth/verify-code` — that is deliberate, do not enable it.

## Routers

Route tables are generated, not maintained by hand: see [api.md](../reference/api.md).
`main.py` attaches 13 routers; the table has 14 rows because `routers/auth/` is one package of
five routers (`session`, `oauth`, `password_reset`, `verification`, `email_change`) and
`live_interview/router.py` is an aggregator with no prefix of its own. Health and
static routes are registered on `app` directly rather than in a router: `/`, `/health`,
`/health/deep`, `/api/health`, `/api/health/deep` and `/static`.

| Module | Prefix | Notes |
|---|---|---|
| `routers/auth/` | `/api/auth` | `session` (including account export and scheduled deletion/cancellation), `oauth`, `password_reset`, `verification`, `email_change` - one router each, aggregated in `__init__.py`. |
| `routers/profile.py` | `/api/student` | Student profile, applications board (internal + external create/edit/delete tracking), resume preview/download, resume generation and scorecard. |
| `routers/resume.py` | `/api`, `/upload`, `/parse` | Upload/parse, ATS PDF generation and LinkedIn PDF import. Legacy `/upload` and `/parse/{applicant_id}` aliases are kept. |
| `routers/jobs.py` | `/api` | Public job listing/detail, saved searches, in-app job alert notifications. |
| `routers/applications.py` | `/api` | Apply to a job, create external tracked applications, and generate inline AI cover-letter drafts (`POST /api/student/cover-letter/generate`, 2 credits, idempotent replay). |
| `routers/recommendations.py` | `/api` | Cooldown, bypass spend, orchestration. |
| `routers/credits.py` | `/api/credits` | Balance, transactions, premium toggle. |
| `routers/admin.py` | `/api/admin` | Users (including scheduled-deletion purge), jobs moderation (synchronous alert dispatch), credits, audit log, config, overview. |
| `routers/media.py` | `/api/media` | Avatar proxy with its own `Cache-Control`. |
| `routers/misc.py` | `/static` | Static file serving for stored assets. |
| `live_interview/sessions.py` | `/api/live-interview` | Lifecycle endpoints (problems, create/start, events, execute, poll-driven debrief). |
| `live_interview/turns.py` | `/api/live-interview/{session_id}` | SSE: interviewer turn and copilot. |
| `live_interview/transcribe.py` | `/api/interview` | Groq STT fallback (`POST /transcribe`, legacy path kept at cutover). |
| `live_interview/router.py` | - | Aggregator; includes the routers above plus the legacy `/api/interview/ai-guru` alias. |
| `learning/router.py` | `/api/learning-paths`, `/api/interview` | CRUD, plus the generation trigger that keeps its original interview path. |

## Startup

Boot has two halves. The container entrypoint (`docker-entrypoint.py`) restores the SQLite
replica, prepares storage, loads secrets, and runs `app.db.alembic_bootstrap` before uvicorn;
the FastAPI `lifespan` (`main.py`) then verifies the schema and seeds/sweeps. The application
never runs DDL.

1. `validate_env()` (`routers/deps.py`) — refuses production with a short or missing
   `SECRET_KEY`, a wildcard `CORS_ORIGINS`, local storage on Cloud Run, or async parse on Cloud
   Run. It requires the discrete `PG_*` fields only when `DB_BACKEND` is not `sqlite`.
2. `alembic_bootstrap.bootstrap()` — a blank database runs `upgrade head`; an already-stamped
   database is upgraded from its revision; a pre-Alembic baked/replicated file is converged
   once, stamped at `0001`, and upgraded through the later revisions. A partial or foreign
   database is refused. `ensure_schema_shims()` survives only as that one-time convergence
   pass; it is not called from the lifespan.
3. `verify_schema_at_head()` (`db/helpers.py`) — reads `alembic_version` and compares it with
   `SCHEMA_HEAD`. It raises, so the revision never becomes ready, when the entrypoint was
   skipped or the migration failed. `CI_SKIP_DB_VALIDATION` bypasses only the test stub.
4. `admin_seed.seed_admin_from_env()`, then the job-expiry sweep, the learning-path
   normaliser/purge, and the LLM-budget prune. These are best-effort: a failure logs a warning.
   Seeding is a no-op unless `ADMIN_EMAIL` and `ADMIN_PASSWORD` are set.

## Conventions

`AGENTS.md` is the working agreement; this list is the package-specific shape of it.

- **Relative imports** inside the package (`from ..api_deps import get_db`).
- **Type hints** on every signature; `Optional[X]`, `List[X]`, `Dict[str, Any]`.
- **Tunables**: env-facing knobs are `Settings` fields in `backend/app/config.py` (documented
  in [configuration.md](../operations/configuration.md)); behaviour constants stay beside
  their readers — scoring in `recommendation/aggregator.py` and `reranking.py`, acceptance
  bars in `resume/rule_parser.py`, retrieval bounds in `recommendation/retrieval.py`.
- **Transactions**: services `flush()`, the route owns the commit. Compose a credit spend with
  the writes around it through `commit_credits()`, and never commit mid-handler before work
  that can fail.
- **Relations** are preloaded with `joinedload`; an N+1 in a list endpoint is a regression.
- **One write per request** where possible; credit spends are conditional updates, not
  read-modify-write.
- **New models** go in `backend/app/db/` and must be imported in `db/__init__.py`, or
  `create_all` never creates them; new shapes go in `backend/app/schemas.py`.

## Configuration

Two tiers, and they are not interchangeable:

- **Environment-facing** — `Settings` fields in `backend/app/config.py`. A misspelled variable
  is silently ignored (`extra="ignore"`), and the shell overrides `.env` (`override=False`;
  `.env` only fills keys the shell has not set).
- **Behaviour** — module constants beside the code that reads them: scoring weights in
  `recommendation/aggregator.py` and `reranking.py`, acceptance bars in
  `resume/rule_parser.py`, retrieval bounds in `recommendation/retrieval.py`.

`CREDIT_CONFIG`, `INTERVIEW_CONFIG_V2` and `AI_INPUT_CONFIG` are code blocks in `config.py`,
not `Settings` fields — no environment variable changes them. The full setting list lives in
[configuration.md](../operations/configuration.md).

## Contracts and invariants

`AGENTS.md` lists the eight non-negotiables; the two that decide where work may be put are
repeated here because this page is the composition root's contract.

| Invariant | Why it matters |
|---|---|
| `applicants.applicant_id` is `"app_" + uuid4().hex` — 32 hex characters, no dashes — and is not `applicants.id` (integer) | An integer in a string slot resolves to a different applicant or raises a foreign-key error; a dashed UUID is 36 characters and is rejected. `GET /api/applicant/{applicant_id}` and the recommendations endpoint resolve either form through `resolve_applicant()`. See [glossary.md](../reference/glossary.md). |
| A job is public only when `status='approved'` and `expires_at IS NULL OR expires_at > now` | Use `active_job_criteria` in `backend/app/db/helpers.py`; a hand-written predicate has to repeat the `expires_at IS NULL` branch. |
| Credits: check eligibility, then either `charge_for_success()` (work persisted first) or `charge_for_attempt()` (charge first, refund on exception) | The two helpers exist because "never deliver unpaid work" and "never charge for failed work" pull in opposite orders. Calling `spend_credits()` directly is how an early spend leaks credits, and a failing refund is logged and the charge stands. |
| Parsing never calls an LLM or the network | It is the one feature that must work without a provider key. Nothing enforces this today, so it stays a review rule. |
| Admin routes require `require_role("admin")` | All 18 admin routes gate on it. The account exists only when `ADMIN_EMAIL` and `ADMIN_PASSWORD` seed it. |
| One instance only | SQLite lives in `/tmp` and `--max-instances=1` is a correctness constraint: the HTTP limiter, the LLM daily counter and the TF-IDF corpus are per-process, so a second instance is wrong rather than slow. |
| Nothing runs after the response | Cloud Run throttles CPU once the response is sent. Work happens inside the request or in an offline script: the demo parses inline, and live-interview debrief grading runs inline inside the `GET /api/live-interview/{id}/debrief` poll that drives it. |

## Known gaps

- The HTTP rate limiter in `routers/deps.py` is an in-process `defaultdict`. Correct for the
  single-instance demo, wrong the moment a second instance exists. The AI limiter in
  `core/rate_limiter.py` is the DB-backed one.
- Schema changes mean editing `db/` **and** adding an Alembic revision; the entrypoint applies
  it and startup verifies the head. `ensure_schema_shims()` remains only for the one-time
  pre-Alembic convergence and can be deleted once every known replica carries
  `alembic_version`; see [data-model.md](data-model.md).

## Where to change it

| Task | File |
|---|---|
| Add an endpoint | the domain module in `backend/app/routers/`; a new module also needs an import and an `include_router` call in `main.py` |
| Add a setting | `backend/app/config.py` (`Settings`), documented in [configuration.md](../operations/configuration.md) and `.env.example` |
| Add a table | a module in `backend/app/db/`, imported and added to `__all__` in `db/__init__.py`, plus an Alembic revision; then reseed with `backend/scripts/seed_demo_db.py` |
| Add a column or index to an existing table | the model in `backend/app/db/` plus an Alembic revision (SQLite batch mode); do not add a startup shim |
| Change auth behaviour | `backend/app/auth.py` for token rules, `backend/app/routers/deps.py` for ownership |
| Change credits | `backend/app/core/credit_service.py`; see the credits invariant |
| Change a shared service | `backend/app/core/` |

### Verify

- Endpoint or route change: `python scripts/docs_guard.py --write` **then**
  `pytest tests/test_docs.py -q` — the guard regenerates [api.md](../reference/api.md), and the
  test proves it matches.
- Backend change: `$env:CI_SKIP_DB_VALIDATION="true"`, `$env:SECRET_KEY="<32+ chars>"`, then
  `pytest tests/ -q --ignore=tests/test_api.py`.
- Schema change: reseed, boot once so the shims run, then exercise the affected suite.
- Suite list and what each file protects: [testing.md](../operations/testing.md).

See also [overview.md](overview.md) for the whole system and
[serverless-decisions.md](serverless-decisions.md) for the runtime rules this page relies on.
