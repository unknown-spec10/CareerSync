# Data model

> Scope: the 29 SQLAlchemy tables, how they are grouped and linked, the identifier and visibility rules that actually bite, and how the demo SQLite store differs from the Postgres profile. Source of truth: `backend/app/db/core.py`, `backend/app/db/jobs.py`, `backend/app/db/resume_models.py`, `backend/app/db/helpers.py`, `backend/app/config.py`.

## Responsibilities

- Define every table once, in domain modules that share one `Base` (`backend/app/db/base.py`), so no table is declared twice.
- Build the engine and session factory from settings, for either a single SQLite file or a Postgres DSN.
- Create the schema at boot from the models — this checkout has no migration tool, so the models are the schema.
- Expose one helper for "publicly visible job" filters so listings and recommendations cannot drift apart.

## File map

| Path | Role |
|---|---|
| `backend/app/db/base.py` | `Base`, `_vector_column()` (pgvector `Vector` or `JSON`), `LOCAL_EMBEDDING_DIM = 384` |
| `backend/app/db/core.py` | `User`, `Applicant`, `Upload`, `Employer`, `AuditLog`, `SecurityAttempt`, `SystemConfiguration` |
| `backend/app/db/jobs.py` | `Job`, `JobMetadata`, `JobRecommendation`, `JobApplication`, `JobEmbedding`, `JobEmbeddingsCache`, `UserFeedback`, `HumanReview` |
| `backend/app/db/resume_models.py` | `LLMParsedRecord`, `ApplicantEmbedding`, `CanonicalSkill` |
| `backend/app/db/interview.py` | Sessions/questions/answers, schedules, feedback, `SkillAssessment`, `LearningPath` |
| `backend/app/db/credits.py` | `CreditAccount`, `CreditTransaction`, `CreditUsageStats` |
| `backend/app/db/rate_limit.py` | `RateLimitState` — shared AI limiter / circuit-breaker state |
| `backend/app/db/helpers.py` | `engine`, `SessionLocal`, `init_db()`, `active_job_criteria()` |
| `backend/app/db/__init__.py` | Re-exports every model and helper; import from the package, never from submodules |
| `backend/app/config.py` | DSN construction (`DB_BACKEND`, `SQLITE_PATH`, `PG_*`, `DATABASE_URL`) |
| `backend/scripts/seed_demo_db.py` | Rebuilds `backend/data/demo.db` from a parent-first slice of Postgres |
| `backend/docker-entrypoint.py` | Copies the baked SQLite file to a writable `/tmp` path at container start |

## How it works

