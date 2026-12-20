# Data model

> Scope: the 37 SQLAlchemy tables, how they are grouped and linked, the identifier and visibility rules that actually bite, and how the demo SQLite store differs from the Postgres profile. Source of truth: `backend/app/db/core.py`, `backend/app/db/jobs.py`, `backend/app/db/external.py`, `backend/app/db/resume_models.py`, `backend/app/db/live_interview.py`, `backend/app/db/helpers.py`, `backend/alembic/`, `backend/app/config.py`.

## Responsibilities

- Define every table once, in domain modules that share one `Base` (`backend/app/db/base.py`), so no table is declared twice.
- Build the engine and session factory from settings, for either a single SQLite file or a Postgres DSN.
- Define the schema through the models plus Alembic revisions; the container entrypoint migrates, and startup only verifies the stamped head.
- Expose one helper for "publicly visible job" filters so listings and recommendations cannot drift apart.

## File map

| Path | Role |
|---|---|
| `backend/app/db/base.py` | `Base`, `_vector_column()` (pgvector `Vector` or `JSON`), `LOCAL_EMBEDDING_DIM = 384` |
| `backend/app/db/core.py` | `User`, `Applicant`, `Upload`, `Employer`, `AuditLog`, `SecurityAttempt`, `SystemConfiguration` |
| `backend/app/db/jobs.py` | `Job`, `JobMetadata`, `JobRecommendation`, `JobApplication`, `JobEmbedding`, `JobEmbeddingsCache`, `UserFeedback`, `HumanReview`, `SavedSearch`, `JobAlertNotification` |
| `backend/app/db/external.py` | `TrackedCompany`, `ExternalJobSource` (1:1 ATS extension for canonical `jobs` rows) |
| `backend/app/db/resume_models.py` | `LLMParsedRecord`, `ApplicantEmbedding`, `CanonicalSkill` |
| `backend/app/db/interview.py` | Retired written-flow sessions/questions/answers (kept, no new rows), and `LearningPath` |
| `backend/app/db/live_interview.py` | `LiveProblem`, `LiveSession`, `LiveTurn`, `LiveSessionEvent`, `LiveDebrief` (plain `String` status, callable `default=dict` JSON — see [interview.md](interview.md)) |
| `backend/app/db/credits.py` | `CreditAccount`, `CreditTransaction`, `CreditUsageStats` |
| `backend/app/db/rate_limit.py` | `RateLimitState` (shared AI limiter / circuit-breaker state) and `LlmCallBudget` (durable daily LLM-call counter) |
| `backend/app/db/helpers.py` | `engine`, `SessionLocal`, `init_db()`, `active_job_criteria()` |
| `backend/app/db/__init__.py` | Re-exports every model and helper; import from the package, never from submodules |
| `backend/app/config.py` | DSN construction (`DB_BACKEND`, `SQLITE_PATH`, `PG_*`, `DATABASE_URL`) |
| `backend/scripts/seed_demo_db.py` | Rebuilds `backend/data/demo.db` from a parent-first slice of Postgres |
| `backend/docker-entrypoint.py` | Copies the baked SQLite file to a writable `/tmp` path at container start |

## How it works

