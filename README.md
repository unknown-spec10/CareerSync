# Career Guidance AI System (v0.5)

An advanced, premium AI-powered career guidance platform designed to orchestrate intelligent resume parsing, semantic skill normalization, job recommendation, and interactive mock interview practice with live AI feedback.

> **Note:** The college-suitability domain was removed from the codebase (see `backend/scripts/drop_college_domain.py`); older documents referencing college grading are obsolete. Live/real-time WebSocket interviews remain a documented proposal (see `docs_wiki/architecture/LIVE_INTERVIEW_ARCHITECTURE.md`) and are **not implemented**.

---

## 🧪 This folder is the CareerSync **demo profile**

Built to run as a single-instance Cloud Run demo, not as production:

- **Layout:** `backend/app/` is the FastAPI package (flat, entrypoint
  `app.main:app`), with `backend/tests` and `backend/scripts` beside it.
  Frontend is feature-first: `frontend/src/{app,shared,features}`.
- **Database:** a SQLite file baked into the image from `backend/data/demo.db` —
  a small coherent slice of production (20 users, 20 jobs, their applicants,
  credits, uploads and parsed records). **One instance only**: writes live in
  that instance's `/tmp` and reset when it recycles. Re-seed with
  `backend/scripts/seed_demo_db.py`.
- **Removed for the demo:** Postgres, RAG, Cloud Tasks. Resume parsing runs
  inside the upload request; embeddings run locally via ONNX MiniLM.
- **Local run:** `docker compose -f docker-compose.local.yml up --build`
  → API on `:8000`, web on `:8090`.
- **Deploy:** `./deploy/cloudrun/deploy.sh` (see `deploy/cloudrun/README.md`).
- **Change log + measurements:** `docs_wiki/CLOUDRUN-MIGRATION.md`.

---

## 🌟 What's New

### Student-Only Rebuild (October 2026) — Rule-Based Parser, Router Split, Scope Cut

1. **Resume parser is now fully rule-based and offline**: `resume/` runs a deterministic pipeline (`ingest.py` → `preprocess_ocr.py` → `segmenter.py` → `extractors.py` → `rule_parser.py`, with `parse_service.py` kept as a thin facade). No LLM calls in the parse path, no network access, no `llm_groq.py`/`llm_gemini.py` (deleted), no Vision OCR (scanned pages use local RapidOCR with Tesseract fallback), and no `groq`/`google-genai` pip dependencies. Skill matching is rapidfuzz Pass-1 against a backfilled `skill_taxonomy.json`; unrecognized skills append to a `unrecognized_skills_review.jsonl` curation queue. The retired cloud-embedding Pass-2 in `skill_normalizer.py` was removed.
2. **Backend split into routers**: the `app.py` monolith is now a thin composition root (app wiring + startup/shutdown only); all route handlers live in `app/routers/` (`auth`, `profile`, `resume`, `jobs`, `applications`, `recommendations`, `credits`, `admin`, `media`, `internal`) with shared helpers in `routers/deps.py`. (In this fork the backend was later flattened from `resume_pipeline/resume_pipeline/` to `backend/app/`, and RAG was removed.)
3. **Student-scoped cut**: the orphaned `repos/` layer was deleted; 15 employer/admin/mentor/analytics frontend pages deleted (Employer*, AdminDashboard, JobModerationPage, UserManagementPage, TalentPool*, ApplicantDetailsPage, JobApplicantsPage, InterviewFeedbackPage, InterviewSchedulerPage, RecruitmentAnalyticsPage, NetworkHubPage); uncalled backend routes removed. Kept set is student-scoped — see `docs_wiki/PAGE_API_AUDIT.md` for the Keep/Cut source list.
4. **Suites re-measured**: backend `160 passed, 1 skipped` (`pytest tests/ -q --ignore=tests/test_api.py` under mock mode); frontend `88 passed across 14 files` (`npm test`).

### Completion Cycle (August 2026) — Security, Reliability & Honesty Hardening

A full implementation-gap audit and remediation cycle was completed. Highlights:

1. **Enforced security perimeter**: every applicant-data endpoint now requires authentication with ownership/relationship scoping (students see only their own profile; employers only applicants in their pipeline; admins unrestricted). Recommendation-status BOLA fixed; brute-forceable verification codes replaced with DB-backed lockouts (`security_attempts` table); JWTs are revoked on password change/reset.
2. **Real database migrations**: Alembic introduced (revisions 0001–0007, all additive/non-destructive). The legacy drop-and-recreate `init_db.py` is dev-only.
3. **Durable credit economy**: atomic spends (concurrency-safe), refunds on failure, bonus-farming guards, no credit minting for anonymous uploads. Two latent production crashes found & fixed (missing enum values, undefined service reference).
4. **Production integration fixes**: all frontend streaming/SSE/beacon calls route through the configured API base URL; four dead endpoint calls reconciled.
5. **Honest surfaces**: all fabricated data removed (mock admin users/stats, fake talent-match verdicts, random match scores, invented mentor personas, hardcoded analytics splits, fake semantic-search scores). Real implementations added where feasible (vector-based candidate search), honest empty/error states elsewhere.
6. **Reliability**: interview session abandon redesigned (explicit quit + single-purpose HMAC beacon token); failed interview evaluations retry automatically and then deliver honest partial results instead of polling forever.

Full per-feature status, known limitations, and deferred backlog: **`docs_wiki/IMPLEMENTATION_STATUS.md`**.

### v0.5 Release — Performance & Cost Optimization

1. **Rule-Based Offline Parser Pipeline** *(superseded the Groq-Gemini hybrid below in October 2026 — see above)*:
   - **Deterministic extraction, zero LLM calls**: `ingest.py → preprocess_ocr.py → segmenter.py → extractors.py → rule_parser.py`, exposed through the `parse_service.py` facade.
   - **Local OCR only (Type B/C PDFs)**: scanned/image-based resumes are OCR-processed locally (RapidOCR primary, Tesseract fallback) — no Gemini Vision.
   - **Offline skill mapping**: rapidfuzz fuzzy matching (Pass-1 semantics) against the backfilled skill taxonomy; unrecognized skills go to a JSONL review queue.

2. **Recommendation Cooldown & Quota Bypass**:
   - Added a **24-hour refresh cooldown** on AI recommendations to control server and token overhead.
   - **Real-Time Countdown**: Interactive, animated timer in the Student Dashboard dynamically displays hours, minutes, and seconds remaining.
   - **Premium Bypass**: Added a 5-credit quota bypass mechanic with double-confirm modal, communicating instantly with `CreditService`.

3. **Premium Floating Overlay Portals**:
   - Integrated React Portals (`createPortal`) for both the **CreditWidget** and the **ApplicationTracker** status boards.
   - Completely resolves clipping, hidden overflows, or `z-index` stack context interference from parent flex columns/Framer Motion cards. Modals now render directly at `document.body` level with elegant glassmorphic backdrops.

4. **Dynamic Application Tracking Board**:
   - Upgraded the **ApplicationTracker** card to perform self-contained data fetching from `/api/student/applications/jobs` with 30s auto-refresh.
   - Decoupled from static props, ensuring real-time application pipelines (Sent, Interview, Offers, Closed) with complete fallback support for both nested and flat API data models.

---

## 📂 Repository Layout

```
CareerSync-demo/
├── backend/                        # FastAPI backend (entry point app.main:app)
│   ├── app/
│   │   ├── main.py                 # Composition root: CORS, startup, routers, /health + /health/deep
│   │   ├── routers/                # auth, profile, resume, jobs, applications, recommendations,
│   │   │                           #   credits, admin, media (avatar proxy), internal (Cloud Tasks)
│   │   ├── core/                   # config, storage (local + GCS), llm_router (with call budget),
│   │   │                           #   rate limiter (DB-backed), interfaces
│   │   ├── db/                     # SQLAlchemy models + session; Postgres or SQLite via DB_BACKEND
│   │   ├── resume/                 # rule-based offline parsing pipeline
│   │   ├── recommendation/         # retrieval → ranking → reranking → service
│   │   ├── interview/ learning/    # interview flows, learning paths
│   │   └── tasks/                  # Cloud Tasks parse dispatch
│   ├── scripts/                    # seed_demo_db.py, set_demo_password.py, verify_llm_cost_guards.py, …
│   ├── tests/
│   ├── data/demo.db                # seeded SQLite slice, baked into the image
│   ├── docker-entrypoint.py        # Secret Manager load, Litestream restore, storage probe
│   └── Dockerfile                  # multi-stage; ships the litestream binary
├── frontend/                       # React 18 + Vite 5 + Tailwind
│   ├── src/app/                    # app shell, routing, providers
│   ├── src/features/               # feature modules (auth, student, employer, admin…)
│   ├── src/shared/                 # shared UI, hooks, API client
│   ├── nginx.conf                  # SPA fallback + CSP with __API_ORIGIN__ substitution
│   └── Dockerfile                  # node build → nginx serve on :8080
├── deploy/cloudrun/                # deploy.sh (canary + traffic gate) and its README
├── docker-compose.local.yml        # local profile: API :8000, web :8090, SQLite
├── .env.example                    # env template (never commit .env)
└── docs_wiki/                      # architecture, operations, deployment notes
```