1. **Vector type selection** — `backend/app/db/base.py` reads the raw `DB_BACKEND` environment variable at import time. With `DB_BACKEND=sqlite` it refuses pgvector and returns `Column(JSON)` from `_vector_column()`; otherwise it tries `pgvector.sqlalchemy.Vector` and falls back to `JSON` with a warning if the binding is missing. Embeddings are 384-dimensional (`LOCAL_EMBEDDING_DIM`, the local ONNX MiniLM model).
2. **DSN construction** — after `Settings()` loads, `backend/app/config.py` normalizes `DATABASE_URL` onto `PG_DSN`, rewrites `postgres://` and `postgresql://` to `postgresql+psycopg2://`, and detects `IS_SUPABASE` from the host. Then `DB_BACKEND=sqlite` replaces the DSN with `sqlite:///{SQLITE_PATH}`; the Postgres branch requires `PG_DSN` or `PG_HOST` + `PG_USER` + `PG_DB` and raises at import otherwise.
3. **Engine** — `backend/app/db/helpers.py` creates the engine once. The SQLite branch adds `check_same_thread=False` and an event listener that sets `PRAGMA journal_mode=WAL`, `synchronous=NORMAL`, `foreign_keys=ON` — without the last one, `ondelete='CASCADE'` would be inert. The Postgres branch sets `pool_size`/`max_overflow`/`pool_timeout`/`pool_recycle` from settings and `pool_pre_ping=True`.
4. **Schema at boot** — `main.startup_event()` calls `init_db()` (`Base.metadata.create_all`), so on SQLite the whole schema comes from the models. It then calls `ensure_schema_shims()` in `backend/app/db/helpers.py`, which applies eleven repair statements, each in its own transaction and each failure swallowed: `ALTER TABLE users ADD COLUMN login_method` / `login_subject` for the columns added after the baked snapshot; `DROP INDEX IF EXISTS ix_uploads_file_hash` and `CREATE UNIQUE INDEX IF NOT EXISTS uq_uploads_applicant_file_hash ON uploads (applicant_id, file_hash)` to re-scope upload uniqueness; and `DROP TABLE IF EXISTS resume_parsed` / `embeddings_index` for the two tables the models no longer define. `create_all()` never alters an existing table or index, and never removes an obsolete one, so this shim is the only repair path for a database that predates a model change — there is no migration chain.
5. **Demo seed** — `backend/scripts/seed_demo_db.py` reads Postgres through `PG_*`, creates the SQLite schema, and copies parent-first so the slice stays referentially coherent: `users` → `applicants` → `employers` → `canonical_skills` → `jobs` → `job_metadata` → `credit_accounts` → `credit_transactions` → `uploads` → `llm_parsed_records` → `job_applications` → `job_recommendations` → `interview_sessions` → `interview_questions` → `interview_answers` → `audit_logs` → `system_configurations` (17 tables, `SEED_ROWS` per table, default 20). Embedding tables are skipped because they would need pgvector on both sides. Finally `normalize_demo_data()` forces every job to `status='approved'` with a future `expires_at` and staggered `created_at`, otherwise every copied job would already be expired and the listing empty.
6. **Container start** — `backend/docker-entrypoint.py` copies `/app/demo.db` (read-only in the image) to `SQLITE_PATH` (`/tmp/careersync.db`) before the app starts, so writes land on the instance's ephemeral disk.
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

**The 26 tables, by domain.** Accounts (6): `users`, `applicants`, `employers`, `audit_logs`, `security_attempts`, `system_configurations`. Resume/parsing (3): `uploads`, `llm_parsed_records`, `canonical_skills`. Jobs (6): `jobs`, `job_metadata`, `job_recommendations`, `job_applications`, `user_feedback`, `human_reviews`. Credits (3): `credit_accounts`, `credit_transactions`, `credit_usage_stats`. Interview (6): `interview_sessions`, `interview_questions`, `interview_answers`, `interview_schedules`, `interview_feedbacks`, `skill_assessments`. Learning (1): `learning_paths`. Embeddings (3): `applicant_embeddings`, `job_embeddings`, `job_embeddings_cache`. Rate limiting (1): `rate_limit_state`.

