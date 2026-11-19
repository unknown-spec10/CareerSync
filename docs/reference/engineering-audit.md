# Engineering health audit

> Maintainability, modularity, simplicity and quality of the codebase, measured rather than
> asserted. Conducted 2026-11-19 against the working tree (which carries uncommitted work).
> Source of truth: the code, [`code_health.py`](../../backend/scripts/code_health.py), and the
> commands quoted in each section.

## How this was done

Two things in parallel, then a reconciliation pass where every P0 and every claim marked
"verified" below was re-read in the source by hand.

1. **Deterministic metrics** — [`code_health.py`](../../backend/scripts/code_health.py) parses
   the tree with `ast` and reports size, approximate McCabe complexity, nesting depth,
   error-handling smells, import cycles, layering edges, clone windows, settings with no
   readers, module-level test coverage, and frontend→backend route matching. It is
   dependency-free and re-runnable; thresholds are stated in the module.
2. **Five independent reviews**, one per lens (architecture, code quality, data/config,
   frontend, tests/docs), each required to cite `path:line` and to distinguish defects from
   judgement calls.

**What this audit cannot see.** It is static. Nothing here is a profile: no cold-start number,
no query plan, no allocation trace. "N+1" means a loop that issues a query, not a measured
latency. The working tree also contains uncommitted frontend work, so line numbers are a
snapshot and counts move.

## Scorecard

| Metric | Value |
|---|---|| Backend size | 91 files, 20,257 lines (15,631 code), 647 functions |
| Median / largest module | 187 lines / `backend/app/learning/generator.py` at 882 |
| Functions > 60 lines | 69 (12 over 120) |
| Functions with complexity ≥ 15 | 60 (max 54: `interview/generator.py::generate_questions`) |
| Functions nested > 4 deep | 19 |
| Silent `except …: pass/continue` | 18 in 14 files |
| Functions missing some type hints | 153 |
| `# type: ignore` / `pyright:` suppressions | 51 / 14 (11 files disable 3 rules file-wide) |
| Import cycles | 2 |
| Domain → HTTP imports | 0 by grep, but `interview/` ships its own routers, so HTTP lives *inside* a domain package |
| Duplicate 6-line windows | 140, concentrated in `interview/common.py` + `interview/evaluator.py` |
| Settings fields read nowhere | 11 (all advertised in `.env.example`; 3 deployed to Cloud Run) |
| App modules referenced by tests | 71 / 91 |
| HTTP routes exercised by tests | 56 / 75 |
| Frontend | 73 non-test files, ~23.7k lines, 39 test files |
| Frontend API contract | 91 axios calls + 6 non-axios endpoints; **0** unmatched routes |
| ESLint | 0 errors, 0 warnings (116 files, `--max-warnings 0`) |
| Test suites run standalone | 40 / 40 green — no order dependence today |

### Outcome after the remediation passes

Re-measured with the same script on 2026-11-19, after Phases 0 and 1 and the P2 backlog:

| Metric | Before | After |
|---|---|---|
| Functions > 120 lines | 12 | **11** |
| Functions with complexity ≥ 15 | 60 | **51** |
| Functions nested > 4 deep | 19 | **16** |
| Silent `except …: pass/continue` | 18 | **13** |
| Import cycles | 2 | **1** (the documented lazy legacy edge only) |
| Duplicate 6-line windows | 140 | **93** |
| Settings fields read nowhere | 11 | **1** (`SEMANTIC_SIMILARITY_THRESHOLD`, read only by a manual probe) |
| App modules referenced by tests | 71 / 91 | **81 / 98** |
| Largest module | `learning/generator.py` at 882 | `resume/extractors.py` at **729** (`learning/generator.py` now 401) |
| Backend tests passing | 348 | **569** (0 warnings) |
| Frontend tests passing | 152 / 26 files | **332 / 47 files** |

The line-count and complexity totals barely moved on purpose: Phase 1 moved code between
modules, deleted the duplicated copies, and added tests — it was not a rewrite. The two numbers
that matter most are the cycles (2 → 1) and the dead settings (11 → 1).