---

## 🛠️ Technology Stack

### Backend
- **FastAPI**: Asynchronous high-performance web framework
- **Rule-based resume parser (offline, zero LLM calls)**: deterministic `ingest → preprocess_ocr → segmenter → extractors → rule_parser` pipeline; scanned PDFs via local RapidOCR/Tesseract; rapidfuzz skill matching against the taxonomy
- **DeepSeek via OpenCode (required for chat)**: interview question generation/evaluation, learning-path structuring, RAG answers, and recommendation explanations via the single-provider `llm_router` (exactly one attempt per call; failures raise and callers recover via question bank / template / offline paths); the resume parser does not use it
- **Groq (STT only)**: Whisper transcription via `llm_router.transcribe_audio`
- **SQLAlchemy 2.0**: ORM and schema creation; no Alembic in this fork — the demo schema is created at boot and the SQLite file is rebuilt by `backend/scripts/seed_demo_db.py`
- **SQLite (demo profile)**: `DB_BACKEND=sqlite`; embeddings are stored as JSON because SQLite has no vector type. Postgres deployments still use pgvector columns
- **Litestream**: streams the SQLite WAL to `gs://careersync-demo-uploads/sqlite` (~1 s RPO, 24 h snapshots, 72 h retention) and restores on cold start
- **Google Cloud Storage**: resume uploads (`resumes/`, 30-day lifecycle) and the SQLite replica
- **Cloud Tasks**: resume parsing is dispatched as a task, because Cloud Run throttles CPU after the response returns
- **Pydantic v2**: Structured runtime validation and settings management
- **JWT + bcrypt**: Token-based authentication; tokens embed `iat` and are revoked after password change/reset
- **smtplib**: verification and password-reset mail over STARTTLS on port 587 (465 hangs on the VM), sender from `GMAIL_USER`, password from Secret Manager

### Frontend
- **React 18**: Dynamic component-driven interface
- **Vite 5**: Next-generation frontend bundler
- **Tailwind CSS**: Elegant utilities with premium HSL color palettes
- **Framer Motion**: Smooth micro-animations and slide-overs
- **React Router**: Single Page App SPA routing
- **Lucide React**: Clean vector icon suite
- **React DOM Portals**: High-z-index overlays decoupled from nested layouts

---

## 🚦 Quick Start

For a detailed multi-node deployment walkthrough, please review **`docs_wiki/architecture/DEPLOYMENT.md`**.

### ⚡ 5-Minute Local Dev Setup

#### 1. Backend Server Setup
The backend lives in `backend/` (entry point `app.main:app`). The fastest path is
the local Docker profile — it uses SQLite, so there is no database to install:

```bash
docker compose -f docker-compose.local.yml up --build
# api  http://localhost:8000
# web  http://localhost:8090
```

For a bare venv instead:
```cmd
cd backend
python -m venv ..\myenv
call ..\myenv\Scripts\activate.bat
pip install -r requirements.txt
```

#### 2. Configure Environment
Copy the repo-root `.env.example` to `.env` **at the repository root** (the app loads it from there) and fill in your API credentials:
```env
# Database Credentials
PG_HOST=localhost
PG_PORT=5432
PG_USER=postgres
PG_PASSWORD=yourpassword
PG_DB=career_guidance

# AI Services
OPENCODE_API_KEY=your_opencode_api_key
GROQ_API_KEY=your_groq_api_key    # STT only

# Email (Gmail SMTP App Password)
GMAIL_USER=your-email@gmail.com
GMAIL_APP_PASSWORD=your_16_char_app_password

# Authentication Secret — REQUIRED, min 32 chars (hard requirement when APP_ENV=production)
SECRET_KEY=your-super-secret-jwt-key-min-32-chars

# App URLs
FRONTEND_URL=http://localhost:3000
CORS_ORIGINS=http://localhost:3000,http://localhost:5173
```