| Table | Key columns and foreign keys |
|---|---|
| `users` | int PK; `email` unique; `role` enum `student/employer/admin`; `login_method`, `login_subject`; verification and reset token columns; `password_changed_at` invalidates older JWTs |
| `applicants` | int PK; `user_id` → `users.id` (nullable, CASCADE); `applicant_id` string unique; location fields; `preferred_locations` JSON |
| `employers` | int PK; `user_id` → `users.id` (SET NULL); company fields |
| `uploads` | int PK; `applicant_id` → `applicants.id` (CASCADE); `file_hash`; unique `(applicant_id, file_hash)` through the `uq_uploads_applicant_file_hash` index; `file_type` enum `resume/marksheet/other` |
| `llm_parsed_records` | `applicant_id` is both PK and FK → `applicants.id`; `normalized`, `raw_llm_output`, `per_section_confidence`, `llm_provenance` JSON; `parse_status` |
| `canonical_skills` | int PK; `name` unique; `aliases` JSON; 768-dim `embedding` |
| `jobs` | int PK; `employer_id` → `employers.id` (CASCADE); `status` enum; `expires_at` nullable; `reviewed_by` → `users.id` |
| `job_metadata` | PK and FK = `job_id` → `jobs.id` |
| `job_recommendations` | int PK; `applicant_id` and `job_id` FKs; `score`, `score_breakdown`, `engine_version`, `is_fallback` |
| `job_applications` | int PK; both FKs; unique `(applicant_id, job_id)`; `status` enum |
| `user_feedback` | int PK; both FKs; `action_type` (click/apply/dismiss/save) |
| `human_reviews` | int PK; `applicant_id` FK; `reviewer_id` → `users.id` (SET NULL) |
| `credit_accounts` | int PK; `applicant_id` unique FK; balances and refill window |
| `credit_transactions` | int PK; `account_id` FK; `transaction_type` and `activity_type` enums; `balance_after` |
| `credit_usage_stats` | int PK; `account_id` unique FK; daily and weekly counters |
| `interview_sessions` | `String(36)` UUID PK; `applicant_id` FK; `status` enum `active/completed/abandoned` |
| `interview_questions` | UUID PK; `session_id` FK; `order_index`, `is_reserve` |
| `interview_answers` | UUID PK; `session_id` and `question_id` FKs; unique `(session_id, question_id)`; `status` enum |
| `learning_paths` | int PK; `applicant_id` FK; `job_id` FK (SET NULL); `skill_gaps` JSON; `status` enum `active/in_progress/completed` |
| `applicant_embeddings` | int PK; `applicant_id` FK; unique `(applicant_id, embedding_model)`; 384-dim vector |
| `job_embeddings` | int PK; `job_id` unique FK; 384-dim vector |
| `job_embeddings_cache` | composite PK `(job_id, source_hash)`; 384-dim vector |
| `rate_limit_state` | `name` string PK; timestamps as float; circuit state string |
| `security_attempts` | int PK; `attempt_key` (`verify:<email>`, `reset:<ip>`, `forgot:<email>`) + `created_at` index |

**One row per owner, not per attempt.** `llm_parsed_records.applicant_id` is the primary key, `credit_accounts.applicant_id` and `credit_usage_stats.account_id` are `unique`, and `credit_accounts -> credit_usage_stats` is one-to-one. A re-parse overwrites; a second credit account for the same applicant fails.

**Two identifiers, and they are not interchangeable.**

- `applicants.id` (integer) is the FK target of every other table and the id used by interviews, credits, learning paths, and recommendations storage.
- `applicants.applicant_id` (string, minted as `app_<32 hex>` by `uuid4().hex` in `backend/app/routers/resume.py`) is the storage path segment (`resumes/<applicant_id>/`) and the public handle.
- Accepts either: `GET /api/applicant/{applicant_id}` (`resolve_applicant` tries digits, then the string) and `GET /api/recommendations/{applicant_id}` (the same digit check inline).
- String only: `POST /parse/{applicant_id}` looks the applicant up by `Applicant.applicant_id`, so a numeric id never resolves (403 for a student, 404 for an admin).
- Integer only: `POST /api/applicant/{applicant_id}/generate-recommendations` and `GET /api/learning-paths/applicant/{applicant_id}` declare `applicant_id: int`; passing the string fails validation.
- The upload response returns both (`applicant_id` and `db_id`) so the client can carry the right one.

**Job visibility.** `active_job_criteria(now)` in `backend/app/db/helpers.py` is `status == 'approved'` AND (`expires_at IS NULL` OR `expires_at > now`). The `NULL` branch matters: a job with no expiry stays public forever. It is used by `backend/app/routers/jobs.py` and three queries in `backend/app/recommendation/ranking.py`; `cleanup_expired_jobs_async()` in `backend/app/background_tasks.py` rewrites `approved` + past-due rows to `expired`.

**SQLite demo versus Postgres profile.**