## Verdict

The **functional core is in good shape**: the offline parser is genuinely offline, credit
spends are atomic conditional updates, ownership is enforced through one helper, the job
visibility predicate is centralised, and the documentation has a mechanical guard. That is
more discipline than most demo codebases carry.

The weakness is not inside modules, it is **between** them. Four implicit contracts — the
parsed-resume dict, "the current applicant", "this user's interview session", "the candidate's
weak skills" — are re-implemented 2 to 14 times each, in slightly different shapes. That is
where every real defect in this audit comes from: a predicate rewritten without its expiry
half, a member lookup that picks "newest" in one file and "oldest" in another, a credit charge
implemented three ways with two of them swallowing failure.

And the routers do domain work. There is no upload-lifecycle module, so `upload_resume` is 258
lines owning validation, storage, de-duplication, applicant upsert, credit-account bootstrap and
parse dispatch — which is why it contains the one place where a failed write returns HTTP 200.

**Six defects damage correctness or data.** Two of them destroy or leak other users' rows.
Those are the only things in this report that must be fixed before any feature work.

**Status: all six are fixed**, each with a regression test, and the suite is green
(374 passed, 1 skipped). The defect descriptions below are kept as written — they are the
record of what was wrong — with the fixing test named in each row.

---

## P0 — correctness and data integrity

| # | Defect | Evidence | Impact | Fix size |
|---|---|---|---|---|
| **P0-1** | `GET /api/interview/skill-gap-analysis/{session_id}` **ends the interview it reads** | `backend/app/interview/streaming.py:303-326` calls `build_full_results`, which sets `session.status='completed'` and commits (`backend/app/interview/service.py:332-335`) | Opening gap analysis mid-session makes `POST /answer` return 400 "Session is completed" and drops it from the active session. A read model is the only state transition. | ✅ Fixed — pinned by `backend/tests/test_interview_completion_state.py` |
| **P0-2** | Deleting an employer account **destroys other users' data** | `User.employer` and `Employer.jobs` both cascade `all, delete-orphan` (`backend/app/db/core.py:50,128`); `admin_delete_user` only guards `IntegrityError` (`backend/app/routers/admin.py:248-294`) while its docstring promises a 409 | One admin click deletes the employer's jobs, then every applicant's `job_applications` and `job_recommendations` for those jobs — cross-tenant, silent. The DB-level `ON DELETE SET NULL` never applies because the ORM deletes children explicitly. | ✅ Fixed — pinned by `backend/tests/test_admin_delete_cascade.py` |
| **P0-3** | Expired jobs stay visible and applicable | `backend/app/routers/jobs.py:147-148` checks only `status != 'approved'`; `backend/app/routers/applications.py:43` filters `Job.status == 'approved'` and drops the expiry half of `active_job_criteria` | Two of the 75 routes bypass the predicate the docs call non-negotiable. A user can read and apply to a job that is hidden from the list. `active_job_criteria` exists precisely to prevent this (`backend/app/db/helpers.py:182-192`). | ✅ Fixed — pinned by `backend/tests/test_job_visibility.py` |
| **P0-4** | A failed database write is reported as **HTTP 200 `"ok"`** | `backend/app/routers/resume.py:288-301` — `db.rollback()` then `return JSONResponse({"status": "ok", "applicant_id": …})` with a `warning` field | The client receives an `applicant_id` that has no `applicants` row and no `uploads` row; every later call 404s or silently creates a second applicant. The file is already in object storage. | ✅ Fixed — pinned by `backend/tests/test_upload_failure.py` |
| **P0-5** | Credit charges are **swallowed**, and the ledger does not reconcile | `backend/app/interview/sessions.py:204-216` and `backend/app/learning/generator.py:843-854` catch `Exception` around `spend_credits` and continue; only `backend/app/routers/recommendations.py:288-301` refunds correctly. Demo data: one account shows `current_credits=120`, `total_earned=300`, but `sum(credit_transactions.amount)=230`; refills are logged at their nominal 60 rather than the applied delta (`backend/app/core/credit_service.py:94-113`) | Work is delivered free whenever the atomic spend loses a race or hits `SQLITE_BUSY`. The audit trail overstates refills, so every admin aggregate is wrong by construction. | ✅ Fixed — pinned by `backend/tests/test_credit_charge_landing.py` and `test_interview_charge_gate.py` |
| **P0-6** | A failed parse leaves the record `processing` **forever** | `backend/app/embedding_tasks.py:23-162` is `try/finally` with **no** `except`; the placeholder committed at `:55` is never moved to `failed`, although `PARSE_STATUS_FAILED` exists (`backend/app/config.py:293`) | Any exception in the parse path (OCR, PDF, DB) is a user-visible stuck state with no recovery, indistinguishable from a slow parse. | ✅ Fixed — pinned by `backend/tests/test_parse_failure_state.py` |

