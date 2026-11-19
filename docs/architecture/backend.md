# Backend

> The FastAPI package: how it is assembled, where a request lands, and the conventions a
> change has to follow.
> Source of truth: `backend/app/main.py`, `backend/app/routers/deps.py`,
> `backend/app/db/base.py`, `backend/app/config.py`.

## Responsibilities

`backend/app/` exposes one HTTP API and owns all business logic. Resumes are parsed
offline, jobs are matched and scored, interviews are generated and evaluated, and credits
gate the expensive paths. The frontend is a client of this API and holds no business rules
of its own.

## File map

| Path | Role |
|---|---|
| `backend/app/main.py` | Composition root: app, CORS, cache headers, startup/shutdown, `/health` and `/health/deep`. Registers 13 routers. |
| `backend/app/config.py` | `Settings` (pydantic-settings), DB URL building, `IS_SUPABASE`, `CREDIT_CONFIG`, `INTERVIEW_CONFIG_V2`, `AI_INPUT_CONFIG`. Every tunable lives here. |
| `backend/app/auth.py` | Password hashing, JWT creation/decoding, `get_current_user`, `require_role`, token revocation on password change. |
| `backend/app/api_deps.py` | The shared HTTP plumbing every feature imports: `get_db` and `_get_applicant` (both re-exported from `interview/common.py` for compatibility). Owning them here is what stopped `learning/` importing `interview/` internals. |
| `backend/app/schemas.py` | Shared Pydantic request/response models and `UserRole`. |
| `backend/app/routers/` | One module per domain, plus `deps.py` for shared helpers and `auth/` as a package with one router per flow. |
| `backend/app/core/` | `llm_router`, `credit_service`, `rate_limiter`, `storage`, `minilm_onnx`, `semantic_matching`, `interfaces`. |
| `backend/app/db/` | Models split by domain (`core`, `jobs`, `credits`, `interview`, `resume_models`, `rate_limit`), `base.py` for dialect differences, `helpers.py` for engine/session. |
| `backend/app/resume/` | The offline parser, `profile_view.py` (the single accessor for the parsed record), `uploads.py` (the shared parse-persistence path) and `signals.py` (shared detection constants). See [resume-pipeline.md](resume-pipeline.md). |
| `backend/app/recommendation/` | Retrieval, scorers, aggregation, reranking, and `persistence.py` (the explanation-repair and interview-score reads). See [recommendations.md](recommendations.md). |
| `backend/app/interview/` | Session lifecycle, SSE streaming, generation and evaluation. See [interview.md](interview.md). |
| `backend/app/learning/` | Learning-path orchestration and CRUD, with discovery (`discovery.py`) and prompts (`prompts.py`) split out. See [learning-paths.md](learning-paths.md). |
| `backend/app/tasks/` | `dispatch.py` schedules the parse as an in-process FastAPI `BackgroundTask`. There is no external queue. |
| `backend/app/background_tasks.py` | In-process jobs: the job-expiry sweep, plus the synchronous `expand_unrecognized_skills()` that the offline curation script calls. |
| `backend/app/admin_seed.py` | Idempotent admin bootstrap from `ADMIN_EMAIL` / `ADMIN_PASSWORD`. |
| `backend/app/email_verification.py` | Codes, SMTP delivery over STARTTLS, code TTLs. |
| `backend/app/embedding_tasks.py` | The parse-completion task (`parse_resume_task`: persist, embedding, recommendations) plus embedding/index helpers used by scripts and backfills. |
| `backend/app/utils.py` | Text sanitising and small shared helpers. |

## How a request flows

1. **Middleware.** CORS from `CORS_ORIGINS`, then a cache-header middleware that stamps
   `no-cache` on `/api/*`, `/upload*` and `/parse*` (avatar responses opt out).
2. **Router.** The path decides the module. `main.py` wires them in one block; nothing else
   in the codebase registers routes.
3. **Dependencies.** `get_db` yields a session. Auth comes from `get_current_user` (bearer)
   or `require_role("student" | "admin")`. Handlers that touch applicant data then call
   `authorize_applicant_access` — authentication alone is not authorisation.
4. **Handler.** Validate, load with `joinedload` where relations are read, delegate to the
   domain package, write once, return a Pydantic model.
5. **Failure.** Raise `HTTPException` with an explicit status: 401 auth, 403 ownership,
   402 insufficient credits, 409 state conflict, 429 throttled. Auth refusals also carry a stable
   `code` (`backend/app/routers/auth/refusals.py`) so clients branch on the token, never on the
   prose: `invalid_credentials` (401), `account_deactivated` / `email_not_verified` (403),
   `login_method_mismatch` (400), and the `oauth_*` family for the Google callback/exchange.

