# Glossary

> The vocabulary this codebase uses, and the identifier rules that cause the most bugs.
> Source of truth: `backend/app/db/`, `backend/app/schemas.py`, `backend/app/config.py`.

## Identifiers — read this first

| Term | Shape | Used by |
|---|---|---|
| `applicant_id` | string, `app_<32 hex>` (a `uuid4` hex, no dashes) | public API paths, storage directories, frontend |
| `applicants.id` | integer, primary key | foreign keys, joins, internal service calls |
| `db_applicant_id` | integer — the same column, exposed under this name in JSON responses and in frontend storage | upload response (`db_id`), session storage |

An `applicant_id` is what the client sees. The integer is what the database needs. Only
`GET /api/applicant/{applicant_id}` resolves either form (via `resolve_applicant()` in
`backend/app/routers/deps.py`); `GET /api/recommendations/{applicant_id}` does its own digit
check. Everything else takes one form or the other — `POST /parse/{applicant_id}` accepts the
string only, and the generate-recommendations and learning-path list routes declare an integer
and reject the string. When a handler needs both, it names them explicitly.

Interview sessions have their own UUID `session_id`; a learning path stores it in
`learning_paths.source_session_id` (a `String(36)` holding that UUID).

## Accounts and roles

| Term | Meaning |
|---|---|
| **User** | A login: email, password hash, role, verification state (`users`). |
| **Applicant** | The career profile attached to a user (`applicants`). One per student. |
| **Role** | `student`, `employer`, or `admin` (`user_role` enum). `employer` exists in the model but has no routes or pages in this profile. |
| **Premium** | A flag on the credit account that changes quota behaviour. Self-service upgrade/downgrade is an explicit demo opt-in (no payment provider); upgrade top-ups are capped to one per weekly refill window. |
| **Admin** | Seeded at boot from `ADMIN_EMAIL` / `ADMIN_PASSWORD` when both are set (`backend/app/admin_seed.py`). |

## Resume and parsing

| Term | Meaning |
|---|---|
| **Upload** | A stored file row (`uploads`) tied to an applicant, with its detected file type. |
| **Parsed record** | The structured output of the parser, stored in `llm_parsed_records`. |
| **Confidence score** | Per-field certainty from `backend/app/resume/confidence_scorer.py`; low-confidence fields are surfaced rather than silently trusted. |
| **ATS scorecard** | The resume-quality view returned by `/api/student/resume/scorecard`, computed by `backend/app/resume/ats_scorer.py`. |
| **Canonical skill** | A row in `canonical_skills`: the normalised form a free-text skill maps to. |
| **Skill taxonomy** | The JSON vocabulary the parser matches against; built and backfilled by `backend/scripts/build_skill_taxonomy.py`. |
| **Unrecognised skills queue** | `unrecognized_skills_queue` — durable curation feed for skills the taxonomy does not know, keyed by the normalized skill with a `seen_count`. Written by `backend/app/resume/review_queue.py` from the persistence layer (the offline parser never touches the database). |
| **Semantic match** | Cosine similarity between MiniLM embeddings used during recommendation scoring (`Embedder`). Resume skill normalisation is the rapidfuzz pass only; `SemanticMatcher` is limited to free-form text embedding (`embed_text`). |

## Jobs

| Term | Meaning |
|---|---|
| **Job status** | `pending` → `approved` or `rejected`; `expired` once `expires_at` passes. Only `approved` and unexpired jobs are public. |
| **Application status** | `applied`, `under_review`, `shortlisted`, `interviewing`, `offered`, `accepted`, `declined`, `rejected`, `withdrawn`. |
| **`job_metadata`** | Side table for job attributes that do not belong on the listing row. |

## Recommendations

| Term | Meaning |
|---|---|
| **Retrieval** | TF-IDF candidate selection over active jobs. Bounds the scoring work. |
| **Ranking** | Scorer passes plus aggregation over the retrieved set only. |
| **Reranking** | Diversity cap, gap blend, explanations, persistence. Recency is already in the ranking score, so there is no second freshness term. |
| **Purpose** | Which weighting profile to use: `jobs` (default), `skill_gaps` (blends missing-skill signal, 0.7 rank / 0.3 gap), `digest` (rank order only, truncated to 5, served in memory). `browse` is an accepted alias for `jobs`. Only `jobs` persists. |
| **Cooldown** | 24 hours during which recommendations are served from storage instead of recomputed; the clock is the last full `jobs` run. |
| **Refresh bypass** | Spending credits to recompute inside the cooldown. The spend is a recoverable reservation until the run settles. |
| **Display score** | The persisted 0–100 value from the fixed curve in `scoring.py`, not a per-run rescale. |
| **Embedding** | A MiniLM vector. Stored as JSON in the SQLite demo, because SQLite has no vector type. The cache key includes the encoder identity, so a model swap is a miss. |