Additionally, `POST /api/credits/downgrade` wrote `transaction_type='charge'` (`backend/app/routers/credits.py`), which is **not in the enum** (`backend/app/db/credits.py`) — SQLite stored it, but the parent Postgres deployment would have raised `invalid input value for enum` on every downgrade. Fixed with P0-5: it now writes `spend` with a negative amount and `activity_type='admin_adjustment'`.

---

## P1 — maintainability and modularity

**Status: P1 is closed, verified twice by adversarial review.** Both review rounds found real
gaps (a duplicated skills contract, a second import cycle, a second spend path, an auth-boundary
hole in the frontend cache, eight fresh lint suppressions); each was fixed rather than waived,
and the second round's P1 findings are gone. What the closure pass changed beyond the items below:
`profile_view` now owns *all* of the parsed shape (a guard test fails if a hand unwrap reappears),
`get_db` has one definition, no compatibility shims remain (`engine.py`,
`recommendation_service.py`, `public_avatar_url`, the `Robust…` class and every re-export are
deleted), the two dead columns are gone, and every session-end path clears both frontend caches.

**Deliberately still open, none of them glue:** `_upsert_applicant` is 83 lines (decomposition,
not a seam); the models are unannotated `Column(...)`, so attribute assignment needs a file-level
`reportAttributeAccessIssue` header — the established convention in 13 files, but the real fix is
a `Mapped[...]` migration; and the audit's P2/P3 list below is untouched. The rows below keep the original finding text as the
record of what was wrong.

### The four implicit contracts

