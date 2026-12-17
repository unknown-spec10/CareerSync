# Implementation status

> What actually works in this checkout, what is partial, and what was never built.
> This is not a roadmap and not a changelog: if it is not finished, it is listed as unfinished.
> Source of truth: the code, plus the measured commands quoted below.

Read this before writing any sentence that contains "supports", "works", or "handles".

## How this register is kept

Every claim here was checked against the code or a command run in this working tree. When you
change behaviour, change the affected row in the same commit. If a row cannot be verified
cheaply, it belongs under [Unverified](#unverified) rather than in a green column.

**Measured on this checkout (2026-12-18):**

| Command | Result |
|---|---|
| `pytest tests/ -q --ignore=tests/test_api.py`, in a venv built from `backend/requirements-dev.txt` | **1636 passed, 3 skipped**, exit 0, Python 3.12.4 — one full run (378 s); includes the job-bridge, problem-hint, bank-expansion, band, bank-layout, account deletion, alerts, external applications and PDF builder suites |
| `npm test` (frontend, Vitest; run solo with `npm test`, `maxWorkers: 2` from `frontend/vitest.config.mjs`) | **1025 passed across 109 files**, exit 0; counts and wall clock vary with coverage and load |
| `python scripts/docs_guard.py --check` | docs consistent: 20 documents, 110 routes, no broken references (the point-in-time engineering-audit page was removed; history holds it) |
| Route surface | **110 routes** across 13 routers (`docs/reference/api.md`) |
| Schema | **35 tables**, no native enum types (enum values are stored as `VARCHAR`) |

The counts include the browser-QA fix wave: upload/parse cap, out-of-order completion,
preview hardening, signed ledger amounts, profile text round-trip, and the StrictMode dialog
guard all have regression suites in the gate. Re-measure before quoting a number.

The interpreter matters. Run the suite in a venv built from `backend/requirements-dev.txt`,
which installs `onnxruntime` and `google-cloud-storage` from
`backend/requirements.txt`. In an interpreter missing those, the same command reports
two dozen failures that are environment artefacts, not regressions.

## Test reality

The backend suite is **green**: see the measured count in the table above (1636 passed, 3 skipped,
exit 0 on the full run measured for this revision). Re-run the full gate before quoting the count again. Order-dependent failures in
`test_interview_charge_gate.py` and `test_interview_inline_grading.py` were test-harness races —
two threads closing sessions that shared one StaticPool connection. Both suites now use
file-backed SQLite engines with separate physical connections, capture ids as plain strings
before starting threads, and assert no worker crashed; ten standalone runs per file and a
30-repetition amplified harness were also clean. The skips are
`tests/test_google_search.py::test_google_search_credentials`, an opt-in live Google Custom Search
call that runs only when `RUN_LIVE_SEARCH=1` is set, plus two POSIX-bash checks in
`tests/test_env_validation.py` skipped on Windows hosts (they run on the Linux CI runner).

**Browser QA findings fixed.** The same pass that found the stuck results poll also found and
fixed: a 4 MB `.txt` resume wedging the single instance (now capped at 30,000 decoded characters
at the upload gate, on explicit re-parse and in the engine); the Job Details dialog dismissing
itself under StrictMode (stale close-event guard in `frontend/src/shared/hooks/useDialog.js`);
credit copy quoting a flat price and negative bonus rows painted as green credits; profile text
double-escaped, location lost on save, a resume download that accepted a URL grant, and a
scorecard that showed the previous job's score; racing learning-path deletes and videos attached
to stages by discovery position (since replaced by grounded `V*`-ref hydration). Each has a regression suite listed in
[testing.md](../operations/testing.md). Re-measure both gates before quoting counts.

Getting here required two kinds of repair, and both are worth knowing about:

- **Tests that had drifted from the code** (six): avatar URLs moved to the `/api/media/avatar`
  proxy; FastAPI now nests included routers, so a flat `app.routes` scan finds nothing; SQLAlchemy
  needs a real dialect for `result_processor()`; the rate limiter's DB seam moved; a
  user-facing limit message was reworded; and a live call became opt-in.
- **Code that was genuinely broken** (four defects, all now fixed with regression tests):
  the learning-path response type, the ATS scorer's missing helper and wrong keys, the
  globally-unique `uploads.file_hash`, and a circular import between `app.learning.router` and
  `app.interview` that made single-module test runs fail while a full run masked it.

**Consequence:** the numbers above are only true in the pinned environment. Re-measure rather
than quoting them, and say which interpreter you used.

## Implemented

| Feature | Evidence | Notes |
|---|---|---|
| Registration, email-code verification, login, password reset | `backend/app/routers/auth/` | Verification is code-based; the link-based route answers **410** by design. Auth emails are matched after `strip().lower()`; login and change-password lock out after five failures in 15 minutes; reset requires the account email; sends are capped at 3 per address per hour and only counted when mail actually goes out. Registration is IP-throttled. Auth-path database failures log the exception type only — never reset codes or password hashes. A wrong current password on `PATCH /api/auth/change-password` answers **400**; **401** is reserved for an actually invalid token. |
| Google OAuth sign-in | `backend/app/routers/auth/oauth.py` | Needs `GOOGLE_CLIENT_ID`/`SECRET` and a registered redirect URI. The callback requires the HMAC-signed `state` **and** the HttpOnly nonce cookie set at `/api/auth/google/login`; a missing, tampered or mismatched pair answers **400** before any Google exchange, and the cookie is cleared on use. The URL-borne single-use exchange code is bound to a second HttpOnly cookie (`SameSite=None; Secure` on HTTPS so the cross-origin credentialed POST can send it, `Lax` locally); a code seen in a URL alone cannot sign a victim in. Provider error prose never reaches the redirect or logs. |
| JWT auth with revocation | `backend/app/auth.py` | `iat` vs `password_changed_at`; a password change invalidates older tokens. Tokens carrying a `purpose` claim (the 5-minute resume-preview grant) are rejected on every normal Bearer route; only the preview route opts in. |
| Self-service account deletion and data export | `backend/app/account_lifecycle.py`, `backend/app/routers/auth/session.py`, `backend/app/routers/admin.py` | `DELETE /api/auth/account` re-authenticates (password, or email + `DELETE` for OAuth accounts), refuses admins and employers that still own jobs, deactivates immediately, stores a hashed cancellation token and `deletion_scheduled_for = now + 7 days`, and emails the cancellation link (`FRONTEND_URL/cancel-account-deletion?token=...`). `POST /api/auth/account/deletion/cancel` is public, token-only, single-use and rejects expired tokens; `POST /api/admin/users/purge-deleted` and `backend/scripts/purge_deleted_accounts.py` sweep due accounts (successful login sweeps opportunistically too), deleting rows and stored objects; there is no background task. `GET /api/auth/export` streams a bounded ZIP (15 MiB/file, 50 MiB total, limited storage reads) of profile, parsed resume, applications, interviews including live-interview Notepad/whiteboard state, learning paths, credits and stored files, with a manifest entry listing skipped files. |
| Canonical role classification | `backend/app/core/role_taxonomy.py`, `backend/app/resume/profile_view.py` | Every role that reaches a prompt is classified into a closed five-value vocabulary (`Software Engineer`, `Frontend Developer`, `Backend Developer`, `Data Scientist`, `General`); unmatched or empty input becomes `General`. Aliases are matched on word boundaries with explicit precedence (composite → frontend → backend → data → generic). `profile_view.target_role()` classifies into the taxonomy, and each prompt boundary re-classifies defensively. Raw resume titles — which may contain an employer, dates, PII or odd formats — can never be interpolated into a prompt. |
| Ownership-scoped applicant access | `backend/app/routers/deps.py` | `authorize_applicant_access` on applicant-scoped routes. Employers reach only applicants tied to their jobs (read scope); the paid recommendation refresh passes `employer_scoped=False`, so only the owning student or an admin can spend. |
| Resume upload and offline parsing | `backend/app/resume/`, `backend/app/embedding_tasks.py` | Rule-based, no LLM, no network for extraction. Scanned PDFs are OCR'd at most five pages per document, one page at a time, with two scans allowed at once. A `.txt` over `MAX_TEXT_RESUME_CHARS` (30,000 decoded characters) is refused with **400** before storage or dispatch, with **413** on an explicit re-parse of a stored oversized file, and in-engine (`failed`, `text_resume_too_large` flag) for callers that bypass the HTTP gate. Details: [resume-pipeline.md](../architecture/resume-pipeline.md). |
| Parse state machine + confidence scoring | `backend/app/resume/rule_parser.py` | `accepted` ≥ 0.75, `pending_review` ≥ 0.50, else `failed`. |
| ATS scorecard | `backend/app/resume/ats_scorer.py` | Weighted 0–100 with suggestions; parser-produced experience and project keys both score, and list- or string-valued descriptions normalise to text before scoring. Keyword matching compares normalised tokens (with a minimum length), so a short unrelated skill no longer scores as a perfect match. `?job_id=` applies `active_job_criteria` — hidden jobs are not scoreable by id. A parsed summary now feeds the completeness component. |
| Student profile, resume preview and download | `backend/app/routers/auth/session.py`, `backend/app/routers/profile.py`, `frontend/src/features/profile/` | `PATCH /api/student/profile` supports manual onboarding without an uploaded resume (upserting `Applicant`, `CreditAccount`, and `LLMParsedRecord` with `raw_llm_output={"source": "manual"}`) and inline editing of personal info, skills, education, experience, projects, certifications, and summary in `LLMParsedRecord.normalized` while leaving `Applicant.candidate_profile` untouched, clearing `needs_review`, and computing `recommendations_refresh_needed` from `cooldown_state` inside the same request session (returning `false` during an active 24 h cooldown so edits never bypass the 5-credit refresh fee). When `recommendations_refresh_needed` is `true`, the client triggers `POST /api/applicant/{id}/generate-recommendations` as a non-blocking follow-up request (relying on `source_hash` on-demand applicant embedding and the route's per-applicant `_generation_lock`) and reloads recommendations after it settles. Requests are rate-limited per user (10/60 s, **429**) and list fields enforce explicit `max_length` bounds (**422**). Legacy parsed education/experience rows with a null institution/company are preserved on inline saves instead of rejecting the whole PATCH, while new or explicitly blank entries still answer **422**. The inline editor's start/end dates use the app-themed calendar picker (`frontend/src/features/profile/components/DatePicker.jsx`) storing ISO `YYYY-MM-DD` values (with an ongoing `Present` checkbox), disabling end dates before the start date and normalizing legacy date strings when opened. `PATCH /api/auth/profile` stores text raw (React escapes on render) and rejects a literal script tag with **400** before any field is written; location persists on the linked applicant row. The inline iframe preview uses a short-lived purpose-bound URL token; the download is **Bearer-only** and served as an `attachment`, and the SPA downloads through a Bearer blob GET. The ATS scorecard retires stale responses with a generation counter and `AbortController`, so fast job switching cannot show the previous job's score. |
| Multi-resume document library | `backend/app/routers/profile.py`, `routers/resume.py`, `routers/applications.py`, `backend/app/resume/uploads.py` | Up to 10 active named resumes per applicant (`GET/PATCH/DELETE /api/student/resumes`); uploading a library-only resume leaves `LLMParsedRecord`, marksheets and metadata.json untouched unless `sync_profile=true`. Deleting an unreferenced resume hard-deletes its row/object; one referenced by a historical application soft-archives (`archived_at`) so the application keeps its original label/file. Archived rows stay immutable and the per-applicant hash unique index is partial to active rows, so re-uploading the same bytes creates a new active copy. Resume preview/download/token and job applications resolve ownership and accept `upload_id`; a protected master-profile opt-in checkbox defaults off in the upload modal. |
| ATS PDF resume builder and LinkedIn import | `backend/app/resume/pdf_generator.py`, `backend/app/resume/linkedin_import.py`, `backend/app/routers/resume.py`, `frontend/src/features/profile/components/ResumeBuilderModal.jsx` | Server-rendered ATS PDF templates (`POST /api/student/resumes/generate`) stored in the resume library, with bounded per-version overrides and optional preview; `POST /api/student/resumes/import-linkedin` extracts a LinkedIn PDF offline, merges imported values into the existing normalized profile without overwriting curated fields, and can generate an ATS resume in the same request. Requires `reportlab`. |
| Market-baseline ATS keyword target | `backend/app/resume/ats_scorer.py` | Without `job_id`, `_market_top_skills()` ranks the `required_skills` of publicly visible jobs (top 20, cached per engine for 600 s); no visible job falls back to a static nine-skill list. |
| Job listing and detail | `backend/app/routers/jobs.py` | Public, filtered by `active_job_criteria`; plain `def` handlers so the sync SQL runs in Starlette's threadpool; `limit` 1–100 (default 20) and `skip` ≥ 0; count and first page served by `ix_jobs_status_created_at`. The public board, its detail modal and `/job/:id` render descriptions with `frontend/src/features/jobs/components/JobDescription.jsx` — `#`–`###` headings, `**bold**`, inline code, protocol-allowlisted links (http/https/root-relative), `- `/`* `/ordered lists, blockquotes and paragraphs; any other markdown (images, code fences, tables, raw HTML, unsafe hrefs) is shown as literal text. Public filter query params are bounded (`q` <=200 chars, `location` <=120, `work_type` <=50, each `skills` <=500, max 10 distinct skills -> 422/400) and SQL `LIKE` wildcards are escaped centrally so `%`/`_` match literally. |
| Saved job searches and in-app job alerts | `backend/app/routers/jobs.py`, `backend/app/services/job_alerts.py` | Up to 10 named saved searches per student (`/api/student/saved-searches` CRUD, owner-scoped) storing `q`/`location`/`work_type`/`sort` and `alerts_enabled`; `GET /api/student/notifications` returns the latest alerts plus an authoritative `unread_count`, with mark-one and mark-all read routes. Approving a job synchronously dispatches notifications in the approval request to matching subscribed searches using the same filter clauses as `GET /api/jobs`, deduplicated on `(user_id, job_id)`; no BackgroundTasks/post-response work. |
| Apply to a job, application board | `backend/app/routers/applications.py`, `routers/profile.py` | Status transitions enforced. A duplicate live application answers **409**, including concurrent races on `uq_applicant_job_application`; a **withdrawn** application is reactivated in place (new `applied_at`/`updated_at`, updated cover letter and selected `upload_id`, audit row), while declined/accepted/rejected stay terminal (**409**). Optional cover letters are trimmed, whitespace-only becomes `None`, and length is capped at 5,000 characters. The pre-submit review modal shows the active resume and cover-letter counter; the resume picker attaches an owned active library upload by `upload_id`. Applying no longer pre-computes a recommendation or scans all jobs (only the target job is read); the single-job scoring helper remains available on demand. Students can also log external (off-platform) applications (`POST /api/student/applications/external`, `job_id=NULL`, partial unique index keeps duplicate internal applies constrained) with validated title/company/http(s) URL/status/date/notes, edit tracking fields and stage on internal or external rows (`PATCH /api/student/applications/{id}`), and delete only external rows; `GET /api/student/applications/jobs` returns both in one board. |
| Recommendations + 24 h cooldown + credit bypass | `backend/app/recommendation/`, `routers/recommendations.py` | Staged retrieval → ranking → reranking. Only the `jobs` run persists; `digest`/`skill_gaps` are served in memory, and `browse` never rewrites rows or starts a cooldown. Rows are replaced only after a successful generation, so a failed or empty refresh keeps the previous list, and `persist_recommendations` snapshots and preserves `is_saved` and `status='dismissed'` states (including active saved/dismissed jobs outside `MAX_PERSISTED_RECOMMENDATIONS`). Students can save/unsave and dismiss/undo-dismiss active jobs via `PATCH /api/recommendations/{applicant_id}/jobs/{job_id}/save` and `/dismiss` (owner-only, `employer_scoped=False`, `active_job_criteria`, upsert without resetting cooldown, deduplicated `UserFeedback` sync for `PersonalizationScorer`). The cooldown is captured before the per-applicant lock, so two concurrent bypass requests charge once (`credits_spent: 0` on the loser). GET applies `active_job_criteria`, excludes dismissed rows, exposes `is_saved` and `saved_count`, and supports `saved_only=true`; an employer caller sees application status only for jobs their own company owns. The interview signal uses the raw 0–1 score at the documented 10% weight (unscored sessions are skipped), and explanation prompts read the keys the aggregator actually emits. Scores use a fixed calibrated 0–100 curve, every row carries an explanation, and the on-demand single-job writer (`ensure_applicant_job_recommendation`, not called on apply) inserts `computed_at=NULL`, so ad-hoc scoring cannot reset the cooldown. The response serves `recommended` + paged `more_matches`, at most `MAX_PERSISTED_RECOMMENDATIONS` (100) rows. Details: [recommendations.md](../architecture/recommendations.md). |
| Bypass reservation recovery | `backend/app/core/credit_service.py`, `backend/scripts/reconcile_credit_reservations.py` | A bypass spend is stamped `reserved` before the work and settled to `committed`/`released`; a worker that dies mid-run leaves a recoverable row, and the offline script refunds it idempotently (`--apply`; dry run by default). |
| Credit ledger, refill, atomic spend, refunds | `backend/app/core/credit_service.py` | Conditional updates, not read-modify-write. The daily and weekly caps are enforced inside `spend_credits` under a savepoint, so two concurrent requests cannot both pass the advisory eligibility check. A refund also releases the usage counters the spend consumed (daily/weekly credits, plus the weekly interview slot for a refunded `full_interview`) and decrements `total_spent`, preserving `current == earned - spent`. Admin credit adjustments enforce the no-negative floor in SQL, not in a stale ORM read. The SQLite profile uses the in-process pacing lock because `FOR UPDATE` is a no-op on SQLite. The ledger has a partial-unique `idempotency_key`; the learning-path charge uses a server-derived key. There is no generic response-replay cache, so paid routes do not accept a client key that would skip the charge while still doing the work. `GET /api/credits/transactions` serves the signed `amount`, so a negative bonus row keeps its sign instead of being shown as a credit. |
| Live interview lifecycle | `backend/app/live_interview/sessions.py`, `turns.py` | Cadence-engine live coding interview (replaced the written Q&A flow at the Phase 5 cutover): create (flat 10 credits, charge-failure deletes the session, CREATED/ACTIVE reuse never double-charges), start, telemetry events, interviewer/copilot SSE turns driven by the deterministic machine, end, and poll-driven debrief grading inline in `GET /debrief` (bounded attempts, retry-eval; unscored stays `overall_score` null). Turns on a non-active session answer 409. Code execution answers 503 until a runner is configured (`RUNNER_URL`), and debrief grounding then skips execution claims. The lobby problem hint is role-aware through `?job_id=` (the job-detail "Practice interview for this role" bridge; hidden/expired jobs 404, a non-matching job falls back to the resume hint); the rule set is whole-token keyword data in `problems.py` (`HINT_KEYWORDS`, explicit aliases such as `redis`/`fastapi`, never substring matches), and the container entrypoint idempotently re-seeds the problem bank on every boot so a replica restored from before the bank shipped cannot serve an empty picker. The bank holds thirteen problems across all three difficulty bands (2 easy, 8 medium, 3 hard), each with py/js/cpp starters and harnesses — content lives as real files under `bank/<slug>/` with `problems.py` as the ordered registry and loader (a missing bank file fails the boot), and the ten post-cutover additions were verified end-to-end against reference solutions (30/30 language runs, re-verified after the layout move). The resume hint is seniority-banded with the same junior/mid/senior rule the learning path applies (out-of-band matches suggest nothing); the job bridge skips the band deliberately. Sessions are role-first and dual-mode: a create snapshots `{job_id, title, company, skills, source}` (a deleted or expired job can never rewrite the interview) and derives the `mode` from the chosen item — thirteen coding problems with py/js/cpp starters and harnesses, or four statement-only discussion scenarios scored on framing/architecture/trade-offs, with no copilot and no runner (both routes answer 400). Ranking is explicit tag data (`role_families`, `skills`) with an honest `general` fallback instead of a fabricated stack; the lobby defaults to the resume `target_role` and the debrief, AI Guru and generated learning path all read the session role. The dashboard readiness card derives its count and latest-score copy from the real `/history` read. Details: [interview.md](../architecture/interview.md). Lifecycle also supports `paused` via `POST /{id}/pause` and `/resume` (clock excludes paused intervals; paused rows reject turns/copilot/execute/events with 409; active resume/start reuse includes paused; `GET /active` restores paused workspaces and local draft recovery). Per-session caps/throttles cover events (500; 20/min per user), code executes (60; 2 s pacing; 15/min per user), debrief retries (3; 5/min per user), copilot log bound (50), and AI Guru refresh/coach limits; runner failures return a sanitized 502. AI Guru GET exposes `practice_links`/`session_links` and `generation_failed`; refresh/coach endpoints and Notepad-backed multi-turn copilot history persist across reloads/debriefs. `GET /api/live-interview/{session_id}` hydrates the exact owned session with the same full UI payload (404 unknown before 403 ownership); the workspace routes terminal evaluating/ready sessions to results and renders loading, retry and unavailable states, offering another active session when one exists. |
| SSE streaming for turns and copilot | `backend/app/live_interview/turns.py`, `sse.py` | Named-event SSE (state_sync/token/sentence/turn_complete/complete/error) with heartbeat + hard cut; the producer thread stops promptly on disconnect (barge-in safe). |
| Speech-to-text | `backend/app/live_interview/transcribe.py` via `core/llm_router` | Groq Whisper fallback for browsers without SpeechRecognition; needs `GROQ_API_KEY` (503 when missing). Primary STT is browser-native. |
| Learning paths (generate, read, complete, delete, restore) | `backend/app/learning/` | Credit-gated at generation, in four stages: **diagnose** (a digest of the whole debrief → 3–4 concrete objectives with YouTube queries and LeetCode hints; provider failure falls back to objectives built deterministically from the digest), **retrieve** (concurrent primary YouTube searches under a 6-second deadline, backup query only below 3 floor survivors, one batched stats call per round, floor ≥1k views/3–75 min plus sweet-spot/engagement/trust scoring; offline LeetCode candidate pool P1..P8 by exact tags within the experience band, attempted and paid-only problems excluded), **assemble** (the model builds week-by-week stages picking `V*`/`P*` refs — `video_ref: null` allowed — plus 1–2 URL-free projects), **hydrate & validate** (refs resolve only from the retrieval maps, objective coverage/no-duplicates/`practice_focus`/project-URL/grounding checks; one bounded repair retry with the exact error, then abort). `skill_gaps` is computed in Python from the rubric scores (weak <0.6 / moderate <0.85 / strong) — never model output. An unparseable assembly reply raises `ProviderOutputUnavailable` → **502** with no artefact and no charge; a twice-invalid one answers **422** the same way. Both LLM calls request `response_format=json_object` with JSON repair (1200/3000-token budgets). `learning_paths.generation_source` is persisted and served by GET; legacy template rows are labelled honestly in the UI. Session idempotency is checked **before** eligibility and the daily cap, so a student with 0 credits gets back (or restores) the path they already paid for; if the paid row was purged, regeneration answers **409** rather than doing free work. Generation is serialized per applicant so the 2/day limit cannot be raced. Unknown applicant ids answer 404 before ownership. Soft delete is two columns on the row (`is_deleted`, `deleted_at`), not keys inside `skill_gaps`; a startup normaliser moves legacy JSON rows. Practice problems come from a local catalog refreshed offline from LeetCode's **public GraphQL endpoint** (`problemsetQuestionListV2`, no key or sign-in); the request path stays offline. Rapid delete confirms are de-duplicated in-flight on the client so a second POST is not sent. Details: [learning-paths.md](../architecture/learning-paths.md). Standalone generation is also available via `POST /api/learning-paths/generate`: manual mode takes a classified target role, experience level and 1-5 focus skills; job mode takes an active/approved `job_id` and computes missing required skills, used by the one-click Skill Gap Building Path bridge on the job page. Both modes charge 10 credits, enforce the daily cap, are serialized per applicant, and dedupe retries by job or request idempotency key (ledger-key backstop) instead of double-charging; mixed job_id+manual fields are rejected 422. |
| Admin API (users, job moderation, credits, audit log, overview) | `backend/app/routers/admin.py` | All routes require `require_role("admin")`; `POST /api/admin/users/purge-deleted` sweeps accounts whose deletion grace period elapsed. `DELETE /api/admin/users/{user_id}` refuses with 409 while the account owns jobs or any applicant-owned row — applications, recommendations, uploads, interviews, learning paths, parsed records, embeddings, feedback, human reviews, credit rows and audit entries — and a schema walk over `Base.metadata` fails when a new FK is not accounted for. `force=true` is the explicit cascade; it removes the two tables with no ORM cascade as well. Privileged writes stage their audit row and commit it with the write, so an audit failure rolls the write back. Negative credit adjustments are guarded by a conditional SQL `UPDATE` (rowcount 0 → **400**), not by the stale ORM read, and an adjustment creates the credit account when the applicant has none yet. A no-op status update (`is_active` unchanged) writes no audit row. User search escapes SQL `LIKE` wildcards, so `%` is a literal character. Approving or rejecting a job that is no longer pending answers **409**. |
| Admin UI (dashboard, users, jobs) | `frontend/src/features/admin/`, routed in `frontend/src/app/App.jsx` | Three pages behind `ProtectedRoute allowedRoles={['admin']}` at `/admin/dashboard`, `/admin/users`, `/admin/jobs`; the dashboard carries read-only Audit log and Configuration tabs; a catch-all sends admins to the dashboard. |
| Avatar upload/serving | `backend/app/routers/auth/session.py`, `routers/media.py` | Upload and delete are authenticated; `GET /api/media/avatar/{user_id}` is **public** because the SPA renders it in a bare `<img>` (public profile image), resolves only `avatars/<user_id>/…` keys, and sets its own `Cache-Control`. An unknown id receives the same neutral placeholder as a known user without an avatar, so the route is not an existence oracle. Replacement uploads the new object first and only deletes the old one after success. Avatar upload reads are bounded (seek/size check before reading bytes) and rate-limited per user (5 updates / 300 s). |
| Health and deep health | `backend/app/main.py` | `/health/deep` is 503 when the database, storage, schema head, or SQLite WAL/free-space probe fails. |
| SQLite demo mode | `backend/app/db/helpers.py`, `backend/docker-entrypoint.py` | WAL, foreign keys on, JSON embeddings. `busy_timeout=10s`; `wal_autocheckpoint=0` only while Litestream is replicating. |
| Schema migrations | `backend/alembic/`, `backend/app/db/alembic_bootstrap.py`, `backend/docker-entrypoint.py` | Alembic revisions `0001`–`0014` capture the current models (including the learning-path soft-delete columns, credit idempotency key, unrecognized-skills queue, LLM budget table, learning-path `generation_source` and live-interview tables, declined status, live-session pause fields, multi-resume library columns/partial upload index, external-application tracking columns/partial unique application index, saved searches/job alerts, and account-deletion grace columns). The entrypoint restores the replica, then migrates; startup only verifies `alembic_version` at `SCHEMA_HEAD` and never runs DDL. A pre-Alembic file is converged once and stamped at `0001` before the later revisions run. `create_all` remains test/script scaffolding. |
| Durable LLM daily budget | `backend/app/core/llm_budget.py`, `llm_call_budget` table | Conditional `UPDATE` enforces `LLM_MAX_CALLS_PER_DAY` across threads and restarts; `0` = unlimited; the Cloud Run deploy sets `800`; rows older than 7 days are pruned at startup; a database failure fails closed. One shared outbound-call seam (breaker → pacing → budget → adapter) covers chat, SSE, explanation and speech-to-text, so no call path bypasses the ceiling; breaker refusals consume nothing. |
| LLM provider hardening | `backend/app/core/llm_router.py` | `OPENCODE_DISABLE_REASONING` defaults to `True` so local, tests and Cloud Run agree (explicit `false` opts back into reasoning). An empty 200 logs `reasoning_tokens` and raises explicitly in both chat and SSE paths (SSE now raises for any empty stream, not just `finish_reason=length`); existing `max_tokens` caps are unchanged. |
| JSON request logs | `backend/app/core/logging_config.py`, `backend/app/main.py` | One JSON line per request (`request_id`, `user_id`, method, path, status, duration_ms), Cloud Logging severity, exception text; headers/bodies/query strings are never serialized. |

## Partial

| Feature | What works | What is missing |
|---|---|---|
| Semantic matching | ONNX MiniLM path exists and is the only encoder | It is unavailable when `onnxruntime` is not installed; callers then fall back to TF-IDF. Coverage depends on embeddings having been computed. |
| Premium tier | `is_premium` flag with real quota differences; downgrading books credits removed above 60 as lifetime spend; upgrade top-ups are capped to one per weekly refill window | No payment provider. Self-service upgrade/downgrade is an explicit opt-in (`ALLOW_DEMO_PLAN_SWITCHING`, enabled in the committed Cloud Run demo config, disabled by default in production). |
| Recommendation explanations | Generated via `core/llm_router` | Degrade to template text without a chat provider key. |
| YouTube video discovery in learning paths | Real API lookup when a key exists; primary searches run 4-at-a-time under a 6-second deadline (backup only below 3 survivors), one batched stats call per round, and an exhausted key is negatively cached for an hour | Without `YOUTUBE_DATA_API_KEY`, stages carry `video_ref: null` and no videos are attached. |
| Email delivery | STARTTLS on 587 through `email_verification.py` for verification codes, password-reset codes and account-deletion cancellation links | Needs `GMAIL_USER` + `GMAIL_APP_PASSWORD`; without them codes/links never arrive and registration cannot complete (and a scheduled deletion's cancellation link is not delivered). |
| In-app job alerts | Persisted per-student `job_alert_notifications` created synchronously when a job is approved and a saved search matches, with unread count and read/read-all routes; client-derived welcome/low-credit/application notices remain in the shell | No email or push delivery; admin notifications are not modelled |
| AI call pacing / circuit breaker | Shared state in `core/rate_limiter.py` | HTTP throttling in `routers/deps.py` is in-process only, so it does not survive a second instance. The DB-backed `FOR UPDATE` path applies on PostgreSQL; the SQLite demo uses the in-process lock because SQLite silently drops `FOR UPDATE`. |
| Admin surfaces | Dashboard, users and jobs pages, all backed by real `/api/admin/*` data; the dashboard's Audit log tab consumes `/api/admin/audit-logs` and the Configuration tab is read-only | No page edits configuration. |

## Not built

Stated plainly so no document implies otherwise:

- **WebSocket interviews.** There is no WebSocket transport. The live interview (above) is
  request/response plus named-event SSE.
- **Standalone coding-question endpoints (written flow).** The retired written Q&A's
  per-question endpoints are gone; coding practice is served as the live problem bank
  (`GET /api/live-interview/problems`), priced by the flat `LIVE_INTERVIEW_COST`.
- **Project-idea generation.** The feature is not implemented; no route generates an idea, and
  project-idea pricing and limits were removed from `CREDIT_CONFIG`.
- **Micro-practice sessions.** The feature is not implemented; no route starts one, and its
  price and the `credit_service` activity-type handling were removed.
- **Payments.** Premium is an opt-in demo toggle; no payment provider exists.
- **Employer portal.** The `employer` role and `Employer` model exist; no routes and no pages. A
  signed-in employer is shown the explicit `/no-portal` screen (saying the portal does not exist,
  with sign-out and the public job board) instead of a student dashboard the guard would reject.
- **Mentor network.** The models are gone; no routes.
- **RAG / document Q&A assistant.** Removed for the demo; there is no `/api/rag` route.
- **CI for the other environments.** This repository's GitHub Actions workflow runs backend Python 3.11/3.12 tests, container builds, frontend lint/test/build, static and browser UI audits, and Playwright E2E smoke on every PR and push to `master`; the commands in [testing.md](../operations/testing.md) match it.

## Known defects

What remains here is deliberate or retained, not broken. None of these are documented elsewhere
as working.

| Defect | Where | Impact |
|---|---|---|
| Image uploads are rejected by the extension gate | `backend/app/routers/resume.py`, `backend/app/config.py` | **Deliberate.** `ALLOWED_EXTENSIONS` is `.pdf .docx .txt`; the OCR path (`preprocess_ocr.py`, `rule_parser._needs_ocr()`) can read images, but image formats are not offered until the OCR stack ships whole with the image, so an upload cannot be accepted and then silently produce nothing. |
| A started live interview is priced flat | `backend/app/live_interview/sessions.py` | **Intended behaviour, not a defect.** `POST /api/live-interview/sessions` charges `CREDIT_CONFIG['LIVE_INTERVIEW_COST']` (10) once at create, regardless of turns. (The retired written flow priced per question, 5–15.) |
| `POST /api/auth/verify-email` always answers 410 | `backend/app/routers/auth/verification.py` | **Intentional**, but the route still appears in the API reference; do not "fix" it by enabling it. Use `/api/auth/verify-code`. No frontend route consumes it any more — the page was deleted. |

## Verified in this pass

Three claims were previously parked as unverified. Two turned into code changes; the third
cannot be settled from this checkout at all.

| Claim | Result | Evidence |
|---|---|---|
| The recommendation cooldown under concurrent requests | **It was a real defect.** The cooldown was advisory: two concurrent requests for one applicant both read the same `max(computed_at)`, both passed the check, both charged the 5-credit bypass, and both ran delete-then-insert — which could persist the same job twice, since `job_recommendations` had no unique key. Fixed by serializing generation per applicant (`_generation_lock`) and adding `uq_job_recommendations_applicant_job`. | `backend/app/routers/recommendations.py`, `backend/app/db/helpers.py`, [test_recommendation_concurrency.py](../../backend/tests/test_recommendation_concurrency.py) |
| Every admin route enforces `require_role("admin")` on every code path | **Verified.** All 11 `/api/admin/*` routes reject anonymous callers (401), student callers (403) and employer callers (403) before any handler logic runs, and admit an admin. The test enumerates routes from the router, so a new endpoint is covered automatically. | [test_admin_perimeter.py](../../backend/tests/test_admin_perimeter.py) |
| Cold-start and Litestream restore time on Cloud Run | **Not measurable from this checkout.** Measured what is measurable locally; see below. | `backend/docker-entrypoint.py`, `deploy/cloudrun/deploy.sh` |

### What is known about cold start

The application's own boot work, measured on this workstation against the demo database:

| Step | Measured |
|---|---|
| `import app.main` (fresh process) | 1.62–1.95 s across six runs (median 1.74 s); 3.1–3.5 s before the pipeline moved behind the handlers |
| … of which `app.recommendation` | 2.8 ms (`presentation` only; scikit-learn and the ranking pipeline load on the first generation request) |
| … of which `app.routers.admin` | ~0.6 s |
| SQLite connect + `SELECT 1` | 0.9 ms |
| `init_db()` (create_all) | 1.9 ms — test/script scaffolding only; no longer in app startup |
| `ensure_schema_shims()` | 8.3 ms — legacy bootstrap only; no longer every boot |
| Job-expiry sweep | 1.3 ms warm, 95 ms first call |
| Demo database size | 568 KiB |

**Still unmeasured, and not guessable from here:** container start, image pull, and the
Litestream restore from Cloud Storage. The entrypoint budgets 180 s for the restore
(`backend/docker-entrypoint.py`), which is a timeout, not a measurement. The deleted migration
notes in git history say the same thing plainly — "cold start unmeasured until the first Cloud
Run deploy" — so no document in this repository has ever carried a real number.

To settle it, measure on the deployed service: record the first-request latency after an idle
period (when `min-instances=0` has scaled to zero), and read the container's own startup log
timestamps for the restore and uvicorn lines.

## Unverified

- Cold start and restore time on Cloud Run (above) — the one remaining gap.
- Whether the frontend renders correctly against a completely empty database (no seeded rows);
  the empty states exist but were not exercised end to end.

## What to fix first

The suite is green, the defects that produced wrong output are fixed, and the concurrency and
authorization claims are now verified. What remains:

1. **Measure cold start on the deployed service.** It is the only number in this register that
   nobody has ever recorded, and it is the one users feel first when `min-instances=0`.
2. **Offer image uploads or stop mentioning OCR.** `preprocess_ocr.py` handles images, and the
   gate rejects them; either ship the OCR stack in the image and widen
   `ALLOWED_EXTENSIONS`, or treat image support as out of scope.
3. **Exercise the frontend against an empty database** and confirm the empty states are honest,
   not just present.
