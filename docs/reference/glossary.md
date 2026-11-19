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
| **Premium** | A flag on the credit account that changes quota behaviour. Upgrade and downgrade are free toggles — no payment provider is integrated. |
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
| **Unrecognised skills queue** | `unrecognized_skills_review.jsonl` — append-only curation feed for skills the taxonomy does not know. |
| **Semantic match** | Cosine similarity between MiniLM embeddings. `SemanticMatcher` exists and works, but the parse path does not call it — normalisation is the rapidfuzz pass only. |

## Jobs

| Term | Meaning |
|---|---|
| **Job status** | `pending` → `approved` or `rejected`; `expired` once `expires_at` passes. Only `approved` and unexpired jobs are public. |
| **Application status** | `applied`, `under_review`, `shortlisted`, `interviewing`, `offered`, `accepted`, `rejected`, `withdrawn`. |
| **`job_metadata`** | Side table for job attributes that do not belong on the listing row. |

## Recommendations

| Term | Meaning |
|---|---|
| **Retrieval** | TF-IDF candidate selection over active jobs. Bounds the scoring work. |
| **Ranking** | Scorer passes plus aggregation over the retrieved set only. |
| **Reranking** | Diversity cap, freshness boost, interview blend, explanations, persistence. |
| **Purpose** | Which weighting profile to use: `jobs` (default), `skill_gaps` (blends missing-skill signal, 0.7 rank / 0.3 gap), `digest` (rank order only, no freshness boost). `browse` is an accepted alias for `jobs`. |
| **Cooldown** | 24 hours during which recommendations are served from storage instead of recomputed. |
| **Refresh bypass** | Spending credits to recompute inside the cooldown. |
| **Embedding** | A MiniLM vector. Stored as JSON in the SQLite demo, because SQLite has no vector type. |

## Credits

| Term | Meaning |
|---|---|
| **Credit** | The unit spent on expensive features. New accounts start at 60. |
| **Refill** | A periodic reset (`CREDITS_REFILL_DAYS`, default 7) up to the weekly allowance. |
| **Transaction type** | `spend`, `refill`, `bonus`, `refund`. Spends are conditional updates, so concurrent requests cannot double-spend. |
| **Eligibility check** | `CreditService.check_eligibility()` — called *before* the work. |
| **Interview charge** | A started interview costs the requested question count (5–15, default 10), not a flat fee. |
| **Refund** | Compensation written when the work fails after the spend. |

Current prices live in `CREDIT_CONFIG` in `backend/app/config.py`; the authoritative
documentation of each price is [configuration.md](../operations/configuration.md).

## Interviews

| Term | Meaning |
|---|---|
| **Session** | One mock interview (`interview_sessions`), status `active`, `completed` or `abandoned`. |
| **Question** | A generated or bank-sourced prompt tied to a session (`interview_questions`). |
| **Answer** | A submitted answer (`interview_answers`) whose evaluation status is `pending_evaluation`, `evaluated` or `evaluation_failed`. |
| **Hint** | Streaming help for one answer (`GET /api/interview/hint/{answer_id}`). |
| **Feedback** | Streamed evaluation narrative for a question (`GET /api/interview/feedback/{question_id}`). |
| **Skill-gap analysis** | SSE that diffs the session's skill scores against the `target_role` taken from the parsed resume. It does not read a job's `required_skills`. |
| **Fallback bank** | `backend/app/interview/fallback_questions.py` — used when the LLM is unavailable. |
| **Abandon beacon** | An HMAC-signed token that lets the browser mark a session abandoned on unload, without a bearer token. |
| **Evaluation recovery** | Bounded retry on poll (3 attempts), then honest partial results. |

## Learning paths

| Term | Meaning |
|---|---|
| **Learning path** | A generated roadmap (`learning_paths`) with status `active`, `in_progress` or `completed`. |
| **Source** | How the path was produced: `interview`, `assessment`, `manual` or `job`. |
| **Video discovery** | YouTube Data API lookup per step; without a key the generator falls back to templates. |

## Infrastructure

| Term | Meaning |
|---|---|
| **`IS_SUPABASE`** | Derived flag: the host or DSN looks like Supabase. Startup never provisions a database, so it no longer gates `CREATE DATABASE`; it now only selects the Supabase DSN options, the engine path and the environment label. |
| **`DB_BACKEND`** | `sqlite` (demo) or `postgres`. Swaps the derived SQLAlchemy URL. |
| **Litestream** | Replicates the SQLite WAL to Cloud Storage and restores it at boot. |
| **Deep health** | `/health/deep` — database round trip plus storage probe, cached 30 s, 503 when either fails. |
| **`security_attempts`** | DB-backed lockout counters for verification and reset codes. |
| **`rate_limit_state`** | Shared AI pacing state and circuit-breaker state, so N instances share one budget. |
| **Mock mode** | Does not exist. `GEMINI_MOCK_MODE` is not read by any application code, so setting it changes nothing; tests must mock the HTTP boundary instead. |