| # | Contract | Evidence | Consequence |
|---|---|---|---|
| **P1-1** ✅ | The parsed-resume `normalized` dict was an untyped cross-package contract, and four readers asked for keys the parser never writes. **Fixed:** `backend/app/resume/profile_view.py` owns the shape (`skills`, `target_role`, `years_experience`, `experience_level`, `summary_fields`), all four consumers use it, and `build_session_context` no longer reads `work_experience`/`projects[].title`. Every candidate used to be scored `"junior"`; the tests pin the bands and the fallbacks. | Writer `backend/app/resume/rule_parser.py:174-186`; readers ask for `target_role` / `total_experience` (`backend/app/learning/generator.py:717-719`), `experience_years` / `desired_role` (`backend/app/interview/generator.py:29-30`), and repeat the same block in `backend/app/interview/streaming.py:340-342` and `candidate_intelligence.py:41-44` | **Every candidate is scored `"junior"`** regardless of resume, which drives question depth, study-plan difficulty and gap framing. Five consumers, each guessing a spelling. |
| **P1-2** ✅ | "The current user's applicant" was resolved 14 ways: newest-first in 6 places, arbitrary `first()` in 8. **Fixed:** `latest_applicant_for_user()` in `backend/app/db/helpers.py` is now the only resolver, and `uq_applicants_user_id` (partial unique index) prevents a second row. | Newest: `backend/app/routers/profile.py:48,169,262,325`, `credits.py:58,85`. Arbitrary: `credits.py:133,190`, `profile.py:350,384`, `resume.py:90`, `interview/common.py:88`, `auth/session.py:240` | A user with two applicant rows sees profile data from one and credit data from the other. Reachable: `resume.py:90-95` checks-then-inserts, so two concurrent first uploads could create two rows. The partial unique index declared on `Applicant` now prevents that. |
| **P1-3** ✅ | "This user's interview session" was looked up in five places with three authorisation behaviours. **Fixed:** `get_owned_session()` in `backend/app/interview/common.py` is the only lookup (404 before 403, `required=False` only for absence). One variant silently accepted another user's session; it now 403s. (Note: the four `LearningPath` lookups in `backend/app/learning/router.py` are a different table and were correctly left alone — the original finding listed them in error.) | 404-then-403 at `backend/app/interview/sessions.py:370-374,423-427,616-620`; **silently no-op** at `:497-498`; filter-only 404 at `streaming.py:200-205` and `learning/router.py:75` | The 404-before-403 ordering and the "not yours" message are an authorisation invariant; one variant reported success for someone else's session. |
| **P1-4** | Two implementations of "parse the resume and persist it", with different side effects | `backend/app/embedding_tasks.py:23-160` (placeholder, `human_reviews`, embedding chain) vs `backend/app/routers/resume.py:306-445` (no placeholder, no review row, recommendations as a `BackgroundTask` that cannot survive a response) | The same parse leaves different rows depending on `?sync=true`; the production-shaped path is the one with **zero** test references. |

### Duplicated mechanisms worth deleting

| # | Duplicate | Evidence | Fix |
|---|---|---|---|
| **P1-5** ✅ | The async-generator→thread bridge was copy-pasted verbatim, and the *unused* copy was the documented one. **Fixed:** the `backend/app/interview/common.py` copy is deleted; only the `evaluator.py` definition the streaming endpoints use remains. | `backend/app/interview/common.py:162-187` vs `backend/app/interview/evaluator.py:254-279` (byte-identical; 26 lines); streaming endpoints use the local copy | Deleted — highest value-per-line in the tree. |
| **P1-6** | Cooldown policy and bypass charging implemented twice inside one router, response shaping a third time | `backend/app/routers/recommendations.py:108-125` (GET) and `:218-236` (POST); refund only on the POST path | One `cooldown_state()` helper. |
| **P1-7** | The check→spend→refund invariant has no owner, so each caller invents it | Three call sites, three behaviours (P0-5) | `charge_after_success()` in `backend/app/core/credit_service.py`. |
| **P1-8** | Email senders are three copies of the same credential-check + MIME + try/log/False | `backend/app/email_verification.py:50-125,128-182,185-247` | One `_send(subject, html)`; only the HTML differs. |
| **P1-9** | Avatar key/path resolution is duplicated and contradicts the media proxy | `backend/app/routers/auth/session.py:309-321` vs `:362-377` vs `backend/app/routers/media.py:41-49`; the local-mode split on `"static/"` never matches, so old avatars are never deleted | One helper. |

### Structure

