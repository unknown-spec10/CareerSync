# Testing

> What pytest and Vitest actually run in this checkout, what they mock, what is excluded, and
> how to add a suite. Source of truth: `backend/tests/`, `backend/app/db/helpers.py`,
> `frontend/vitest.config.mjs`, `frontend/src/test/setup.js`.

GitHub Actions CI (`.github/workflows/ci.yml`) runs the commands in [What runs](#what-runs)
on every pull request targeting `master` and every push to `master`: `repo-hygiene` (pre-commit
`check-yaml`, `check-json`, `check-merge-conflict`, `detect-private-key`, plus `bash -n` and
`shellcheck` across `deploy/cloudrun/*.sh`), back-end Ruff checks and the pytest suite on
Python 3.11 and 3.12, both container builds with `/health` probes, and frontend
lint/Vitest/build. Run them locally before pushing to catch regressions early.

## Prerequisites

- **Backend.** A venv built from `backend/requirements-dev.lock` (compiled from
  `backend/requirements-dev.txt` for Linux Python 3.11 with `pip-compile`; Windows environments
  can use `backend/requirements-dev.txt` for the platform `onnxruntime` marker) — the runtime set
  plus `pytest`, `pytest-asyncio` and (for the seeding script) `psycopg2-binary`. Python 3.12
  locally, `3.11` in `backend/Dockerfile` (both tested in CI).
- **Lockfiles.** `backend/Dockerfile` installs exact pinned versions from
  `backend/requirements.lock`. Regenerate both lockfiles with `pip-compile` inside
  `python:3.11-slim` whenever `backend/requirements.txt` or `backend/requirements-dev.txt` changes:

  ```bash
  docker run --rm -v "$(pwd)/backend:/work" -w /work python:3.11-slim bash -euo pipefail -c "
    pip install --no-cache-dir -q pip-tools &&
    pip-compile --no-emit-index-url --strip-extras --output-file=requirements.lock requirements.txt &&
    pip-compile --no-emit-index-url --strip-extras -c requirements.lock --output-file=requirements-dev.lock requirements-dev.txt
  "
  ```
- **Frontend.** `npm install` in `frontend/`.
- **`backend/pytest.ini` is the single test configuration.** It sets `testpaths = tests`,
  `addopts = -ra --strict-markers`, the asyncio mode and loop scope, and `filterwarnings` (see
  [Backend test configuration](#backend-test-configuration)). Collection is by filename,
  `test_*.py`. `backend/tests/__init__.py` makes the directory a package, which is what puts
  `backend/` on `sys.path` so `import app` works.

## What runs

```powershell
cd backend
pip install -r requirements-dev.lock
ruff check .
ruff format --check .
$env:CI_SKIP_DB_VALIDATION="true"; $env:SECRET_KEY="test_secret_key_at_least_32_characters_long_for_signing_jwt"
pytest tests/ -q --ignore=tests/test_api.py
```

```bash
# Python 3.11 parity run (matches the CI 3.11 matrix leg)
docker run --rm -v "$(pwd):/repo" -w /repo/backend \
  -e CI_SKIP_DB_VALIDATION=true \
  -e SECRET_KEY=test_secret_key_at_least_32_characters_long_for_signing_jwt \
  python:3.11-slim bash -euo pipefail -c "
    pip install --no-cache-dir -r requirements-dev.lock &&
    ruff check . &&
    ruff format --check . &&
    pytest tests/ -q --ignore=tests/test_api.py
  "

# Repo hygiene hooks and Cloud Run shell validation (matches the CI repo-hygiene job)
for hook in check-yaml check-json check-merge-conflict detect-private-key; do
  pre-commit run "$hook" --all-files
done
for script in deploy/cloudrun/*.sh; do bash -n "$script"; done
shellcheck deploy/cloudrun/*.sh

# Container image builds (matches the CI Buildx jobs)
docker build -t careersync-backend backend/
docker build --build-arg VITE_API_URL=http://localhost:8000 -t careersync-web frontend/
```

```powershell
cd frontend
$env:PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD="1"
npm ci
npm run lint
npm test
npm run build
```

| Variable | Effect | Needed |
|---|---|---|
| `CI_SKIP_DB_VALIDATION=true` | swaps the Postgres engine for an in-memory SQLite stub, skips the Postgres DSN check at import, and skips the startup `alembic_version`/head verification | yes — without it DB-backed suites fail at import, query a real database, or refuse to start against the test stub |
| `SECRET_KEY` (32+ chars) | JWT signing key | yes for stable tokens; without it `backend/app/auth.py` signs with a per-process ephemeral key |
| `GEMINI_MOCK_MODE=true` | nothing — no module under `backend/app/` reads it | no; it survives in older run scripts, and no suite sets or reads it now |

Last full measurement in the pinned venv on 2026-12-18 (Python 3.12.4,
`backend/requirements-dev.txt`) was **1730 passed, 16 skipped**, exit 0 — one full run
(wall clock moves with the ONNX model cache and machine load). Re-measure before
quoting a number. Order-dependent failures used to appear in the threaded
interview tests: two worker sessions shared one StaticPool connection, and one closing could
roll back the other's `User`/`Applicant` lookup. Both suites now use file-backed SQLite
engines with separate physical connections; the tests capture ids as plain strings before
starting threads and assert that no worker crashed. Ten standalone runs per file, a 30-rep
amplified harness, and the three full gates above were all clean. The 16 skips on this Windows host are
`tests/test_google_search.py::test_google_search_credentials` (a live Google Custom Search
call that only runs when `RUN_LIVE_SEARCH=1` is set), two POSIX-bash checks in
`tests/test_env_validation.py` (run on the Linux CI runner), and 13 C++ reference-harness
cases in `tests/test_reference_solutions.py` because that harness uses POSIX `unsetenv`
(verified on the Linux CI runner; the python/node reference harnesses run here).

The suite was red before this pass (seven failures). Six were tests that had drifted from the
code, one was a live call that should never have been unconditional; fixing them exposed four
real defects, each now covered by a regression suite (`test_learning_path_response.py`,
`test_ats_scorer_keys.py`, `test_uploads_dedup.py`, and the import-order fix described below).
The per-defect history is in [status.md](../reference/status.md).

**Run these suites in the pinned venv.** In an interpreter without `onnxruntime` and
`google-cloud-storage`, the same command reports two dozen
environment failures that look like regressions. The venv's counts are the only ones worth
quoting.

## Backend suites

About 137 files (136 in the gate) live in `backend/tests/` (the live-key `test_api.py` is
excluded from the run); the exact count changes as regressions are added and should not be
quoted without re-collecting. Adding
`app.learning.router` to a test module's import graph used to fail on its own — the
`app.interview` package initialiser imported the learning router back — so single-module runs
were unreliable until that cycle was removed; `pytest tests/test_learning_path.py` alone now
collects and passes.

### Pure unit (no server, no HTTP)

| Suite | Protects |
|---|---|
| `test_sqlalchemy_query_guard.py` | AST guard rejecting legacy `Session.query()` calls and deprecated `sessionmaker(..., autocommit=...)` keyword arguments anywhere under `backend/app/`, `backend/scripts/`, and `backend/tests/` (SQLAlchemy 2.0 style only) |
| `test_credit_plan_switching_security.py` | Demo plan switching gate (off by default; explicit opt-in works on Cloud Run), one upgrade top-up per weekly window, repeat upgrade/downgrade anti-loop, and per-user rate limit |
| `test_resume_library.py` | Multi-resume library: append/protect master profile, failed-parse retry sync, library-only upload skips marksheets/metadata, hard cap, rename/primary/ownership, archive reuse history, preview/download by id |
| `test_application_reapply_and_cover_letter.py` | Cover-letter trim/5,000-char validation, withdrawn application reactivation with audit row, terminal statuses stay 409 |
| `test_learning_path_standalone.py` | Standalone manual/job learning-path generation: visibility via `active_job_criteria`, missing-skill bridge, idempotent retry without double charge, mixed-field rejection, error status contracts |
| `test_live_interview_limits.py` | Live-interview per-session caps, pacing/rate-limit buckets, copilot log bound, retry-eval cap, and sanitized runner 502 errors |
| `test_circuit_breaker.py` | Limiter state machine: CLOSED → OPEN → HALF_OPEN and recovery |
| `test_confidence_scorer.py` | Per-section confidence weights that decide the parse verdict |
| `test_config_constants.py` | `code_health.unused_constants()` and `unused_settings()` both report zero, so a module constant or a `Settings` field with no reader fails the gate instead of waiting for the next audit; and `embedding_tasks` writes the shared `PARSE_STATUS_PROCESSING` value rather than the literal |
| `test_alembic_migrations.py` | Baseline/head consistency, blank-DB upgrade, schema parity with `create_all`, legacy convergence and stamping, a baseline-only file upgraded through later revisions, the 0011 multi-resume backfill, idempotent bootstrap, and refusal of a partial/foreign database |
| `test_sqlite_pragmas.py` | WAL, NORMAL sync, foreign keys, 10 s busy timeout and MEMORY temp store; `wal_autocheckpoint=0` only when `LITESTREAM_REPLICA_URL` is configured |
| `test_credit_caps_idempotency.py` | Daily/weekly caps enforced by the spend itself (including two concurrent threads), a refused cap leaves balance/counters untouched, and the same idempotency key spends once — sequentially and under a race |
| `test_resume_docx_bounds.py` | DOCX ingestion refuses a declared zip bomb before expanding `word/document.xml` |
| `test_parse_engine_cap.py` | In-engine text cap: a direct `run_parse` on an oversized `.txt` returns `failed` with a `text_resume_too_large:N>30000` flag and empty `normalized`, never reaching extraction; `read_text_resume_capped()` raises `ResumeTextTooLarge` one over the cap and accepts exactly at it; direct `ingest_resume` and the `ResumeParserService` facade inherit the guard |
| `test_llm_budget.py` | Durable daily LLM ceiling: exact cap under concurrent threads, new-day rollover, `0` = unlimited with no row, fail-closed on a broken session, and 7-day pruning |
| `test_logging.py` | JSON formatter fields, request/user context binding and reset, status 500 on a downstream exception without `UnboundLocalError`, and no authorization header in the output |
| `test_proxy_ip.py` | Rightmost untrusted `X-Forwarded-For` hop, spoofed leftmost entries ignored, configurable trusted hops, socket fallback |
| `test_env_template.py` | `.env.example` boots the SQLite demo profile with no Postgres, signs a token, and never blanks a key that has a non-empty default |
| `test_env_validation.py` | `validate_env()`: production needs a 32+ char secret, development only warns, `RENDER` forces production; the entrypoint's required secrets match the nine the Cloud Run deploy mounts |
| `test_google_search.py` | Taxonomy builder: live search (skips without keys), no-key fallback, appending new skills |
| `test_live_interview_flow.py` | Live interview HTTP flow: flat-10 charge and CREATED/ACTIVE reuse, ownership 404/403, events, turn + copilot SSE (pacing, barge-in annotation, aborted-stream lock release), execute 503 gate, poll-driven debrief (READY mapping, error budget, retry), behavioral STAR mode creation/rubric/guards and `recommended_mode` fallback, history, job-aware problem hint (override, resume fallback, hidden-job 404), and the resume hint's experience-band filter (junior gets no mislevelled suggestion; senior excludes easy) |
| `test_email_change.py` | Verified primary email change: current-password re-authentication, 6-digit code TTL/expiry, 3/hour send caps only counted when mail goes out, 5-attempt lockout, generic duplicate-address 400, OAuth-only rejection, resend/cancel, confirmation rotating `password_changed_at`, non-ASCII code byte compare, Google subject retention, and no email/code PII in logs |
| `test_cover_letter_generator.py` | Inline AI cover-letter draft: 2-credit charge through `charge_for_attempt` with refund on provider failure, idempotency-key replay from ledger metadata without double charge, `cover_letter_generation` ledger activity, prompt delimiting/truncation, hidden-job 404, external role context, and internal application edits |
| `test_reference_solutions.py` | Curated reference solutions load only for coding and discussion scenarios; behavioral items keep `reference_solution: null`; coding reference harnesses run against python/node/g++ harnesses when the toolchain is available (node/g++ tests skip on hosts missing them; the C++ harness skips on Windows because it uses POSIX `unsetenv`, and runs on Linux CI) |
| `test_workflow_pinning.py` | Every third-party GitHub Action in `.github/workflows/` is pinned to a 40-character commit SHA; an unpinned tag fails with file/line guidance, including `.github/workflows/release-cloudrun.yml` |
| `test_workflow_timeouts.py` | Every executable GitHub Actions job defines an integer `timeout-minutes` between 1 and 60; missing, non-integer, or out-of-range values fail with file/job guidance |
| `test_llm_router.py` | One provider per capability, one attempt, failure raises; Groq is speech-to-text only |
| `test_local_embedder.py` | MiniLM ONNX encoder: 384 dimensions, determinism, cache, stale-dimension invalidation, parity vectors; applicant cache variants (`document` / `_skills`) with one writer, variant-scoped reads, and no explainer vector read |
| `test_model_agnostic_swap.py` | Changing the `MODEL_*` slots changes provider and model with no code edit |
| `test_oauth_routes.py` | Google login and callback stay bound to their handlers; the resolver helper is not a route |
| `test_offline_fallback.py` | Rule-based parse of sample text with no LLM and no network |
| `test_parse_state_machine.py` | Accepted / pending-review / retry thresholds in the parse state machine |
| `test_parsing.py` | Text and numeric extraction, CGPA normalization, skill mapping, golden parser bars |
| `test_present_cut.py` | `recommended` versus `more_matches` response split, its pagination, the payload contract (no duplicated full list) and the `MAX_PERSISTED_RECOMMENDATIONS` cap |
| `test_rate_limiter_db.py` | Limiter public API, behaviour with the database unavailable, module singletons |
| `test_reco_calib.py` | Recompute replaces stale recommendation rows; the fixed display-score curve is monotonic, cross-run stable, and never forces the top entry to 100 |
| `test_credit_attempt_charge.py` | Charge-before-work: spend on entry, refund on `Exception` and `BaseException`, `reserved`/`committed`/`released` settlement, the offline reconciler, and the route's own worker session |
| `test_recommendation_real_db.py` | The whole pipeline against real SQL: seeded in-memory database, no mocked session, so a wrong column, join or visibility filter fails; the on-demand single-job writer leaves the cooldown clock alone and uses the display scale |
| `test_recommendation_fallback.py` | Offline explanation and employer analysis when the LLM fails; fallback flags persisted |
| `test_recommendation_system.py` | Scorer math (TF-IDF, semantic, document, personalization, temporal) and aggregation |
| `test_retrieval_rerank.py` | Retrieval filters (including the duration-based experience gate), top-k bound, diversity cap, gap signals, the `purpose` contract, jobs-only persistence, and one-explanation-per-entry |
| `test_review_queue.py` | One owner and one path for the unrecognised-skills queue: upsert/`seen_count`, parser-persistence integration, curator reads the same table |
| `test_storage.py` | Local storage lifecycle, plus the GCS backend against a mocked client |

### TestClient regression (HTTP surface, dependencies overridden)

| Suite | Protects |
|---|---|
| `test_account_deletion_export.py` | Self-service deletion schedules a 7-day grace period (immediate deactivation, emailed token, single-use cancellation, expiry rejection), purge runs on login and the admin purge endpoint with storage cleanup, ZIP export includes JSON/files and live-interview Notepad/whiteboard state, oversized files are skipped without loading them, and forced admin delete uses the shared storage cleanup |
| `test_admin.py` | Student-only registration, idempotent admin seeding, admin guard matrix, audit-log filters/ordering/total, deactivate, job approve/reject, credit adjustment, and the downgrade burn in lifetime/admin spend |
| `test_admin_atomicity.py` | Privileged writes (deactivate, job transition, forced delete) roll back when their audit row cannot be inserted; a stale ORM balance cannot overdraw an admin credit adjustment because the floor is a SQL predicate |
| `test_admin_delete_cascade.py` | User delete guards: employer-with-jobs 409, applicant-with-dependent-rows 409 with counts and no partial delete, `force=true` cascade that spares the employer's job and other applicants; a `Base.metadata` FK walk keeps every users/applicants-owned table accounted for, including parsed records, embeddings, feedback and human reviews |
| `test_auth_request_session.py` | `get_current_user` runs on the request's `Depends(get_db)` session: one request session and exactly one `SELECT users` for an authenticated GET (the app's `SessionLocal` is wrapped, so a second session fails the test), the lookup leaves no open transaction so an SSE route cannot pin the pooled connection, and invalid/unknown/deactivated/revoked tokens keep their 401/403 answers |
| `test_external_applications.py` | External application create/list/update/delete, http(s)-only URL validation, self-service stage transitions, internal-vs-external metadata guards, ownership 404s and audit rows |
| `test_saved_searches_and_alerts.py` | Saved-search CRUD/ownership/cap, alert dispatch parity with `GET /api/jobs` on job approval (synchronous, deduplicated), notification read/read-all endpoints and unread counts |
| `test_pdf_resume_builder.py` | ATS PDF templates render extractable text, bounded overrides reject oversized/deep input, generated resumes store/preview/download in the library, LinkedIn import populates a new profile, merges into an existing one without replacing curated fields, and rejects non-PDF/unauthorised callers |
| `test_auth_hardening.py` | OAuth exchange code bound to a second HttpOnly cookie — a code seen only in a URL cannot sign a victim in — plus no reset-code, password-hash or provider exception text in auth logs, preview-purpose tokens rejected on Bearer routes, and per-account reset codes that never collide on the unique column |
| `test_preview_hardening.py` | A signed but malformed preview grant (non-integer `sub`) answers **401** instead of a `NameError`/500; a valid grant still serves, a session JWT in the URL is rejected, and the route binds the preview-specific dependency rather than the generic optional one. A `?download=1` request is **Bearer-only** (a URL preview grant is refused) and served as an `attachment`, while the iframe preview stays `inline` |
| `test_ai_guru_route.py` | `GET /api/interview/ai-guru`: `no_sessions` while the profile is empty, the stored profile with its dimensions, caller ownership, student-only guard |
| `test_code_hardening.py` | Verification and reset lockout after five failures, uniform responses for unknown addresses (no account enumeration), and the 3-per-hour per-address email cap |
| `test_credential_hardening.py` | Login and change-password lockout (5 failures / 15 min), reset email binding and code invalidation, mixed-case forgot/resend/verify, the 8-character change-password minimum, the verified-account verify-code 400, and the 1-hour email-cap window |
| `test_credit_transactions_payload.py` | Credit ledger read: bounded `skip`/`limit` (422 out of range), 5,000 rows never serialised whole, the unchanged newest-first page/shape, and the `(account_id, created_at)` plan that orders without a temp B-tree |
| `test_credit_history_negative_amounts.py` | Credit ledger serves the **signed** amount: a `bonus` row of `-1` / `-100` keeps its sign (the API half of the UI fix that used to paint negative adjustments as green credits), while positive bonus and spend rows are unchanged |
| `test_credit_durability.py` | Atomic spend, insufficient-balance refusal, double-spend prevention, refunds, and usage-counter reversal (daily/weekly credits and the weekly interview slot) |
| `test_media_avatar.py` | `GET /api/media/avatar/{user_id}` without a token: stored bytes or placeholder with a public cache policy, unknown user 404, a row pointing at a resume or another user's key never streamed, the signed redirect's own cache header, and the authenticated request still working |
| `test_profile_picture.py` | Avatar upload size and extension rules, and deletion |
| `test_profile_update.py` | `PATCH /api/auth/profile` persists name, phone and location |
| `test_profile_text_roundtrip.py` | Profile text is stored raw (no HTML-escaping on write): special characters round-trip through `GET /api/auth/me` without `&lt;`/`&amp;`, a literal script tag is rejected with **400** before any field (including location) is written, location persists on the applicant row, and length/control-character normalisation still applies |
| `test_resume_parse_source.py` | Resume parse input: the metadata.json pointer beats a stale file in the same directory, the legacy fallback takes the newest non-marksheet file, and `POST /parse/{applicant_id}` answers `429` on the sixth call in 300 s |
| `test_live_adapters.py` | Live downstream adapters: debrief weak skills/missing concepts, live interview score skipping unscored sessions |
| `test_secfix_regression.py` | Static-file traversal and executable-avatar rejection |
| `test_security_followups.py` | JWT revocation after a password change or reset, the stamped timestamp, and Google OAuth state bound to its HttpOnly nonce cookie (missing/mismatched/replayed state → 400, no exchange) |
| `test_security_perimeter.py` | Authentication plus ownership on applicant, parse, recommendation and admin routes |
| `test_upload_lifecycle.py` | The upload service through `POST /api/upload/resume`: an accepted duplicate answers `duplicate` with no second `uploads` row, identical bytes from another applicant are stored, a marksheet rides along, and a broken storage client keeps the historical 500. Also pins the loop contract (sha256/resume/marksheet writes in a worker thread; duplicate check and DB writes on the request thread) and the trust boundary: renamed executables, DOCX zip bombs and invalid UTF-8 are rejected before storage, and a new-filename re-upload deletes the superseded object |
| `test_upload_dos_guard.py` | Text-resume DoS guard at the HTTP gate: a 4 MB `.txt` answers **400** with no `uploads` row, no stored bytes and no queued parse; the cap counts decoded characters (30,000 accepted, 30,001 refused, multi-byte accepted), an oversized marksheet rejects the whole request, and an explicit re-parse of a legacy oversized stored file answers **413** on both async and inline paths |

### Feature (service logic against the database)

| Suite | Protects |
|---|---|
| `test_live_machine.py` | Deterministic phase machine: clock-driven phases, directive priority, hint ladder, anti-loop pivot |
| `test_live_evaluation.py` | Debrief grounding facts (execution guard when the runner is disabled), rubric-to-overall mapping, defensive JSON parsing |
| `test_live_state.py` | Notepad doorway: persist, rollback on exception, 404 unknown session, sequential edits lose nothing |
| `test_live_seed.py` | Problem-bank seeding parity (starter + harness + case IDs per language), plain-String status and callable JSON default guards |
| `test_live_problem_hints.py` | Role-aware problem-hint matcher: keyword rows stay honest with the bank, the measured demo-board coverage floor (**all 20 jobs** after batch C; the five board-unreachable slugs — merge-intervals, word-frequency, ttl-lru-cache, preemptive-scheduler, streaming-median — stay honestly resume-reachable only), whole-token matching with plural fold (substring traps like "rapid" never fire), cache-family and rate-family precedence, and the resume-hint difficulty bands following the learning path's junior/mid/senior rule |
| `test_ai_guru_transaction.py` | AI Guru profile generation calls the provider with no open transaction and persists the same payload, and the evaluator enters it without re-opening the transaction its completion commit closed |
| `test_learning_path.py` | Duration parsing, video candidate scoring, daily caps, credit policy, end-to-end diagnose→retrieve→assemble→hydrate generation, and no DB transaction held across provider/network calls |
| `test_learning_path_idempotency.py` | Session idempotency runs before eligibility and the daily cap: a 0-credit student gets an existing path back (or a trashed one restored) with no charge, while a 0-credit student with no path still gets 402 |
| `test_learning_path_purge.py` | Soft-delete lifecycle on the columns: `soft_delete`/`restore` write only the row, the startup normaliser moves legacy `skill_gaps` bookkeeping (and keeps an unreadable `deleted_at` row), reads never delete, the 30-day purge keeps recent/undated rows, detail 404s a deleted path |
| `test_learning_path_regenerate.py` | A trashed path is never handed out as live: regenerating restores it in place (POST 200 `already_exists`, detail GET 200, one row, no second charge) |
| `test_learning_discovery.py` | Bundled LeetCode candidate pool (no network, per-band difficulties gating hints, paid-only and attempted problems excluded, deterministic, exact-tag match), the video sanity floor + scoring over already-fetched metadata, and the positive/negative YouTube cache with its 60-minute expiry |
| `test_learning_hardening.py` | Assembly reply hydrated/validated before persistence and debit (422 after one repair, no artefact and no charge; unparseable → 502), only retrieved `V*`/`P*` refs resolve, diagnose validation + deterministic fallback, the daily cap is re-checked inside the per-applicant lock, and a hard-purged path's stale spend cannot make regeneration free (409) |
| `test_resume_ocr_bounds.py` | OCR bounds for a 2 GiB container: five pages per document, one rendered frame at a time (`first_page`/`last_page`, closed before the next), and a two-scan semaphore under concurrent uploads |
| `test_parse_embedding_chain.py` | An accepted parse embeds exactly once (the duplicate `generate_resume_embedding_task` is not called) and a failing recommendation chain leaves the parse committed and accepted |
| `test_docs.py` | Documentation guard: dead paths, dead links, the generated API reference, wiki index coverage, retired terms — plus four tests that prove the guard itself fails on fabricated drift, validates paths inside fenced code blocks and deliberately does not resolve anchor-only links (7 tests, collected in the normal run) |
| `test_admin_perimeter.py` | Enumerates the admin router and asserts every route rejects anonymous (401), student (403) and employer (403) callers, while an admin gets past the guard |
| `test_recommendation_concurrency.py` | Per-applicant generation lock and the `(applicant_id, job_id)` uniqueness that backs it |
| `test_uploads_dedup.py` | Per-applicant resume de-duplication and the schema shim that enforces it |
| `test_ats_scorer_keys.py` | ATS scorer input keys (`responsibilities`/`description`, `url`/`link`), text-shape coercion (`_as_text` joins list-valued descriptions instead of crashing), and the market baseline |
| `test_learning_path_response.py` | Learning-path response contract (UUID `source_session_id`; the list answers `LearningPathSummary` while the four document routes keep `LearningPathResponse`) |
| `test_learning_path_list_payload.py` | List projection and paging: `skip`/`limit` bounds (422 out of range), only the fields the list page renders, payload under 10% of the detail documents, full document still served by id |
| `test_jobs_read_path.py` | Jobs read path: sync handlers (threadpool), 20-way concurrency without a pool deadlock, bounded `limit`/`skip` (422), and the `(status, created_at)` index with an unordered count |
| `test_schema_shim_convergence.py` | Schema convergence, each test on its own private engine: a fresh `create_all` database already carries the four uniqueness constraints, `ix_users_login_subject` and `ix_credit_transactions_account_created`; the retired single-column indexes (and the two composites' redundant twins) are absent and the shim drops them from an older database only where a covering index survives; the three deleted tables are gone and dropped by the shim; `ensure_schema_shims()` is idempotent and a no-op on a fresh database; and the eleven deleted settings stay deleted |

### Additional regression suites

| Suite | Protects |
|---|---|
| `test_applicant_resolution.py` | One owner for "the current user's applicant profile" |
| `test_applicant_uniqueness.py` | One applicant profile per user, and one definition of "which row is mine" |
| `test_credit_charge_landing.py` | Charges land, and the ledger records what actually happened |
| `test_credit_transaction_boundary.py` | The credit service stages; the caller owns the transaction boundary |
| `test_http_journey.py` | End-to-end HTTP coverage of the product's main journey |
| `test_import_graph.py` | Import-graph regressions for the recommendation and resume cycles |
| `test_job_visibility.py` | One predicate decides what the public may see and apply to |
| `test_jobs_sort.py` | The public job list's sort contract |
| `test_learning_module_split.py` | Behavioural guard for the learning-module split |
| `test_leetcode_client.py` | Offline GraphQL catalog client: pagination, dedupe, malformed payloads, transport errors and page cap (all HTTP mocked) |
| `test_learning_path_concurrency.py` | Idempotency uses the indexed column, and a lost insert race is free |
| `test_normalized_shape_guard.py` | Only `profile_view` may name a parsed record's section keys |
| `test_p1_dedup_owners.py` | Owners for the five duplicated behaviours de-duplicated in the remediation wave |
| `test_parse_dispatch.py` | The async parse branch: dispatch, persistence, and the upload gate |
| `test_parse_failure_state.py` | A failed parse is recorded as failed, not left in `processing` |
| `test_parse_path_parity.py` | The two parse entry points persist the same thing |
| `test_profile_view.py` | `normalized` is a contract; `profile_view` is its only reader |
| `test_remaining_routes.py` | HTTP coverage of the last eight previously unexercised routes |
| `test_role_taxonomy.py` | Roles are classified into a closed five-value whitelist; word-boundary aliases, documented precedence, `General` default, and no employer/PII text in any prompt |
| `test_session_ownership.py` | One owner for "this user's interview session" |
| `test_skills_owner.py` | `normalized["skills"]` and `personal` have one owner: `app.resume.profile_view` |
| `test_status_contract.py` | The HTTP status vocabulary, pinned route by route |
| `test_upload_failure.py` | An upload whose database write fails does not report success |
| `test_upload_storage_layout.py` | The applicant storage layout has one owner, and the profile serves live confidences |

### Excluded and non-suite files

| File | Why |
|---|---|
| `test_api.py` | Live OpenCode key smoke test: one request to the provider. Excluded from the run because it needs network and quota |
| `probe_smtp_password_reset.py` | Interactive SMTP probe script; collects zero tests and must be run by hand |

## Backend test configuration

`backend/pytest.ini` is the single place the run is configured:

- `testpaths = tests`, `addopts = -ra --strict-markers` — an unregistered marker fails the run instead
  of being silently ignored (that is how `@pytest.mark.integration` used to pass unnoticed).
- `asyncio_mode = strict` with a function-scoped default loop, so an `async def` test without the
  marker is an error rather than a skip.
- `filterwarnings` **errors** on our own deprecated APIs (pydantic class `Config`, FastAPI
  `on_event`, and Python 3.12's `datetime.utcfromtimestamp()`), so they cannot come back; it
  ignores SQLAlchemy's third-party bulk-DELETE `SAWarning`.
- A full run reports **0 warnings** (it reported ~3,810 before this file existed).

## End-to-end smoke

`cd frontend; npm run test:e2e` runs `e2e/login.spec.js` through Playwright against
`E2E_BASE_URL` (default `http://127.0.0.1:3000`). It asserts the login form renders and self-skips
when no server is reachable, so it is safe in a bare checkout. It is **not** part of `npm test`.
CI and the Cloud Run release start `vite preview` on port 4173 and treat any skipped, unexpected,
or zero-test E2E run as a failure.
## Frontend audits (not part of `npm test`)

Two auditors exist because a full test suite can be green while the UI reports the same incident twice or
reports nothing at all:

| Command | What it checks | Output |
|---|---|---|
| `npm run audit:feedback` | Static scan of `src/**/*.{js,jsx}` for `double-report` (one catch that both toasts and sets an inline error), `duplicate-toast` (same literal twice in one function), `silent-catch` (console-only catch — review list), `dead-error-state` (a `useState` setter whose value is never read). | Table + totals, always exits 0 |
| `npm run audit:failures` | Boots Vite on `:3993`, loads every route under three scenarios — all `/api/` returning 500, all connections aborted, and all `/api/` returning 401 (token expiry) — and reports duplicate message count, inline alert presence, toast, empty-state-while-failing, blank render, page errors, and (for 401) whether the app redirected to `/login`. Needs Playwright Chromium; refuses to start if `:3993` is busy. | Markdown table + severity summary |

`src/test/uiFeedback.test.js` is part of `npm test` and fails the build on any un-allowlisted
`double-report`, `dead-error-state` or `silent-catch` finding, so the class cannot silently return.
A catch that is deliberately console-only must say why in place:

```js
} catch (err) { // silent-ok: best-effort teardown, nothing user-visible
```

The auditor counts an unmarked console-only catch as a finding. The 17 marked catches in
application source are cleanup (media readers, streams), local-storage fallbacks, or optional
enrichment whose absence does not change what the page claims.

## Frontend suites

`npm test` is `vitest run --config vitest.config.mjs`: jsdom, `globals: true`, setup file
`frontend/src/test/setup.js`, and `include: ['src/**/*.test.jsx', 'src/**/*.test.js']`. Tests
sit next to the code they cover. The `@` alias to `src/` exists in this config only —
application code uses relative imports.

Last measured 2026-12-18: **123 files, 1167 tests**, exit 0, on this dev host with
`npm test` running solo. The count includes the browser-QA fix waves and the PR #128-#177
feature/regression suites; re-measure before quoting a number. Wall-clock time varied with machine load (the run is parallelised with
`maxWorkers: 2`), so no fixed duration is promised; run the backend and frontend gates
sequentially on this host. The 30-second `testTimeout`/`hookTimeout` in
`frontend/vitest.config.mjs` is deliberate headroom for a loaded run. Counts and timing both
move as coverage is added and as the machine is loaded — re-run `npm test` to confirm rather
than quoting the last number. Coverage is shared utilities (`api.test.js` pins the axios instance: bearer
header, FormData content type, 401 redirect; `apiError.test.js` pins the one-string error contract;
`logout.test.js` pins that logout clears memory, session mirror and header; `queries.test.js` pins
the shared reads' normalisation and the one-entry/one-request behaviour of `useCachedQuery`) and every routed
surface — login, register, forgot/reset password, email verification, dashboard, jobs + job details,
applications, credits + transactions + upgrade, resume results, learning paths, learning path,
profile, admin users/jobs/dashboard, interview pages, AI Guru — plus the components
and hooks that drive them (`Modal`/`ConfirmDialog`, toast, the live interview
workspace (`useLiveInterview`, sequential debrief polling in `Evaluating`),
`useRecommendations`, `Tooltip`, `Disclosure`, `Drawer`, `RadioCardGroup`, `usePopover`, `CoverLetterComposer`, `Toast`). Accessibility and policy guardrails live in `src/test/eslintHeadingGuardrails.test.js`, `src/test/eslintContrastGuardrails.test.js` (including deprecated `flex-shrink`/`flex-grow` bans), `src/test/a11yPrimitivesAdoption.test.jsx` and `src/test/uiFeedback.test.js`. `src/shared/hooks/useDialog.test.jsx` reproduces the
StrictMode teardown race with a queued `close` event: the dialog stays open after the stale event
and a genuine Esc/backdrop dismissal still reaches the owner. `src/test/applicationReadOwner.test.js` is the static
guard that keeps `GET /api/student/applications/jobs` to its one owner,
`src/shared/api/streamNamedSse.test.js` pins the SSE transport (named-event parsing, heartbeat skipping,
401 refresh-once/session-end handling, and non-OK error detail propagation), `src/test/a11yControls.test.jsx` is the guard for
the controls a screen reader could not reach — the auth outcome banners, the password-visibility
toggle names, the interview controls and the learning-path actions — and
`src/test/shellChunk.test.js` is the static guard that keeps animation in CSS: it fails if any
source file imports `framer-motion`, if `package.json` declares it again, or if the `.app-reveal`
utility loses its `prefers-reduced-motion` opt-out.

`npm run lint` is part of the same gate and runs with `--max-warnings 0`. It enforces
`no-unused-vars`, `no-undef`, `react/jsx-no-undef` and `react-hooks/exhaustive-deps` as errors (plus
the `no-restricted-syntax` surface ban, including heading/typography guards and deprecated
Tailwind flex utilities). Targeted suppressions remaining in application `src/` are limited to
three `react-hooks/exhaustive-deps`, three documented modal-content `no-restricted-syntax`
(`h3` under `Modal`'s `h2`), and one `no-cond-assign` in `markdownLite.js`; new hook omissions or
rule bypasses should be fixed or carry an inline `-- <reason>` rather than adding broad disables.

Browser smoke (`npm run test:e2e`) runs `frontend/e2e/` through Playwright against an
already-running app: `E2E_BASE_URL` overrides the default `http://127.0.0.1:3000`, and each
spec skips itself when nothing is listening, so it is safe on a clean machine. CI and the Cloud
Run release run it against `vite preview` and fail on skipped/unexpected/zero tests, alongside
the static `audit:feedback` and browser `audit:failures` gates (both use the same `playwright`
dependency).

## Mocking and fixtures

**Backend.** `backend/tests/conftest.py` is a docstring and nothing else — it creates no
fixtures. The database the suites use comes from the application package:

- With `CI_SKIP_DB_VALIDATION` truthy, `backend/app/db/helpers.py` builds
  `sqlite:///:memory:` with `StaticPool` and `check_same_thread=False`, creates every table
  from the models once, and binds `SessionLocal` to it. That one database is shared by every
  suite in the process, so rows written by one test are visible to the next; suites that need
  isolation build their own engine (see `backend/tests/test_reco_calib.py`).
- `backend/app/config.py` reads the same flag to skip the Postgres DSN validation, so importing
  the package needs no credentials.
- HTTP suites construct `TestClient(app)` without a `with` block, which means the startup
  handler never runs: no environment validation, no schema creation. They override the
  dependencies instead — `app.dependency_overrides[get_db]` and, where needed,
  `get_current_user` (see `backend/tests/test_security_perimeter.py`).
  **This is not a shortcut, it is a requirement.** Using `with TestClient(app)` runs startup in
  the shared pytest process, which mutates process-wide state — it opened the DB-backed
  `opencode` AI circuit breaker and made 15 later `test_llm_router.py` /
  `test_model_agnostic_swap.py` tests fail with "circuit breaker is OPEN". If a suite genuinely
  needs startup, it must restore that state afterwards.
- LLM calls are patched at the provider function with `unittest.mock`, or replaced by recorded
  payloads (`backend/tests/test_live_interview_flow.py`). Only the live suites reach a
  network service.

**Frontend.** `frontend/src/test/setup.js` loads the jest-dom matchers, unmounts React trees
after each test, and stubs `matchMedia`, `ResizeObserver`, `IntersectionObserver` and
`scrollIntoView`.

The rule for feature tests is to mock the HTTP boundary, not component internals:
`vi.mock('../../../shared/api/api', () => ({ default: { get: vi.fn(), post: vi.fn() } }))`,
then assert the endpoint, method and body the user action produced. The relative path must
match the test file's depth. Forty files mock `shared/api/api`; assertions are on rendered
state and on the mocked calls.

## Adding a test

**Backend.**

1. Create `backend/tests/test_<area>.py`. No registration step exists; collection is by
   filename.
2. Import the package the way the neighbouring files do:
   `sys.path.insert(0, str(Path(__file__).resolve().parents[1]))`.
3. Pick the lightest harness that proves the behaviour: a plain function for unit logic; a
   `SessionLocal()` session (the stub) for service logic; `TestClient(app)` with a `get_db`
   override for an HTTP contract.
4. Run it under the two variables:

   ```powershell
   cd backend
   $env:CI_SKIP_DB_VALIDATION="true"; $env:SECRET_KEY="test_secret_key_at_least_32_characters_long_for_signing_jwt"
   pytest tests/test_<area>.py -q
   ```

**Frontend.**

1. Add `Foo.test.jsx` next to `Foo.jsx`, under `src/`, so the include pattern matches.
2. `vi.mock` the shared API module relative to the test file, render with
   `@testing-library/react`, and query by role or visible text rather than by class.
3. Run `npm test` (or `npm run test:watch` while iterating); the new file is picked up with no
   configuration change.

## Pitfalls

- **`test_api.py` is not part of the gate.** It calls the OpenCode API with your key and skips
  when `OPENCODE_API_KEY` is unset. Keep `--ignore=tests/test_api.py`.
- **The probes are not tests.** Files named `probe_*.py` are outside pytest's default pattern;
  running `pytest tests/` collects nothing from them.
- **Forgetting `CI_SKIP_DB_VALIDATION` is not harmless.** Without it the DB-backed suites use
  whatever the environment configures — with `DB_BACKEND=sqlite` that is the SQLite file you
  develop against, and the suites write to it.
- **`GEMINI_MOCK_MODE` proves nothing.** No application module reads it, so a green run with
  it set says nothing about LLM behaviour; the provider boundary is mocked in code.
- **Shared state is real.** The in-memory stub lives for the whole process, so test order can
  matter. If a new suite fails only in the full run, suspect leftover rows before the code.
- **Documentation is part of the run.** `test_docs.py` fails when a page under `docs/` is not
  linked from `docs/README.md`, when a backticked path does not exist, or when
  `docs/reference/api.md` no longer matches the routers.
- **Run the gate locally too.** GitHub Actions (`.github/workflows/ci.yml`) runs `repo-hygiene`,
  pytest, ESLint, Vitest, the Vite build, and both container health checks on pull requests and
  pushes to `master`. Local hooks in `.pre-commit-config.yaml` are opt-in per clone
  (`pre-commit install`, or run on demand with `pre-commit run --all-files`) — run the commands
  locally before pushing.