#### 3. Prepare the Database
The demo profile ships a seeded SQLite file, so nothing to migrate:

```cmd
python backend/scripts/seed_demo_db.py   :: rebuild data/demo.db from production sample
```

The schema is created by SQLAlchemy on first boot (`DB_BACKEND=sqlite`,
`SQLITE_PATH`). Alembic was dropped from this fork — the demo never migrates an
existing database; the file is rebuilt instead.

#### 4. Run Development Server
```cmd
cd backend
uvicorn app.main:app --reload --port 8000
```

Health: `GET /health` is a static probe; `GET /health/deep` also checks the
database and the storage backend and answers **503** when either is broken.

#### 5. Frontend UI Setup
Open a separate terminal window and execute:
```cmd
cd "frontend"
npm install
npm run dev
```

*   **Frontend Access**: `http://localhost:3000` (Proxies requests to API on port `8000`)
*   **FastAPI Docs**: `http://localhost:8000/docs`

---

## ☁️ Deployment (Cloud Run — this fork)

Two Cloud Run services, no VM, no Caddy, no DuckDNS, no Postgres:

| Service | Image source | Notes |
|---|---|---|
| `careersync-api` | Docker Hub `deepdocker2023/careersync-api` | SQLite file + Litestream replica, `--max-instances=1` |
| `careersync-web` | Artifact Registry (only image kept there) | nginx serving the built SPA |

**Live**
- web `https://careersync-web-vhkjwky42a-uc.a.run.app`
- api `https://careersync-api-vhkjwky42a-uc.a.run.app`

**Why SQLite**: the demo reads a seeded file instead of Supabase Postgres — dashboards
answered in 3–26 ms instead of 0.5–3 s over the 140–160 ms RTT. Durability comes from
**Litestream**, which streams the SQLite WAL to `gs://careersync-demo-uploads/sqlite`
(snapshot every 24 h, 72 h retention) and restores on cold start. Uploaded files go to
the same bucket under `resumes/`.

`deploy/cloudrun/deploy.sh` is the one-shot releaser: it builds and pushes both images,
deploys a revision **without traffic** behind a canary tag, health-checks it at
`/health` + `/health/deep`, and only then shifts traffic — rolling back if the shift
does not serve 200. See `deploy/cloudrun/README.md` for the registry split and why the
API image cannot live in Artifact Registry's mirror path.

**Secrets**: no `.env` on the deployed services. Non-secret config is passed with
`--env-vars-file`; credentials come from **Secret Manager** via `--set-secrets`
(`SECRET_KEY`, `ADMIN_PASSWORD`, `OPENCODE_API_KEY`, `GROQ_API_KEY`,
`GOOGLE_API_KEY`, `GOOGLE_SEARCH_API_KEY`, `GOOGLE_CLIENT_SECRET`,
`GMAIL_APP_PASSWORD`, `YOUTUBE_DATA_API_KEY`).

**Email**: verification and password-reset mail is sent over **STARTTLS on port 587**
(465 is blocked outbound on the production VM, and Cloud Run instances hang on it).
Sender address is `GMAIL_USER`; the app password lives only in Secret Manager.

**Health & monitoring**: `/health` (static) and `/health/deep` (database + storage,
503 on failure). Both demo endpoints and the production API are watched by Cloud
Monitoring uptime checks every 60 s, with alert policies for check failure and for
API 5xx spikes.

---

## 📊 Database Schema Summary

The relational layout consists of **31 tables** built with SQLAlchemy (16 enums, native `ENUM` on Postgres and `VARCHAR` + check on the SQLite demo profile):