| # | Finding | Evidence | Judgement |
|---|---|---|---|
| **P1-10** | `backend/app/learning/generator.py` (882 lines) is four programs in one file | LeetCode client `:41-169`; YouTube client + cache `:171-525`; prompt/JSON repair `:201-249,527-632`; orchestration `:634-882` | Split the first three into learning/discovery.py and learning/prompts.py (proposed); **leave the orchestration tail alone** — it is one linear transaction and reads top-to-bottom. |
| **P1-11** | `backend/app/routers/resume.py` (497) owns a lifecycle that has no domain module | `:44-301` validation + storage + dedupe + upsert + credit bootstrap + dispatch; the credit bootstrap hardcodes `60`/`7` instead of `CREDIT_CONFIG`, and omits the `CreditUsageStats` row that `CreditService.get_or_create_account` creates | Extract `resume/uploads.py::store_upload(...)`; until then the two account creators will keep diverging. |
| **P1-12** | The HTTP layer is flat, not layered — routers do policy | Cooldown, bypass refund, visibility, credit bootstrap, abandon-suspension, weak-skill aggregation all live in `backend/app/routers/`; `build_full_results` (a read model) commits | Do **not** restructure. Centralise the three rules already duplicated (weak skills, cooldown, visibility) and leave demo-scale routers doing their own SQL. |
| **P1-13** | `learning/` imports `interview/` privates; `recommendation/` reads the interview table | `backend/app/learning/router.py:18` imports `_get_applicant, get_db`; `backend/app/interview/common.py:88`; `backend/app/recommendation/ranking.py:54-69` queries `InterviewSession` | Move `get_db` + `_get_applicant` to a neutral module; the table read is tolerable. |
| **P1-14** | Import cycle 1 exists only because of a lazy legacy shim, but hides a real wrong-direction dependency | `ranking.py:254` lazy `from .service import`; meanwhile stage 3 (`reranking.py:342`) calls a **write** routine that lives in stage 2 (`ranking.retry_null_explanations`) | Move the persistence-repair function into recommendation/persistence.py (proposed). |
| **P1-15** | Import cycle 2 (`file_type_router` ⇄ `ingest`) | `backend/app/resume/file_type_router.py` / `backend/app/resume/ingest.py` | Low risk; extract the shared detection constants. |
| **P1-16** | Eager package `__init__`s put the whole ML stack behind any leaf import | `backend/app/recommendation/__init__.py:2` pulls sklearn + onnxruntime via `.service`; same shape in `interview/`, `learning/` | Empty the three files; nothing in `app/` uses package attributes. Directly reduces the import cost measured at 3.6–7.6 s. |

### Configuration and schema honesty

| # | Finding | Evidence |
|---|---|---|
| **P1-17** | **11 settings are read nowhere** but advertised everywhere: 11 `.env.example` prompts, 3 pushed into the deployed Cloud Run env by `deploy/cloudrun/deploy.sh`, and `backend/app/config.py:262-264` calls five of them "env-tunable thresholds" | `SEMANTIC_MATCHING_ENABLED` is the worst: an operator can "disable semantic matching" and get an identical run. `backend/app/core/semantic_matching.py` enables itself from ONNX availability. |
| **P1-18** | `ensure_schema_shims()` is a **silent, destructive, unlogged** pseudo-migration | `backend/app/db/helpers.py:150-179`: eight statements, each in its own transaction, each failure swallowed, and the module imports no `logging`. It runs `DELETE` and `DROP TABLE` on **every boot**. A failed `CREATE UNIQUE INDEX` is indistinguishable from success — including the index added to stop duplicate recommendations. |
| **P1-19** | The models do not express the uniqueness the app depends on | Measured on a fresh in-memory DB: after `create_all` there is no unique index on `uploads` or `job_recommendations`; only the shim adds them. So a database built by `backend/scripts/init_db.py` or the test stub is weaker than the one the app runs on — and the concurrency tests call the shim explicitly to compensate. |
| **P1-20** | A declared index is missing from the shipped database | `User.login_subject` declares `index=True` (`backend/app/db/core.py:36`) but `backend/data/demo.db` has no `ix_users_login_subject`; every Google login filters on it (`backend/app/routers/auth/oauth.py:159`). `ALTER TABLE` cannot add an index, and the shim forgot it. |
| **P1-21** ✅ | The test safety net missed the product's main journey and the async parse branch | 19 of 75 routes were never called by a test, including `POST /api/auth/login`, `GET /api/jobs`, `GET /api/job/{id}`, all five credit routes, the student read path, and `/health` + `/health/deep`. `dispatch_parse_task` / `parse_resume_task` have no test, and their only call site swallows every exception. |
| **P1-22** | The docs guard can be neutered and its own test still passes | `backend/tests/test_docs.py:68-80` asserts `_candidate_paths`/`collect_routes` behaviour, never that `check()` *reports* a fabricated problem. It also cannot see unbackticked paths, fenced blocks, anchors, or prose numbers — and stale numbers are already in `docs/reference/status.md`. |

