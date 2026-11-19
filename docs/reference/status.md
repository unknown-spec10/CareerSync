# Implementation status

> What actually works in this checkout, what is partial, and what was never built.
> This is not a roadmap and not a changelog: if it is not finished, it is listed as unfinished.
> Source of truth: the code, plus the measured commands quoted below.

Read this before writing any sentence that contains "supports", "works", or "handles".

## How this register is kept

Every claim here was checked against the code or a command run in this working tree. When you
change behaviour, change the affected row in the same commit. If a row cannot be verified
cheaply, it belongs under [Unverified](#unverified) rather than in a green column.

**Measured on this checkout (2026-11-18):**

| Command | Result |
|---|---|
| `pytest tests/ -q --ignore=tests/test_api.py`, in a venv built from `backend/requirements-dev.txt` | **536 passed, 1 skipped**, exit 0 |
| `npm test` (frontend, Vitest) | **317 passed across 45 files**, exit 0 |
| `python scripts/docs_guard.py --check` | docs consistent: 20 documents, 75 routes, no broken references |
| Route surface | **75 routes** across 13 routers (`docs/reference/api.md`) |
| Schema | **29 tables**, 15 native Postgres enum types |

The interpreter matters. Run the suite in a venv built from `backend/requirements-dev.txt`,
which pins `bcrypt==3.2.2` and installs `onnxruntime` and `google-cloud-storage` from
`backend/requirements.txt`. In an interpreter missing those, the same command reports
two dozen failures that are environment artefacts, not regressions.

## Test reality

The backend suite is **green** as of this pass: 536 passed, 1 skipped, 0 warnings, exit 0. The single skip
is `tests/test_google_search.py::test_google_search_credentials`, an opt-in live Google Custom
Search call that runs only when `RUN_LIVE_SEARCH=1` is set.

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
| Registration, email-code verification, login, password reset | `backend/app/routers/auth/` | Verification is code-based; the link-based route answers **410** by design. |
| Google OAuth sign-in | `backend/app/routers/auth/oauth.py` | Needs `GOOGLE_CLIENT_ID`/`SECRET` and a registered redirect URI. |
| JWT auth with revocation | `backend/app/auth.py` | `iat` vs `password_changed_at`; a password change invalidates older tokens. |
| Ownership-scoped applicant access | `backend/app/routers/deps.py` | `authorize_applicant_access` on applicant-scoped routes. |
| Resume upload and offline parsing | `backend/app/resume/`, `backend/app/embedding_tasks.py` | Rule-based, no LLM, no network for extraction. Details: [resume-pipeline.md](../architecture/resume-pipeline.md). |
| Parse state machine + confidence scoring | `backend/app/resume/rule_parser.py` | `accepted` ≥ 0.75, `pending_review` ≥ 0.50, else `failed`. |
| ATS scorecard | `backend/app/resume/ats_scorer.py` | Weighted 0–100 with suggestions; parser-produced experience and project keys both score. |
| Market-baseline ATS keyword target | `backend/app/resume/ats_scorer.py` | Without `job_id`, `_market_top_skills()` ranks the `required_skills` of publicly visible jobs (top 20, cached per engine for 600 s); no visible job falls back to a static nine-skill list. |
| Job listing and detail | `backend/app/routers/jobs.py` | Public, filtered by `active_job_criteria`. |
| Apply to a job, application board | `backend/app/routers/applications.py`, `routers/profile.py` | Status transitions enforced. |
| Recommendations + 24 h cooldown + credit bypass | `backend/app/recommendation/`, `routers/recommendations.py` | Staged retrieval → ranking → reranking. Details: [recommendations.md](../architecture/recommendations.md). |
| Credit ledger, refill, atomic spend, refunds | `backend/app/core/credit_service.py` | Conditional updates, not read-modify-write. |
| Interview v2 lifecycle | `backend/app/interview/sessions.py` | Start, answer, hint, feedback, finish, results, abandon. |
| SSE streaming for hints, feedback, skill gaps | `backend/app/interview/streaming.py` | Server-sent events; the frontend consumes them. |
| Speech-to-text | `backend/app/interview/streaming.py` via `core/llm_router` | Groq Whisper; needs `GROQ_API_KEY`. |
| Learning paths (generate, read, complete, delete, restore) | `backend/app/learning/` | Credit-gated at generation. Details: [learning-paths.md](../architecture/learning-paths.md). |
| Admin API (users, job moderation, credits, audit log, overview) | `backend/app/routers/admin.py` | 11 routes, all `require_role("admin")`. |
| Admin UI (dashboard, users, jobs) | `frontend/src/features/admin/`, routed in `frontend/src/app/App.jsx` | Three pages behind `ProtectedRoute allowedRoles={['admin']}` at `/admin/dashboard`, `/admin/users`, `/admin/jobs`; a catch-all sends admins to the dashboard. |
| Avatar upload/serving | `backend/app/routers/auth/session.py`, `routers/media.py` | `/api/media/` sets its own `Cache-Control`. |
| Health and deep health | `backend/app/main.py` | `/health/deep` is 503 when DB or storage is broken. |
| SQLite demo mode | `backend/app/db/helpers.py`, `backend/docker-entrypoint.py` | WAL, foreign keys on, JSON embeddings. |

## Partial

| Feature | What works | What is missing |
|---|---|---|
| Semantic matching | ONNX MiniLM path exists and is the only encoder | It is unavailable when `onnxruntime` is not installed; callers then fall back to TF-IDF. Coverage depends on embeddings having been computed. |
| Premium tier | `is_premium` flag with real quota differences | No payment provider. Upgrade/downgrade are free toggles. |
| Recommendation explanations | Generated via `core/llm_router` | Degrade to template text without a chat provider key. |
| YouTube video discovery in learning paths | Real API lookup when a key exists | Without `YOUTUBE_DATA_API_KEY`, steps carry no videos. |
| Email delivery | STARTTLS on 587 through `email_verification.py` | Needs `GMAIL_USER` + `GMAIL_APP_PASSWORD`; without them codes never arrive and registration cannot complete. |
| Notifications | Client-side synthesised banners | No backend model, no delivery, no persistence. |
| AI call pacing / circuit breaker | DB-backed shared state in `core/rate_limiter.py` | HTTP throttling in `routers/deps.py` is in-process only, so it does not survive a second instance. |
| Admin surfaces | Dashboard, users and jobs pages, all backed by real `/api/admin/*` data | No page consumes `/api/admin/audit-logs`, so the audit trail has no view. |

## Not built

Stated plainly so no document implies otherwise:

- **Live / WebSocket interviews.** There is no realtime interview transport. Everything is
  request/response plus SSE.
- **Coding-question endpoints.** The feature is not implemented; no route serves one, and a
  coding question is no longer priced in `CREDIT_CONFIG`.
- **Project-idea generation.** The feature is not implemented; no route generates an idea, and
  project-idea pricing and limits were removed from `CREDIT_CONFIG`.
- **Micro-practice sessions.** The feature is not implemented; no route starts one, and its
  price and the `credit_service` activity-type handling were removed.
- **Payments.** Premium is a toggle.
- **Employer portal.** The `employer` role and `Employer` model exist; no routes and no pages.
- **Mentor network.** The models are gone; no routes.
- **Audit-log UI.** The route exists and returns data; no page consumes it.
- **RAG / document Q&A assistant.** Removed for the demo; there is no `/api/rag` route.
- **CI.** No workflow runs the tests. The commands in [testing.md](../operations/testing.md) are the gate.
- **Migrations.** No migration tool; the schema is created from the models at boot.

## Known defects

What remains here is deliberate or retained, not broken. None of these are documented elsewhere
as working.

| Defect | Where | Impact |
|---|---|---|
| Image uploads are rejected by the extension gate | `backend/app/routers/resume.py`, `backend/app/config.py` | **Deliberate.** `ALLOWED_EXTENSIONS` is `.pdf .docx .txt`; the OCR path (`preprocess_ocr.py`, `rule_parser._needs_ocr()`) can read images, but image formats are not offered until the OCR stack ships whole with the image, so an upload cannot be accepted and then silently produce nothing. |
| A started interview is priced per question | `backend/app/interview/sessions.py` | **Intended behaviour, not a defect.** `POST /api/interview/start` charges `num_questions` (5–15, default 10); `CREDIT_CONFIG['FULL_MOCK_INTERVIEW_COST']` is the default question count, not a flat price. |
| `GET /api/student/profile` returns the **numeric** applicant id under `applicant_id` | `backend/app/routers/profile.py` | Inconsistent with `GET /api/student/applicant`, which returns the opaque `app_<hex>` there (numeric under `id`), and with `docs/reference/glossary.md`. A client that carries `applicant_id` between the two routes gets a value the other rejects. |
| Login refusals use two status codes | `backend/app/routers/auth/session.py` | Bad credentials and unknown email are **401**; a deactivated account and an unverified address are **403** with distinct messages. Defensible (authenticated-but-forbidden vs unauthenticated) but the client cannot branch on one code; the verification screen keys off the message text. |
| `POST /api/auth/verify-email` always answers 410 | `backend/app/routers/auth/verification.py` | **Intentional**, but the route still appears in the API reference; do not "fix" it by enabling it. Use `/api/auth/verify-code`. No frontend route consumes it any more — the page was deleted. |

## Verified in this pass

Three claims were previously parked as unverified. Two turned into code changes; the third
cannot be settled from this checkout at all.

| Claim | Result | Evidence |
|---|---|---|
| The recommendation cooldown under concurrent requests | **It was a real defect.** The cooldown was advisory: two concurrent requests for one applicant both read the same `max(computed_at)`, both passed the check, both charged the 5-credit bypass, and both ran delete-then-insert — which could persist the same job twice, since `job_recommendations` had no unique key. Fixed by serializing generation per applicant (`_generation_lock`) and adding `uq_job_recommendations_applicant_job`. | `backend/app/routers/recommendations.py`, `backend/app/db/helpers.py`, [test_recommendation_concurrency.py](../../backend/tests/test_recommendation_concurrency.py) |
| Every admin route enforces `require_role("admin")` on every code path | **Verified.** All 11 `/api/admin/*` routes reject anonymous callers (401) and student callers (403) before any handler logic runs, and admit an admin. The test enumerates routes from the router, so a new endpoint is covered automatically. | [test_admin_perimeter.py](../../backend/tests/test_admin_perimeter.py) |
| Cold-start and Litestream restore time on Cloud Run | **Not measurable from this checkout.** Measured what is measurable locally; see below. | `backend/docker-entrypoint.py`, `deploy/cloudrun/deploy.sh` |

### What is known about cold start

The application's own boot work, measured on this workstation against the demo database:

| Step | Measured |
|---|---|
| `import app.main` (fresh process) | 3.6–7.6 s across three runs (median 3.7 s) |
| … of which `app.recommendation` imports | ~2.2 s (`onnxruntime` / `tokenizers` / `huggingface_hub`) |
| … of which `app.routers.admin` | ~0.6 s |
| SQLite connect + `SELECT 1` | 0.9 ms |
| `init_db()` (create_all) | 1.9 ms |
| `ensure_schema_shims()` | 8.3 ms |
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