## Routers

Route tables are generated, not maintained by hand: see [api.md](../reference/api.md).
The mapping from module to URL prefix:

| Module | Prefix | Notes |
|---|---|---|
| `routers/auth/` | `/api/auth` | `session`, `oauth`, `password_reset`, `verification` — one router each, aggregated in `__init__.py`. |
| `routers/profile.py` | `/api/student` | Student profile, applications board, resume preview and scorecard. |
| `routers/resume.py` | `/api`, `/upload`, `/parse` | Upload and parse. Legacy `/upload` and `/parse/{applicant_id}` aliases are kept. |
| `routers/jobs.py` | `/api` | Public job listing and detail. |
| `routers/applications.py` | `/api` | Apply to a job. |
| `routers/recommendations.py` | `/api` | Cooldown, bypass spend, orchestration. |
| `routers/credits.py` | `/api/credits` | Balance, transactions, premium toggle. |
| `routers/admin.py` | `/api/admin` | Users, jobs moderation, credits, audit log, overview. |
| `routers/media.py` | `/api/media` | Avatar proxy with its own `Cache-Control`. |
| `routers/misc.py` | `/static` | Static file serving for stored assets. |
| `interview/sessions.py` | `/api/interview` | Lifecycle endpoints. |
| `interview/streaming.py` | `/api/interview` | SSE: hints, feedback, skill gaps, transcription. |
| `interview/router.py` | — | Aggregator; includes both routers above. |
| `learning/router.py` | `/api/learning-paths`, `/api/interview` | CRUD, plus the generation trigger that keeps its original interview path. |

## Startup

`startup_event` fails the boot loudly rather than serving a broken app:

1. `validate_env()` — refuses production with a short or missing `SECRET_KEY`, and requires
   the discrete `PG_*` fields only when `DB_BACKEND` is not `sqlite`.
2. `init_db()` — the schema comes from `Base.metadata.create_all`. Nothing is provisioned:
   this profile has no database server to create and no migration chain.
3. Two additive `ALTER TABLE users` statements add `login_method` and `login_subject`, because
   `create_all` never alters an existing table and demo snapshots predate the columns. Each
   statement is individually exception-tolerant.
4. `admin_seed.seed_admin_from_env()`, then the job-expiry sweep.

## Conventions

- **Relative imports** inside the package (`from ..routers.deps import get_db`).
- **Type hints** on every signature; `Optional[X]`, `List[X]`, `Dict[str, Any]`.
- **Tunables** go in `backend/app/config.py`, never inline in a handler.
- **Relations** are preloaded with `joinedload`; an N+1 in a list endpoint is a regression.
- **One write per request** where possible; credit spends are conditional updates, not
  read-modify-write.
- **New models** go in `backend/app/db/`, new shapes in `backend/app/schemas.py`.

## Contracts and invariants

| Invariant | Why it matters |
|---|---|
| `applicants.applicant_id` (`app_<uuid>`) is not `applicants.id` (integer) | Mixing them is the most common bug in this codebase. See [glossary.md](../reference/glossary.md). |
| A job is public only when `status='approved'` and `expires_at IS NULL OR expires_at > now` | Use `active_job_criteria` in `backend/app/db/helpers.py`; re-writing the predicate is how the NULL branch gets forgotten. |
| Credits: eligibility before, spend after success, refund on failure | An early spend leaks credits on a failed AI call. |
| Parsing never calls an LLM or the network | It is the one feature that must work without a provider key. |
| Admin routes require `require_role("admin")` | The demo ships an admin account; it is not a soft role. |

## Known gaps

- The HTTP rate limiter in `routers/deps.py` is an in-process `defaultdict`. Correct for the
  single-instance demo, wrong the moment a second instance exists. The AI limiter in
  `core/rate_limiter.py` is the DB-backed one.
- Startup carries additive DDL for demo snapshots. There is no migration chain, so schema
  changes mean editing `db/` and reseeding.
- `POST /api/auth/verify-email` is registered but its handler name ends in `_disabled` and it
  always answers **410**; email verification happens through `/api/auth/verify-code`. It is
  deliberate — do not "fix" it by enabling it.

## Where to change it

| Task | File |
|---|---|
| Add an endpoint | the domain module in `backend/app/routers/`, then `python scripts/docs_guard.py --write` |
| Add a setting | `backend/app/config.py` (`Settings`), document it in [configuration.md](../operations/configuration.md) |
| Add a table | `backend/app/db/`, then reseed with `backend/scripts/seed_demo_db.py` |
| Change auth behaviour | `backend/app/auth.py` for token rules, `routers/deps.py` for ownership |
| Change a shared service | `backend/app/core/` |