### Frontend

| # | Finding | Evidence |
|---|---|---|
| **P1-23** | `frontend/src/features/profile/pages/StudentProfile.jsx` is five screens in one file: 1,396 lines, 30 `useState`, 5 `useEffect`, 14 call sites, an inline 60-second poll loop, and two `exhaustive-deps` suppressions it needs in order to work | `:142,175,203,305,338` |
| **P1-24** | No server-state cache, so the same endpoint has 3–6 independent owners and a write invalidates nothing | `/api/student/profile` in 6 files; `/api/credits/balance` in 5. Spending credits on the upgrade page leaves the header wallet stale for up to 30 s (`backend`-independent: `frontend/src/shared/components/DashboardLayout.jsx:137`). 23 inline loaders, 27 distinct loading/error flag names. |
| **P1-25** | The two exit confirmations in the interview flow hand-roll modals and lose every accessibility guarantee | `frontend/src/features/interview/pages/InterviewSessionPage.jsx:829,869` — no `role=dialog`, focus trap, Esc, or focus return, while the other 30 overlays use `Modal`/`ConfirmDialog` |
| **P1-26** | A tested component was deleted and inlined into a 633-line page, taking its test with it | `ApplicationTracker.jsx` (−177) + its test (−85) folded into `frontend/src/features/applications/pages/MyApplicationsPage.jsx` |

---

## P2 — polish and drift