1. **Vector type selection** — `backend/app/db/base.py` reads the raw `DB_BACKEND` environment variable at import time. With `DB_BACKEND=sqlite` it refuses pgvector and returns `mapped_column(JSON)` from `_vector_column()`; otherwise it tries `pgvector.sqlalchemy.Vector` and falls back to `JSON` with a warning if the binding is missing. Embeddings are 384-dimensional (`LOCAL_EMBEDDING_DIM`, the local ONNX MiniLM model).
2. **DSN construction** — after `Settings()` loads, `backend/app/config.py` normalizes `DATABASE_URL` onto `PG_DSN`, rewrites `postgres://` and `postgresql://` to `postgresql+psycopg2://`, and detects `IS_SUPABASE` from the host. Then `DB_BACKEND=sqlite` replaces the DSN with `sqlite:///{SQLITE_PATH}`; the Postgres branch requires `PG_DSN` or `PG_HOST` + `PG_USER` + `PG_DB` and raises at import otherwise.
3. **Engine** — `backend/app/db/helpers.py` creates the engine once. The SQLite branch adds `check_same_thread=False`, a 10 + 20 connection pool with a 5 s checkout timeout (sized for Starlette's 40-thread sync-handler pool so a burst fails fast instead of freezing the event loop), and an event listener that sets `PRAGMA journal_mode=WAL`, `synchronous=NORMAL`, `foreign_keys=ON` — without the last one, `ondelete='CASCADE'` would be inert — plus `busy_timeout=10000` and `temp_store=MEMORY`. `wal_autocheckpoint=0` is set only when `LITESTREAM_REPLICA_URL` is configured: Litestream owns checkpointing, but without a replicator the WAL would grow unbounded. The Postgres branch sets `pool_size`/`max_overflow`/`pool_timeout`/`pool_recycle` from settings and `pool_pre_ping=True`.
4. **Schema** — Alembic owns it. `backend/alembic/versions/0001_initial_schema.py` is the baseline snapshot; `0002` adds the credit idempotency column/index, `0003` the unrecognized-skills queue, `0004` the durable LLM-call budget, `0005` the learning-path `generation_source`, `0006` the five live-interview tables, `0007` live role/mode columns, `0008` learning-path title/progress, `0009` the declined status, `0010` live-session pause fields, `0011` the multi-resume library columns/index, `0012` external-application tracking columns and the partial unique application index, `0013` saved searches/job alerts, `0014` account-deletion grace columns, and `0015` pending primary-email-change columns (`pending_email`, `pending_email_token`, `pending_email_created_at`) plus `ix_users_pending_email` and unique `ix_users_pending_email_token`, and `0016` learning-path schedule columns (`target_completion_date` date, `weekly_study_hours` integer, `preferred_study_days` JSON list), `0017` the external ATS tables (`tracked_companies`, `external_job_sources`), canonical job source fields (`source_type`, `experience_tier`), and account-scoped application columns (`user_id`, `clicked_at`, `notes`, nullable `applicant_id`, partial unique `(user_id, job_id)`), `0018` saved-search `experience_tiers` (JSON) and `company_id` (`employers.id`, `ON DELETE SET NULL`, indexed), and `0019` `applicants.job_preferences` (nullable JSON). `backend/alembic/env.py` reads the same `settings.PG_DSN` the app uses and enables `render_as_batch=True` for SQLite. The container entrypoint runs `app.db.alembic_bootstrap`: a blank file upgrades, a stamped file upgrades from its revision, and a pre-Alembic baked/replicated file is converged once, stamped at `0001`, then upgraded. `main.lifespan` only calls `verify_schema_at_head()`; `ensure_schema_shims()` survives as the one-time legacy convergence and is not called on every boot.
5. **Demo seed** — `backend/scripts/seed_demo_db.py` reads Postgres through `PG_*`, brings the SQLite target to the Alembic head, and copies parent-first so the slice stays referentially coherent: `users` → `applicants` → `employers` → `canonical_skills` → `jobs` → `job_metadata` → `credit_accounts` → `credit_transactions` → `uploads` → `llm_parsed_records` → `job_applications` → `job_recommendations` → `interview_sessions` → `interview_questions` → `interview_answers` → `audit_logs` → `system_configurations` (17 tables, `SEED_ROWS` per table, default 20). Embedding tables are skipped because they would need pgvector on both sides. The live-interview problem bank is code-sourced rather than copied, so the seeder finishes by calling `seed_live_problems()` (`backend/scripts/seed_demo_db.py`) to upsert `live_problems` from `backend/app/live_interview/problems.py`. Finally `normalize_demo_data()` forces every job to `status='approved'` with a future `expires_at` and staggered `created_at`, otherwise every copied job would already be expired and the listing empty.
6. **Container start** — `backend/docker-entrypoint.py` copies `/app/demo.db` (read-only in the image) to `SQLITE_PATH` (`/tmp/careersync.db`), then runs the Alembic bootstrap before uvicorn, so writes land on the instance's ephemeral disk against the current schema.
7. **Request time** — `routers/deps.get_db()` yields a `SessionLocal()`; background workers open their own session and close it in `finally`. Every model is reachable from the `backend/app/db/__init__.py` re-exports.

## Configuration

| Setting | Default | Effect |
|---|---|---|
| `DB_BACKEND` | `postgres` | `sqlite` swaps the DSN for one file and forces JSON embeddings |
| `SQLITE_PATH` | `/app/data/careersync.db` | File the SQLite engine opens (demo image uses `/tmp/careersync.db`) |
| `PG_DSN` / `DATABASE_URL` | `None` | Explicit DSN; `DATABASE_URL` is normalized onto `PG_DSN` |
| `PG_HOST` / `PG_PORT` / `PG_USER` / `PG_PASSWORD` / `PG_DB` | `None` | Discrete fields used when no DSN is set; missing host/user/db raises at import |
| `PG_POOL_SIZE` / `PG_MAX_OVERFLOW` / `PG_POOL_TIMEOUT` / `PG_POOL_RECYCLE` | `3` / `4` / `10` / `300` | Postgres pool only |
| `CI_SKIP_DB_VALIDATION` | unset | Builds a shared in-memory SQLite engine instead of requiring a DSN — test harness only |

## Contracts & invariants

**The 37 tables, by domain.** Accounts (6): `users`, `applicants`, `employers`, `audit_logs`, `security_attempts`, `system_configurations`. Resume/parsing (4): `uploads`, `llm_parsed_records`, `canonical_skills`, `unrecognized_skills_queue`. Jobs (10): `jobs`, `job_metadata`, `job_recommendations`, `job_applications`, `user_feedback`, `human_reviews`, `saved_searches`, `job_alert_notifications`, `tracked_companies`, `external_job_sources`. Credits (3): `credit_accounts`, `credit_transactions`, `credit_usage_stats`. Interview, retired written flow (3): `interview_sessions`, `interview_questions`, `interview_answers`. Live interview (5): `live_problems`, `live_sessions`, `live_turns`, `live_session_events`, `live_debriefs`. Learning (1): `learning_paths`. Embeddings (3): `applicant_embeddings`, `job_embeddings`, `job_embeddings_cache`. Rate limiting / budgets (2): `rate_limit_state`, `llm_call_budget`.

| Table | Key columns and foreign keys |
|---|---|
| `users` | int PK; `email` unique; `role` enum `student/employer/admin`; `login_method`, `login_subject`; verification and reset token columns; pending primary email change (`pending_email`, unique indexed `pending_email_token`, `pending_email_created_at`) so the old address stays active until verification; `password_changed_at` invalidates older JWTs; `deletion_requested_at`, indexed `deletion_scheduled_for`, and `deletion_cancel_token_hash` drive the 7-day deletion grace period |
| `applicants` | int PK; `user_id` -> `users.id` (nullable, CASCADE); `applicant_id` string unique; location fields; `preferred_locations` JSON; `job_preferences` nullable JSON (structured preferences; legacy `preferred_locations` remains the fallback) |
| `employers` | int PK; `user_id` → `users.id` (SET NULL); company fields |
| `audit_logs` | int PK; `user_id` → `users.id` (SET NULL); `action`; `target_type`/`target_id`; `details` JSON; `created_at` index |
| `system_configurations` | int PK; `key` unique; `value` JSON; `description`; `category`; `updated_by`/`updated_at`; `idx_category_key` |
| `uploads` | int PK; `applicant_id` → `applicants.id` (CASCADE); `file_hash`; unique `(applicant_id, file_hash)` through the `uq_uploads_applicant_file_hash` index; `file_type` enum `resume/marksheet/other` |
| `llm_parsed_records` | `applicant_id` is both PK and FK → `applicants.id`; `normalized`, `raw_llm_output`, `per_section_confidence`, `llm_provenance` JSON; `parse_status` |
| `canonical_skills` | int PK; `name` unique; `aliases` JSON; 768-dim `embedding` |
| `unrecognized_skills_queue` | `skill_normalized` (PK, the normalized skill); `raw_example`; `seen_count`; `first_seen_at` / `last_seen_at` |
| `jobs` | int PK; `employer_id` → `employers.id` (CASCADE); `status` enum; `source_type` (`internal`/`external`) and `experience_tier`; `expires_at` nullable; `reviewed_by` → `users.id` |
| `job_metadata` | PK and FK = `job_id` → `jobs.id` |
| `tracked_companies` | int PK; unique `(ats_type, board_token)`; `employer_id` unique FK (one system `Employer` per company, `user_id=NULL`); sync health columns |
| `external_job_sources` | `job_id` PK/FK → `jobs.id` (CASCADE); unique `(ats_type, board_token, external_job_id)`; `apply_url`, `locations`, `is_india_eligible`, `experience_tier`, `first_seen_at`, `last_seen_at`, `content_hash`, `is_active` |
| `job_recommendations` | int PK; `applicant_id` and `job_id` FKs; `score`, `score_breakdown`, `engine_version`, `is_fallback` |
| `job_applications` | int PK; nullable `applicant_id` and `user_id` FKs; nullable `job_id` FK (SET NULL); `upload_id` FK (SET NULL); manual-external fields `external_title`/`external_company`/`external_url`/`salary_range`/`interview_date`/`student_notes`; account-scoped `clicked_at`/`notes`; partial unique `uq_applicant_job_application` on `(applicant_id, job_id) WHERE job_id IS NOT NULL` plus partial unique `uq_job_applications_user_job` on `(user_id, job_id) WHERE user_id IS NOT NULL`; `status` enum includes `saved`/`in_progress`; bookmarks are excluded from submitted-application counts |
| `user_feedback` | int PK; both FKs; `action_type` (click/apply/dismiss/save) |
| `human_reviews` | int PK; `applicant_id` FK; `reviewer_id` → `users.id` (SET NULL) |
| `saved_searches` | int PK; `user_id` -> `users.id` (CASCADE); name + `q`/`location`/`work_type`/`experience_tiers` (JSON)/`company_id` (FK `employers.id`, SET NULL, indexed)/`sort` filters; `alerts_enabled`; `(alerts_enabled, user_id)` index |
| `job_alert_notifications` | int PK; `user_id` and `job_id` FKs (CASCADE); `saved_search_id` FK (SET NULL); title/body; `is_read`/`read_at`; unique `(user_id, job_id)` and an unread/created index |
| `credit_accounts` | int PK; `applicant_id` unique FK; balances and refill window |
| `credit_transactions` | int PK; `account_id` FK; `transaction_type` and `activity_type` enums (including `cover_letter_generation`); `balance_after`; partial-unique `idempotency_key` per account; `transaction_metadata` JSON (preserved through settle/release and used to replay a stored cover-letter draft); the `(account_id, created_at)` index serves the history page's filter and order — the three-column `idx_account_type_date` cannot order by `created_at` alone |
| `credit_usage_stats` | int PK; `account_id` unique FK; daily and weekly counters |
| `interview_sessions` | `String(36)` UUID PK; `applicant_id` FK; `status` enum `active/completed/abandoned` |
| `interview_questions` | UUID PK; `session_id` FK; `order_index`, `is_reserve` |
| `interview_answers` | UUID PK; `session_id` and `question_id` FKs; unique `(session_id, question_id)`; `status` enum |
| `live_problems` | `id` is the slug PK (string); `statement`/`difficulty`/`duration_sec`; `starter_code` and `test_harness` JSON (`default=dict`), seeded from code; `mode` includes behavioral alongside coding/discussion |
| `live_sessions` | UUID PK; `applicant_id` FK (CASCADE); `problem_id` FK; plain-`String` `status` (`created/active/evaluating/ready/abandoned`); `notepad` JSON mutated only via `edit_notepad`; nullable `overall_score` (0.0–1.0 once READY) |
| `live_turns` | int PK; `session_id` FK (CASCADE); `role` plain string (`candidate/interviewer`); `text`; `ts` |
| `live_session_events` | int PK; `session_id` FK (CASCADE); `type` (e.g. `CODE_SNAPSHOT`, `AI_ASSIST_USED`, `CODE_RUN`); `payload` JSON |
| `live_debriefs` | `session_id` PK and FK (CASCADE, one per session); `payload` JSON — rubric payload, or an `{"error", "_eval_attempts"}` retry row while grading is retryable |
| `learning_paths` | int PK; `applicant_id` FK; `job_id` FK (SET NULL); `source_session_id` (unique index); `skill_gaps` JSON (pure skill → level map); `is_deleted` / `deleted_at` soft-delete columns; `target_completion_date` (nullable date), `weekly_study_hours` (nullable 1-60), `preferred_study_days` (nullable JSON list); `status` enum `active/in_progress/completed` |
| `applicant_embeddings` | int PK; `applicant_id` FK; unique `(applicant_id, embedding_model)` is variant uniqueness — `embedding_model` is the cache variant (`document` / `_skills`), not a model name; 384-dim vector |
| `job_embeddings` | int PK; `job_id` unique FK; 384-dim vector |
| `job_embeddings_cache` | composite PK `(job_id, source_hash)`; 384-dim vector |
| `rate_limit_state` | `name` string PK; timestamps as float; circuit state string |
| `llm_call_budget` | `day` `String(10)` PK (UTC date); `calls`; `updated_at`; the durable `LLM_MAX_CALLS_PER_DAY` counter |
| `security_attempts` | int PK; `attempt_key` (`verify:<email>`, `reset:<ip>`, `reset:account-email:<email>`, `forgot:<email>`, `resend:<email>`, `login:<email>`, `change-password:<id>`) + `created_at` index |

**One row per owner, not per attempt.** `llm_parsed_records.applicant_id` is the primary key, `credit_accounts.applicant_id` and `credit_usage_stats.account_id` are `unique`, and `credit_accounts -> credit_usage_stats` is one-to-one. A re-parse overwrites; a second credit account for the same applicant fails.

**Two identifiers, and they are not interchangeable.**

- `applicants.id` (integer) is the FK target of every other table and the id used by interviews, credits, learning paths, and recommendations storage.
- `applicants.applicant_id` (string, minted as `app_<32 hex>` by `uuid4().hex` in `backend/app/routers/resume.py`) is the storage path segment (`resumes/<applicant_id>/`) and the public handle.
- Accepts either: `GET /api/applicant/{applicant_id}` (`resolve_applicant` tries digits, then the string) and `GET /api/recommendations/{applicant_id}` (the same digit check inline).
- String only: `POST /parse/{applicant_id}` looks the applicant up by `Applicant.applicant_id`, so a numeric id never resolves (403 for a student, 404 for an admin).
- Integer only: `POST /api/applicant/{applicant_id}/generate-recommendations` and `GET /api/learning-paths/applicant/{applicant_id}` declare `applicant_id: int`; passing the string fails validation.
- The upload response returns both (`applicant_id` and `db_id`) so the client can carry the right one.

**Job visibility.** `active_job_criteria(now)` in `backend/app/db/helpers.py` is `status == 'approved'` AND (`expires_at IS NULL` OR `expires_at > now`) AND, for external rows only, a check that the linked `external_job_sources` row is active and `is_india_eligible` - a correlated `EXISTS` by default, or direct joined predicates when the caller already outer-joined `external_job_sources` and passes `external_joined=True`. Internal listings are never dropped by the source-aware gate. The predicate is shared by listings, saved-search alert matching, recommendations, ATS scoring, learning-path job mode and the live-interview job bridge; `cleanup_expired_jobs_async()` in `backend/app/background_tasks.py` rewrites `approved` + past-due rows to `expired`.

**SQLite demo versus Postgres profile.**

| Concern | SQLite demo | Postgres profile |
|---|---|---|
| Embedding columns | `JSON` lists (no ANN index, similarity computed in Python) | `VECTOR(384)` via `_TolerantVector` |
| Enums | `Enum(...)` is stored as plain `VARCHAR` (SQLAlchemy 2.x emits no native type and no constraint) | **No native enum types in this profile.** The demo schema is SQLite and compiling `users` yields `role VARCHAR(8)`; the models declare `Enum(..., name=...)`, which only a Postgres deployment would materialise as database types |
| Schema changes | Alembic revision (SQLite batch mode); entrypoint migrates | Same Alembic chain against the Postgres DSN |
| Durability | `/tmp` copy, reset when the instance recycles | Managed database |

**Schema creation is a migration.** A model change lands with an Alembic revision; `create_all` is now only test/script scaffolding. The baked `backend/data/demo.db` and any Litestream replica carry no `alembic_version`, so the first boot after the upgrade converges them once and stamps `0001` before applying the later revisions through `SCHEMA_HEAD`.

## Known gaps

- ~~`resume_parsed` and `embeddings_index` were inert~~ — **removed.** The models are deleted,
  and the one-time legacy convergence drops both tables, so the baked file and any restored
  replica converge on the 37-table schema.
- ~~`interview_schedules`, `interview_feedbacks`, `skill_assessments` have no route that reads or writes them~~ — **removed**: no reader or writer existed anywhere, so the models, their exports and the `Applicant.skill_assessments` relationship are deleted, and the one-time legacy convergence drops the tables (child first) so an existing `/tmp` database and its Litestream replica converge. The schema is now 37 tables (32 + the five live-interview tables).
- `applicants.user_id` is nullable, so an applicant row can exist with no owning account (and no one can pass ownership checks on it). A **partial unique index** (`uq_applicants_user_id`, `WHERE user_id IS NOT NULL`) now prevents two profiles for one user: it is declared on the model, so `create_all` creates it on a fresh database, and `ensure_schema_shims()` creates it on an existing one. `latest_applicant_for_user()` in `backend/app/db/helpers.py` is the single resolver for "this user's applicant" — before it existed, fourteen call sites disagreed about which row to take.
- Self-service deletion (`DELETE /api/auth/account`) deactivates immediately, stores a hashed cancellation token and `deletion_scheduled_for = now + 7 days`, and only purges after that deadline (login-time sweep, `POST /api/admin/users/purge-deleted`, or `backend/scripts/purge_deleted_accounts.py`). Admin deletion remains immediate and guarded as below.
- Deleting a user is refused while it still owns data. An employer is refused while it owns job listings (`409`, `backend/app/routers/admin.py`), and `Employer.jobs` no longer cascades at the ORM level, because deleting a job cascades on to every applicant's `job_applications` and `job_recommendations` rows — other users' data. An applicant is refused while it owns applications, recommendations, uploads, interviews, learning paths, a credit account/transactions or audit entries; the error names the counts, and only the explicit `force=true` query flag performs that cascade. See [test_admin_delete_cascade.py](../../backend/tests/test_admin_delete_cascade.py).
- A column added to a model is absent from an existing SQLite file until the Alembic revision is applied; the entrypoint does that on boot. The legacy shim exists only for a file that predates `alembic_version`.
- The demo store is ephemeral: `backend/docker-entrypoint.py` copies the baked SQLite file to `/tmp`, and writes are lost when the instance recycles.
- `uploads.file_hash` is unique per applicant, not globally: identical bytes are a legitimate upload by a different applicant, while a duplicate for the same applicant is rejected by the `uq_uploads_applicant_file_hash` index. The index is declared on the model (baseline `0001`) and also created by the one-time legacy convergence for a pre-Alembic file.

## Where to change it

| Task | File |
|---|---|
| Add or change a table or column | the matching module in `backend/app/db/`, re-export it from `backend/app/db/__init__.py`, and add an Alembic revision under `backend/alembic/versions/` |
| Change an index, constraint, or FK cascade | the model's `__table_args__` in the same module plus an Alembic revision; `render_as_batch=True` handles SQLite's `ALTER TABLE` limits |
| Change how the DSN is built | `backend/app/config.py` (below the `Settings` class) |
| Change pool or pragma behaviour | `backend/app/db/helpers.py` |
| Change what the demo database contains | `backend/scripts/seed_demo_db.py` |
| Change which jobs are publicly visible | `backend/app/db/helpers.py` (`active_job_criteria`) |
| Change the embedding column type or dimension | `backend/app/db/base.py` |

Table-to-route coverage is in [the API reference](../reference/api.md); the parse that fills `llm_parsed_records` is described in [the resume pipeline](resume-pipeline.md).