## Credits

| Term | Meaning |
|---|---|
| **Credit** | The unit spent on expensive features. New accounts start at 60. |
| **Refill** | A periodic reset (`CREDITS_REFILL_DAYS`, default 7) up to the weekly allowance. |
| **Transaction type** | `spend`, `refill`, `bonus`, `refund`. Spends are conditional updates, so concurrent requests cannot double-spend. |
| **Eligibility check** | `CreditService.check_eligibility()` — called *before* the work. |
| **Interview charge** | A live interview costs a flat 10 credits at session create (`LIVE_INTERVIEW_COST`); turns and copilot calls are not metered. Reusing a CREATED/ACTIVE/PAUSED session never charges again. |
| **Refund** | Compensation written when the work fails after the spend. It restores the balance and releases the usage counters that spend consumed (daily/weekly credits, plus the weekly interview slot for a refunded full interview). |

Current prices live in `CREDIT_CONFIG` in `backend/app/config.py`; the authoritative
documentation of each price is [configuration.md](../operations/configuration.md).

## Interviews

| Term | Meaning |
|---|---|
| **Session** | One live interview (`live_sessions`), status `created`, `active`, `paused`, `evaluating`, `ready` or `abandoned`. |
| **Notepad** | The interviewer's live context as a JSON column on the session row (`backend/app/live_interview/state.py`): phase, probe depth, code/execution state, copilot log, rubric signals. Mutated only through `edit_notepad`. |
| **Directive** | The deterministic machine's per-turn instruction (`backend/app/live_interview/machine.py`); the LLM only phrases it. |
| **Copilot** | The visible coach-mode AI assistant tab: hints and tiny snippets only, never the full solution; usage is audited by the interviewer. |
| **Debrief** | The post-interview rubric payload (0–5 × 4 categories, key moments, study plan), graded inline inside `GET /debrief` polls. |
| **Runner** | The private code-execution service (`cadence-runner`) behind `RUNNER_URL`; unset in Phase 1, so execution answers 503 and grading skips execution grounding. |
| **Skill-gap analysis** | In the live engine, weak areas derived from the debrief rubric/key moments (`backend/app/live_interview/adapters.py`) against **canonical roles** classified from the parsed resume by `profile_view.target_role()` via `core/role_taxonomy.py` — raw resume titles (which may contain an employer or dates) never enter a prompt. |
| **Evaluation recovery** | Bounded debrief retry on poll (2 attempts, then `retry-eval`); an unscored debrief stays unscored (`overall_score` null), never fabricated. |

## Learning paths

| Term | Meaning |
|---|---|
| **Learning path** | A generated roadmap (`learning_paths`) with status `active`, `in_progress` or `completed`. |
| **Source** | How the path was produced: `interview`, `assessment`, `manual` or `job`. |
| **Video discovery** | YouTube Data API candidate retrieval for the learning-path pipeline; without a key (or on quota exhaustion) stages simply ship with no video — there is no template fallback. |

## Infrastructure

| Term | Meaning |
|---|---|
| **`IS_SUPABASE`** | Derived flag: the host or DSN looks like Supabase. Startup never provisions a database, so it no longer gates `CREATE DATABASE`; it now only selects the Supabase DSN options, the engine path and the environment label. |
| **`DB_BACKEND`** | `sqlite` (demo) or `postgres`. Swaps the derived SQLAlchemy URL. |
| **Litestream** | Replicates the SQLite WAL to Cloud Storage and restores it at boot. |
| **Deep health** | `/health/deep` - database round trip, storage probe, Alembic head and (on SQLite) WAL/free-space check, cached 30 s, 503 when any fails. |
| **`security_attempts`** | DB-backed lockout counters for verification/reset codes, login and change-password failures, and the per-address email-send cap. |
| **`rate_limit_state`** | Shared AI pacing state and circuit-breaker state, so N instances share one budget. |
| **`llm_call_budget`** | Durable per-UTC-day counter for outbound LLM calls; the conditional update enforces `LLM_MAX_CALLS_PER_DAY` across restarts. |
| **Mock mode** | Does not exist. `GEMINI_MOCK_MODE` is not read by any application code, so setting it changes nothing; tests must mock the HTTP boundary instead. |