| Area | Item |
|---|---|
| Error handling | ~~18 silent excepts; `aggregator.py` swallowed a CGPA parse error and returned **0.8 instead of 0.5**; fallbacks logged no traceback~~ — **fixed**: the error path scores the honest 0.5, the `except` is narrowed to `(AttributeError, TypeError, ValueError)` with a warning, every remaining silent except was classified (log-and-default or narrowed-and-raise), and defect-path fallbacks carry `exc_info` |
| Error handling | ~~HTTP status vocabulary inconsistent~~ — **fixed** to the `AGENTS.md` contract (401 auth, 402 credits, 403 ownership, 404 missing, 409 state): apply missing-profile 400→404 and duplicate 400→409, status PATCH missing 403→404 and illegal transition 400→409, learning-path not-completed 400→409 and credits/usage 400→402, unknown session 400→404. Pinned by a table-driven `tests/test_status_contract.py` |
| Error handling | ~~`VALID_JOB_STATUS_TRANSITIONS` has zero readers~~ — **fixed**: the constant is deleted; the inline matrix in `profile.py` is the only rule and is the one the tests pin |
| Types | 11 router files disable `reportAttributeAccessIssue` file-wide — the exact check that would have caught the historical ATS `NameError`; 37 of 49 inline ignores are ORM descriptor noise |
| Tunables | `0.60` weak-skill threshold hardcoded in 3 places beside a config constant used by a 4th; premium 300/60, video heuristics 50000 views / 600–3600 s / 730 days are config-free; default credits `60`/`7` hardcoded in `resume.py` |
| Data | ~~`job_recommendations` carries two generations of four columns~~ — **fixed**: `scoring_breakdown` and the fallback that bridged it are gone; `score_breakdown`/`explain`/`explanation` remain (all live). `LLMParsedRecord.field_confidences` (never written) is gone too; the API serves `per_section_confidence` |
| Data | ~~`job_metadata` is never written but `sort=popular` orders by it; `is_saved` read but never written~~ — **fixed**: `popular` is gone from the backend whitelist and the frontend control (`recent` is the default, unknown values fall back), and the always-false `is_saved` key is removed from the recommendations response. `field_confidences` was removed earlier |
| Data | ~~Three interview tables have no reader or writer~~ — **fixed**: `interview_schedules`, `interview_feedbacks` and `skill_assessments` are deleted from the models, their exports and the `Applicant` relationship, and the shim drops them (child first), verified by a schema diff (29 → 26 tables, 0 differences on the shared ones). ~~`learning_paths.source_session_id` written and never read~~ — **fixed**: idempotency filters the column, a unique index backs it, and a losing concurrent insert returns the winner's path without charging (test asserts 1 row, 1 spend) |
| Data | ~~Two real N+1s~~ — **fixed** with `contains_eager` and a `GROUP BY`; measured with a SQL event listener, the growth block is 3 statements flat and the history block 4, both independent of row count |
| Data | ~~LLM calls run inside an open transaction~~ — **fixed in the evaluator**: fields are captured, the transaction commits before the provider call, and the write happens in a short transaction afterwards (a test asserts `in_transaction() is False` inside the provider). **Also fixed**: `CreditService` now flushes and each caller commits, so a spend composes with the writes around it (a test proves a failing write after a spend rolls it back) |
| Frontend | ~~Three badge systems, two empty-state systems, two hand-maintained path→title maps; 84 of 164 buttons lack `type`; 30 labels lack `htmlFor`~~ — **partly fixed**: the two path→title maps are merged into `shared/utils/routeTitles.js`, 78 buttons gained `type` (with a source-scan test that fails on the next untyped one), and 22 labels are associated. **Open**: badge/empty-state consolidation — the four systems differ in markup and status vocabulary, so this needs a `StatusBadge`/`EmptyState` design rather than a merge |
| Frontend | 6 network endpoints bypass the axios client (3 SSE `fetch`, 1 `sendBeacon`, OAuth redirect, preview token) — invisible to the drift analyzer, so its "0 unmatched" is true for 91 of 97 calls |
| Frontend | ~~`playwright` is a devDependency with no config or specs~~ — **fixed**: it is load-bearing for the UI-audit scripts, so it stays, with a `playwright.config.js`, an `e2e/login.spec.js` that self-skips without a server, and an `npm run test:e2e` script documented in the testing page |
| Tests | ~~~2,170 of 2,188 warnings are `datetime.utcnow()`; 13 pydantic `Config` and 3 `on_event` warnings~~ — **fixed**: `backend/pytest.ini` now exists (`--strict-markers`, asyncio scope, `filterwarnings` that errors on the two one-file deprecations), the schemas use `model_config = ConfigDict(...)`, `main.py` uses `lifespan`, and a full run reports **0 warnings**. **Open**: 119 `utcnow()` call sites, ignored with a named follow-up |
| Tests | No pytest configuration file: no `filterwarnings`, no registered `integration` marker, no default ignore for `test_api.py`, no loop scope, no coverage |
| Tests | `backend/tests/conftest.py` is 5 lines of docstring; 46 fixture definitions, seven divergent `env` fixtures, two duplicated limiter-reset fixtures |
| Tests | `test_recommendation_concurrency.py:33-56` asserts a private lock directly, so it still passes if the lock is removed from the route |
| Hygiene | Three build logs committed at the repo root (105 KB); `backend/data/Deep Podder.pdf` (586 KB) in the data dir |
| Docs | Two pages lack a `Source of truth:` line; architecture pages restate configuration defaults that `docs/operations/configuration.md` owns; measured counts in prose drift (this audit found `docs/reference/status.md` disagreeing with itself) |

---

## What the code does well

Worth stating so it is not refactored away:

- **Credits are atomic where it counts** — conditional `UPDATE`, `InsufficientCreditsError` on a lost race, refunds on the recommendation-bypass path, asserted end to end.
- **One ownership helper** (`authorize_applicant_access`) and one job-visibility helper; the problems above are the *unauthorised* exceptions to them, not their absence.
- **The parser is genuinely offline** — no provider key, no network, and a golden test that would notice.
- **No SQL injection**: zero f-strings or concatenation reaching `text()`/`execute()`.
- **No blocking LLM calls on the event loop**: every `llm_router` call site is inside a sync function, bridged with `run_in_executor`/`to_thread`.
- **Pagination is clamped** (20 default, 100 max) on the list endpoints, including admin.
- **The frontend API contract matches the backend** — 0 unmatched of 91 checked routes.
- **Lint is clean** at `--max-warnings 0`, and **40/40 backend suites pass standalone**, so the suite is not order-fragile today.
- **The docs guard works** for what it covers; it caught three of this audit's own stale references.