| Concern | SQLite demo | Postgres profile |
|---|---|---|
| Embedding columns | `JSON` lists (no ANN index, similarity computed in Python) | `VECTOR(384)` via `_TolerantVector` |
| Enums | `Enum(...)` is stored as plain `VARCHAR` (SQLAlchemy 2.x emits no native type and no constraint by default) | 15 native enum types (`user_role`, `file_type`, `work_type`, `job_status`, `job_rec_status`, `job_app_status`, `transaction_type`, `activity_type`, `interview_session_status_v2`, `answer_eval_status`, `assessment_type`, `proficiency`, `path_source`, `path_status`, `hiring_decision`) |
| Schema changes | Rebuild the file, or the startup `ALTER TABLE` shim | Same — `create_all` plus the shim |
| Durability | `/tmp` copy, reset when the instance recycles | Managed database |

**Schema creation, not migration.** `init_db()` is the only schema-creating step: `Base.metadata.create_all(bind=engine)`. Adding a column to a model changes nothing in an existing database, which is why `backend/data/demo.db` is rebuilt by the seed script and why new columns and re-scoped indexes need a statement in `ensure_schema_shims()` or a fresh file.

## Known gaps

- ~~`resume_parsed` and `embeddings_index` were inert~~ — **removed.** The models are deleted,
  and `ensure_schema_shims()` drops both tables at startup, so the baked file and any restored
  replica converge on the 29-table schema.
- ~~`interview_schedules`, `interview_feedbacks`, `skill_assessments` have no route that reads or writes them~~ — **removed**: no reader or writer existed anywhere, so the models, their exports and the `Applicant.skill_assessments` relationship are deleted, and `ensure_schema_shims` drops the tables (child first) so an existing `/tmp` database and its Litestream replica converge. The schema is now 26 tables; they exist as models, re-exports, and Pydantic shapes only.
- `applicants.user_id` is nullable, so an applicant row can exist with no owning account (and no one can pass ownership checks on it). A **partial unique index** (`uq_applicants_user_id`, `WHERE user_id IS NOT NULL`) now prevents two profiles for one user: it is declared on the model, so `create_all` creates it on a fresh database, and `ensure_schema_shims()` creates it on an existing one. `latest_applicant_for_user()` in `backend/app/db/helpers.py` is the single resolver for "this user's applicant" — before it existed, fourteen call sites disagreed about which row to take.
- Deleting a user that has an employer profile is refused while the employer owns jobs (`409`, `backend/app/routers/admin.py`). `Employer.jobs` no longer cascades at the ORM level, because deleting a job cascades on to every applicant's `job_applications` and `job_recommendations` rows — other users' data.
- There is no migration tool. A column added to a model is absent from an existing SQLite file until it is rebuilt or `ensure_schema_shims()` covers it.
- The demo store is ephemeral: `backend/docker-entrypoint.py` copies the baked SQLite file to `/tmp`, and writes are lost when the instance recycles.
- `uploads.file_hash` is unique per applicant, not globally: identical bytes are a legitimate upload by a different applicant, while a duplicate for the same applicant is rejected by the `uq_uploads_applicant_file_hash` index. The index is created by `ensure_schema_shims()` at startup because there is no migration chain to repair an existing database.

## Where to change it

| Task | File |
|---|---|
| Add or change a table or column | the matching module in `backend/app/db/`, then re-export it from `backend/app/db/__init__.py` |
| Change an index, constraint, or FK cascade | the model's `__table_args__` in the same module; an index on a table that already exists also needs a statement in `ensure_schema_shims()` (`backend/app/db/helpers.py`) |
| Change how the DSN is built | `backend/app/config.py` (below the `Settings` class) |
| Change pool or pragma behaviour | `backend/app/db/helpers.py` |
| Change what the demo database contains | `backend/scripts/seed_demo_db.py` |
| Change which jobs are publicly visible | `backend/app/db/helpers.py` (`active_job_criteria`) |
| Change the embedding column type or dimension | `backend/app/db/base.py` |

Table-to-route coverage is in [the API reference](../reference/api.md); the parse that fills `llm_parsed_records` is described in [the resume pipeline](resume-pipeline.md).
