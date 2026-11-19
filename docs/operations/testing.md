# Testing

> What pytest and Vitest actually run in this checkout, what they mock, what is excluded, and
> how to add a suite. Source of truth: `backend/tests/`, `backend/app/db/helpers.py`,
> `frontend/vitest.config.mjs`, `frontend/src/test/setup.js`.

There is no CI in this repository. The commands in [What runs](#what-runs) are the release
check; if they were not run, nothing was verified.

## Prerequisites

- **Backend.** A venv built from `backend/requirements-dev.txt` — the runtime set plus
  `pytest`, `pytest-asyncio` and (for the seeding script) `psycopg2-binary`. Python 3.12
  locally, 3.11 in the image.
- **Frontend.** `npm install` in `frontend/`.
- **No pytest configuration file.** Nothing under `backend/` configures collection, so pytest
  defaults apply: files named `test_*.py`. `backend/tests/__init__.py` makes the directory a
  package, which is what puts `backend/` on `sys.path` so `import app` works.

## What runs

```powershell
cd backend
$env:CI_SKIP_DB_VALIDATION="true"; $env:SECRET_KEY="test_secret_key_at_least_32_characters_long_for_signing_jwt"
pytest tests/ -q --ignore=tests/test_api.py
```

```powershell
cd frontend
npm test
```

| Variable | Effect | Needed |
|---|---|---|
| `CI_SKIP_DB_VALIDATION=true` | swaps the Postgres engine for an in-memory SQLite stub and skips the Postgres DSN check at import | yes — without it DB-backed suites fail at import or query a real database |
| `SECRET_KEY` (32+ chars) | JWT signing key | yes for stable tokens; without it `backend/app/auth.py` signs with a per-process ephemeral key |
| `GEMINI_MOCK_MODE=true` | nothing — no module under `backend/app/` reads it | no; it survives in older run scripts, and no suite sets or reads it now |

Measured 2026-11-18, Python 3.12, venv from `backend/requirements-dev.txt`: **536 passed,
1 skipped**, exit 0, in about 1m50s. The skip is
`tests/test_google_search.py::test_google_search_credentials`, a live Google Custom Search
call that only runs when `RUN_LIVE_SEARCH=1` is set — it is an integration probe, not part of
the gate.

The suite was red before this pass (seven failures). Six were tests that had drifted from the
code, one was a live call that should never have been unconditional; fixing them exposed four
real defects, each now covered by a regression suite (`test_learning_path_response.py`,
`test_ats_scorer_keys.py`, `test_uploads_dedup.py`, and the import-order fix described below).
The per-defect history is in [status.md](../reference/status.md).

**Run these suites in the pinned venv.** In an interpreter without `onnxruntime` and
`google-cloud-storage`, or with a newer `bcrypt`, the same command reports two dozen
environment failures that look like regressions. The venv's counts are the only ones worth
quoting.

## Backend suites

-1 suite files (excluding the live-key `test_api.py`), all in `backend/tests/`. Adding
`app.learning.router` to a test module's import graph used to fail on its own — the
`app.interview` package initialiser imported the learning router back — so single-module runs
were unreliable until that cycle was removed; `pytest tests/test_learning_path.py` alone now
collects and passes.

### Pure unit (no server, no HTTP)

| Suite | Protects |
|---|---|
| `test_circuit_breaker.py` | Limiter state machine: CLOSED → OPEN → HALF_OPEN and recovery |
| `test_confidence_scorer.py` | Per-section confidence weights that decide the parse verdict |
| `test_env_validation.py` | `validate_env()`: production needs a 32+ char secret, development only warns, `RENDER` forces production |
| `test_file_type_router.py` | Text / columnar / scanned PDF detection, with pdfplumber mocked |
| `test_google_search.py` | Taxonomy builder: live search (skips without keys), no-key fallback, appending new skills |
| `test_llm_router.py` | One provider per capability, one attempt, failure raises; Groq is speech-to-text only |
| `test_local_embedder.py` | MiniLM ONNX encoder: 384 dimensions, determinism, cache, stale-dimension invalidation, parity vectors |
| `test_model_agnostic_swap.py` | Changing the `MODEL_*` slots changes provider and model with no code edit |
| `test_oauth_routes.py` | Google login and callback stay bound to their handlers; the resolver helper is not a route |
| `test_offline_fallback.py` | Rule-based parse of sample text with no LLM and no network |
| `test_parse_state_machine.py` | Accepted / pending-review / retry thresholds in the parse state machine |
| `test_parsing.py` | Text and numeric extraction, CGPA normalization, skill mapping, golden parser bars |
| `test_present_cut.py` | `recommended` versus `more_matches` response split, and its pagination |
| `test_rate_limiter_db.py` | Limiter public API, behaviour with the database unavailable, module singletons |
| `test_reco_calib.py` | Recompute replaces stale recommendation rows; display scores are normalized |
| `test_recommendation_fallback.py` | Offline explanation and employer analysis when the LLM fails; fallback flags persisted |
| `test_recommendation_system.py` | Scorer math (TF-IDF, semantic, document, personalization, temporal) and aggregation |
| `test_retrieval_rerank.py` | Retrieval filters, top-k bound, diversity cap, gap signals, the `purpose` contract |
| `test_storage.py` | Local storage lifecycle, plus the GCS backend against a mocked client |

### TestClient regression (HTTP surface, dependencies overridden)

| Suite | Protects |
|---|---|
| `test_admin.py` | Student-only registration, idempotent admin seeding, admin guard matrix, deactivate, job approve/reject, credit adjustment |
| `test_code_hardening.py` | Verification and reset lockout after five failures, uniform responses (no account enumeration), email throttle |
| `test_credit_durability.py` | Atomic spend, insufficient-balance refusal, double-spend prevention, refunds |
| `test_evaluation_recovery.py` | Results polling answers "processing" while retries remain and partial results once exhausted |
| `test_interview_abandon.py` | HMAC abandon token: beacon 204 / 401 / 403 and the explicit abandon path |
| `test_interview_refactor_proof.py` | Router-split behaviour on recorded responses: transitions, scoring, abandon |
| `test_interview_scale.py` | Bounded evaluation concurrency, backoff, SSE heartbeat and timeout, cached replay |
| `test_interview_ux.py` | Answer sequencing (`answer_id`, `next_question`), SSE error events, completion on the last answer |
| `test_profile_picture.py` | Avatar upload size and extension rules, and deletion |
| `test_profile_update.py` | `PATCH /api/auth/profile` persists name, phone and location |
| `test_secfix_regression.py` | Static-file traversal, HMAC fail-closed, executable rejected as an avatar |
| `test_security_followups.py` | JWT revocation after a password change or reset, and the stamped timestamp |
| `test_security_perimeter.py` | Authentication plus ownership on applicant, parse, recommendation and admin routes |

### Feature (service logic against the database)

| Suite | Protects |
|---|---|
| `test_interview.py` | Session lifecycle: context building, fallback bank, abandon, history, persona, cooldown, per-day limits |
| `test_learning_path.py` | Duration parsing, video filtering, daily caps, credit policy, end-to-end generation |
| `test_docs.py` | Documentation guard: dead paths, dead links, the generated API reference, wiki index coverage, retired terms (4 tests, collected in the normal run) |
| `test_admin_perimeter.py` | Enumerates the admin router and asserts every route rejects anonymous (401) and student (403) callers |
| `test_recommendation_concurrency.py` | Per-applicant generation lock and the `(applicant_id, job_id)` uniqueness that backs it |
| `test_uploads_dedup.py` | Per-applicant resume de-duplication and the schema shim that enforces it |
| `test_ats_scorer_keys.py` | ATS scorer input keys (`responsibilities`/`description`, `url`/`link`) and the market baseline |
| `test_learning_path_response.py` | Learning-path response contract (UUID `source_session_id`) |

### Excluded and non-suite files

| File | Why |
|---|---|
| `test_api.py` | Live OpenCode key smoke test: one request to the provider. Excluded from the run because it needs network and quota |
| `probe_semantic_indexing_strategy.py` | Interactive CLI probe; collects zero tests and must be run by hand |
| `probe_smtp_password_reset.py` | SMTP probe script; same |

## Backend test configuration

`backend/pytest.ini` is the single place the run is configured:

- `testpaths = tests`, `addopts = -ra --strict-markers` — an unregistered marker fails the run instead
  of being silently ignored (that is how `@pytest.mark.integration` used to pass unnoticed).
- `asyncio_mode = strict` with a function-scoped default loop, so an `async def` test without the
  marker is an error rather than a skip.
- `filterwarnings` **errors** on the two deprecations that are a one-file fix (pydantic class
  `Config`, FastAPI `on_event`), so they cannot come back; it ignores the Python 3.12 `utcnow`
  deprecation with a comment naming the 119-call-site follow-up, and ignores SQLAlchemy's
  third-party bulk-DELETE `SAWarning`.
- A full run reports **0 warnings** (it reported ~3,810 before this file existed).

## End-to-end smoke

`cd frontend; npm run test:e2e` runs `e2e/login.spec.js` through Playwright against
`E2E_BASE_URL` (default `http://127.0.0.1:3000`). It asserts the login form renders and self-skips
when no server is reachable, so it is safe in a bare checkout. It is **not** part of `npm test`.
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

The auditor counts an unmarked console-only catch as a finding. The 17 marked catches are cleanup
(media readers, streams), local-storage fallbacks, or optional enrichment whose absence does not
change what the page claims.

## Frontend suites

`npm test` is `vitest run --config vitest.config.mjs`: jsdom, `globals: true`, setup file
`frontend/src/test/setup.js`, and `include: ['src/**/*.test.jsx', 'src/**/*.test.js']`. Tests
sit next to the code they cover. The `@` alias to `src/` exists in this config only —
application code uses relative imports.

Measured: **45 files, 317 tests, about 87 seconds** (re-run `npm test` to confirm; the counts move as
coverage is added). Coverage is shared utilities (`api.test.js` pins the axios instance: bearer
header, FormData content type, 401 redirect; `apiError.test.js` pins the one-string error contract;
`logout.test.js` pins that logout clears memory, session mirror and header) and every routed
surface — login, register, forgot/reset password, email verification, dashboard, jobs + job details,
applications, credits + transactions + upgrade, resume results, learning paths, learning path,
profile, admin users/jobs/dashboard, interview pages, candidate intelligence — plus the components
and hooks that drive them (`Modal`/`ConfirmDialog`, toast, skill-gap modal, `useInterviewSession`,
`useResultsPolling`, `useRecommendations`).

`npm run lint` is part of the same gate and runs with `--max-warnings 0`. It enforces
`no-unused-vars`, `no-undef`, `react/jsx-no-undef` and `react-hooks/exhaustive-deps` as errors (plus
the `no-restricted-syntax` surface ban). A deliberately-omitted hook dependency needs a one-line
`// eslint-disable-next-line react-hooks/exhaustive-deps -- <reason>`; there are 11 such comments,
each justified in place.

Browser smoke (`npm run test:e2e`) runs `frontend/e2e/` through Playwright against an
already-running app: `E2E_BASE_URL` overrides the default `http://127.0.0.1:3000`, and each
spec skips itself when nothing is listening, so it is safe on a clean machine. The
`audit:failures` browser audit uses the same `playwright` dependency.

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
  payloads (`backend/tests/test_interview_refactor_proof.py`). Only the live suites reach a
  network service.

**Frontend.** `frontend/src/test/setup.js` loads the jest-dom matchers, unmounts React trees
after each test, stubs `matchMedia`, `ResizeObserver`, `IntersectionObserver` and
`scrollIntoView`, and replaces framer-motion with passthrough components (portal children do
not mount under jsdom, and animation is not what is under test).

The rule for feature tests is to mock the HTTP boundary, not component internals:
`vi.mock('../../../shared/api/api', () => ({ default: { get: vi.fn(), post: vi.fn() } }))`,
then assert the endpoint, method and body the user action produced. The relative path must
match the test file's depth. Seventeen files follow it; assertions are on rendered state and
on the mocked calls.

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
- **Nothing runs these for you.** No CI and no hook: run pytest and Vitest before claiming a
  change works.