## Remediation plan

Ordered by value per hour, not by severity alone. Sizes are for a careful change with tests.

**Phase 0 — stop the damage (✅ done).** P0-1 … P0-6 plus the `'charge'` enum value, each with a
regression suite: `test_interview_completion_state.py`, `test_admin_delete_cascade.py`,
`test_job_visibility.py`, `test_upload_failure.py`, `test_credit_charge_landing.py`,
`test_interview_charge_gate.py`, `test_parse_failure_state.py`. The suite went from 348 to 392
passing tests; nothing in Phase 1 or later depends on these changes beyond the behaviour
corrections themselves.

**Phase 1 — one owner per contract (✅ done, three items partial — see the P1 status note).**
1. P1-5 (delete the duplicate SSE bridge), P1-3 (`_get_owned_session`), P1-2 (`current_applicant` + a partial unique index on `applicants.user_id`), P1-7 (`charge_after_success`).
2. P1-1: a `profile_view` accessor for the parsed-resume dict, then rewrite the five readers. This is the highest-leverage fix in the report — it unblocks correct experience levels everywhere.
3. P1-17/P1-19/P1-20: delete the 11 dead settings (and their `.env`/`deploy/cloudrun/deploy.sh` entries), put the two unique indexes in the models, add the missing `login_subject` index, and make the shim log what it does.
4. P1-4: one `persist_parse_result`, then delete the duplicate path.

**Phase 2 — frontend order matters (≈4–6 days).** P1-24 first (a 60-line `useCachedQuery` for `credits` and `user`), *then* P1-23 (split `StudentProfile` into four hooks + four sections), then P1-26 (re-extract the tracker), then P1-25 (two `ConfirmDialog`s).

**Phase 3 — make the gate honest (≈2 days).** P1-21 (a `TestClient` suite for login/jobs/credits/student/health, plus the async-parse branch), P1-22 (a fixture test proving `check()` reports a fabricated problem, and generated counts instead of prose), then the pydantic/`on_event`/pytest-config cleanups.

**Metrics to hold the line afterwards** (all reproducible from `backend/scripts/code_health.py`): silent excepts ≤ 6 (only documented best-effort ones), functions > 120 lines = 0, functions with complexity ≥ 40 = 0, import cycles = 0, settings read nowhere = 0, routes exercised by tests ≥ 70/75.

## What not to change

- **Do not restructure the layering wholesale** (moving every router into its domain, or vice versa). It is a 14-module change with no behavioural payoff at demo scale. Centralise the three duplicated rules and write the exception down.
- **Do not split long-but-cohesive functions.** `generate_learning_path`'s orchestration tail, `_split_entries` and `extract_extras`'s loop read top-to-bottom; their length is data shape, not tangled logic. Split only where the function does several unrelated jobs.
- **Leave the `_pg_engine` kwargs triplication**, the `{access_token, token_type, bearer}` envelopes and the embedding-column blocks: these are contracts and tables that *should* look alike.
- **Leave `_mask` and `sanitize_filename` alone** — they have exactly one implementation each.

## Reproducing this

```powershell
cd backend
python scripts/code_health.py --json health.json   # metrics, offenders, drift
python scripts/docs_guard.py --check               # docs consistency
pytest tests/ -q --ignore=tests/test_api.py        # 569 passed, 1 skipped, 0 warnings
```

```powershell
cd frontend
npm test      # 39 files, 238 tests
npm run lint  # 0 warnings
```

Related: [status.md](status.md) for what is implemented, [serverless-decisions.md](../architecture/serverless-decisions.md)
for why the runtime is shaped this way, and [testing.md](../operations/testing.md) for the suite
inventory.