*   **Core Accounts**: `users`, `applicants`, `uploads`, `llm_parsed_records`
*   **Vector & Taxonomy**: `embeddings_index`, `applicant_embeddings`, `job_embeddings`, `job_embeddings_cache`, `canonical_skills`
*   **Job Portal**: `employers`, `jobs`, `job_metadata`, `job_recommendations`, `job_applications`
*   **AI Quota Audit**: `credit_accounts`, `credit_transactions`, `credit_usage_stats`, `audit_logs`, `human_reviews`
*   **Interview Engine**: `interview_sessions`, `interview_questions`, `interview_answers`, `learning_paths`, `skill_assessments`, `system_configurations`
*   **Networking**: `mentors`, `mentor_requests`, `interview_schedules`, `interview_feedbacks`

> The former college-portal tables (`colleges`, `college_eligibility`, etc.) were removed; run `backend/scripts/drop_college_domain.py` to purge them from pre-existing databases.

---

## 💳 Credit Quotas & Recommendation Rules

To ensure fair-use protection and safeguard against massive API cost overruns:

*   **Base Allocation**: 60 credits allocated on user creation.
*   **Automatic Refills**: Full credit reset every 7 days (caps at a 120-credit cumulative ceiling).
*   **Execution Costs** (authoritative source: `backend/app/constants.py` `CREDIT_CONFIG`):
    *   *Full Mock Session*: 10 Credits
    *   *Micro Practice Answer*: 1 Credit
    *   *Coding Question*: 1 Credit *(priced/metered only — no coding-question endpoint exists yet)*
    *   *Skill Roadmap Blueprint (Learning Path)*: 10 Credits
    *   *Recommendation Quota Bypass*: 5 Credits
*   **The Recommendation Cooldown System**:
    *   Recommendations are locked for **24 hours** after generation.
    *   Free updates are unavailable while cooldown is active.
    *   Users can choose to **bypass the cooldown** instantly by spending 5 credits via the bypass confirmation modal.

---

## 🧪 Testing Suite

A solid automated safety net covers backend regression suites and critical frontend workflows. Always verify changes before pushing:

```cmd
:: Backend (from resume_pipeline with venv active; mock LLM + in-memory DB stub)
set GEMINI_MOCK_MODE=true && set CI_SKIP_DB_VALIDATION=true && set SECRET_KEY=test_secret_key_at_least_32_characters_long_for_signing_jwt
pytest tests/ -q --ignore=tests/test_api.py

:: Frontend (from frontend/)
npm test
npm run lint
npm run build
```

Highlights: security perimeter, credit concurrency races, interview lifecycle/abandon beacon, evaluation recovery, rule-based parser golden/section/extractor bars, Alembic migration chain, plus Vitest (88 tests, 14 files) coverage of login, protected routes, credit widget, application tracker, interview session hooks, results polling, skill-gap → learning-path flow, and jobs/results pages. The employer/admin talent-search and user-management surfaces and their tests were removed in the October 2026 student-scope cut.

> `tests/test_api.py` is a live OpenCode connectivity smoke test — excluded from CI by design. This fork has no Alembic: the demo schema is created by SQLAlchemy on boot and `backend/scripts/seed_demo_db.py` rebuilds the file. See `docs_wiki/operations/testing.md`.

---

## 🔒 Security Features
*   **JWT Tokens**: Secure bearer tokens with expiration; tokens carry an `iat` claim and are **revoked automatically after a password change/reset**.
*   **bcrypt Password Hashing**: Adaptive work factors for robust storage protection.
*   **Ownership-Scoped Access Control**: Applicant résumés, recommendations, scheduling, feedback, and candidate intelligence are all relationship-scoped — no IDOR/BOLA paths.
*   **Brute-Force Protection**: Verification/reset codes lock out after 5 failed attempts (DB-backed, multi-worker safe) with per-email resend caps; uniform responses prevent account enumeration.
*   **Atomic Credit Ledger**: Conditional-update spends prevent concurrent double-spend; failures trigger automatic refunds.
*   **XSS Mitigation**: Server-side sanitization of user-submitted job/listing fields plus React's default output escaping.
*   **Double-Verification Guard**: Accounts require 6-digit verification codes sent via SMTP to prevent bot registrations.

---

**Last Updated**: October 2026
**Application Version**: 0.5.0 + Completion Cycle (security hardening, Alembic migrations, durable credits, honest surfaces) + Student-scope rebuild (rule-based offline parser, routers/ split, employer/admin page cut)
