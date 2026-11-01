# AGENTS.md — Career Guidance AI System

> Instructions for AI coding agents (Copilot, Claude, Cursor, etc.) operating in this repo.
> For the full Copilot-specific guide see `.github/copilot-instructions.md`.

---

## OpenWiki (docs_wiki)

This repository has documentation located in the /docs_wiki directory.

Start here:
- [OpenWiki quickstart](docs_wiki/quickstart.md)

OpenWiki includes repository overview, architecture notes, workflows, domain concepts, operations, integrations, testing guidance, and source maps.

When working in this repository, read the OpenWiki quickstart first, then follow its links to the relevant architecture, workflow, domain, operation, and testing notes.

---

## Project Overview

Monorepo: Python FastAPI backend (`backend/`, entry point `app.main:app`) + React/Vite frontend (`frontend/`).

Core workflow: Upload resume → Parse with the rule-based offline engine (no LLMs) → Store in SQLite (demo) / PostgreSQL (production) → Generate job recommendations → Support interview practice → Credit-gated premium features.

---

## Repository Layout

```
CareerSync-demo/
├── backend/                  # FastAPI backend (Python 3.12)
│   ├── app/
│   │   ├── main.py           # Composition root: CORS, startup, routers, /health + /health/deep
│   │   ├── routers/          # auth/ (session, oauth, password_reset, verification), profile, resume,
│   │   │                     #   jobs, applications, recommendations, credits, admin, media, internal
│   │   ├── core/             # config, storage (local + GCS), llm_router (call budget), rate limiter, interfaces
│   │   ├── db/               # SQLAlchemy models + session (Postgres or SQLite via DB_BACKEND)
│   │   ├── resume/           # rule-based offline parsing pipeline
│   │   ├── recommendation/   # retrieval → ranking → reranking → service
│   │   ├── interview/        # sessions, streaming (SSE), generator/evaluator
│   │   ├── learning/         # learning-path generation
│   │   └── tasks/            # Cloud Tasks parse dispatch
│   ├── scripts/              # seed_demo_db, set_demo_password, verify_llm_cost_guards, backfills
│   ├── tests/
│   ├── data/demo.db          # seeded SQLite slice baked into the image
│   ├── docker-entrypoint.py  # Secret Manager load, Litestream restore, storage probe
│   └── Dockerfile            # multi-stage; ships litestream
├── frontend/                 # React 18 + Vite 5 + Tailwind (JS/JSX), student-scoped pages
│   ├── src/app/              # shell, routing, providers
│   ├── src/features/         # feature modules
│   ├── src/shared/           # shared UI, hooks, API client
│   ├── nginx.conf            # SPA fallback + CSP __API_ORIGIN__
│   └── Dockerfile            # node build → nginx on :8080
├── deploy/cloudrun/          # deploy.sh (canary + traffic gate) + README
├── docker-compose.local.yml  # Local profile: API :8000, web :8090, SQLite
├── .env.example              # env template (never commit .env)
├── data/raw_files/           # local file storage for the plain-venv path
└── docs_wiki/                # architecture, operations, deployment notes
```

---

## Build / Dev Commands

### Backend (run from `backend/` with venv active)

```powershell
# Activate virtual environment (Windows PowerShell)
..\myenv\Scripts\Activate.ps1

# Install dependencies
pip install -r requirements.txt

# Start dev server (auto-reload)
uvicorn app.main:app --reload --port 8000

# Database management (no Alembic in this fork)
python scripts/seed_demo_db.py   # Rebuild backend/data/demo.db (SQLite demo slice)
python scripts/set_demo_password.py --email you@example.com   # Set a demo login password
python scripts/init_db.py        # DESTRUCTIVE: drops & recreates all tables (dev ONLY)
python scripts/verify_data.py    # Verify data integrity
python scripts/verify_llm_cost_guards.py   # 9 checks: cached analysis, retry bound, daily budget
```

### Frontend (run from `frontend/`)

```powershell
npm install
npm run dev      # Vite dev server on port 3000 (proxies /api to :8000)
npm run build    # Production build → dist/
npm run preview  # Preview production build
npm run lint     # ESLint (zero warnings tolerance)
```

---

## Test Commands

### Run all backend tests

```powershell
# From backend/ with venv active — there is no CI, this is the release check
$env:GEMINI_MOCK_MODE="true"; $env:CI_SKIP_DB_VALIDATION="true"; $env:SECRET_KEY="test_secret_key_at_least_32_characters_long_for_signing_jwt"
pytest tests/ -q --ignore=tests/test_api.py    # Quiet (canonical)
pytest tests/ -v                               # Verbose
```

### Run a single test file

```powershell
pytest tests/test_parsing.py -v        # Unit tests (no server needed)
pytest tests/test_security_perimeter.py -v
```

### Run a single test function

```powershell
pytest tests/test_parsing.py::test_text_extraction -v
pytest tests/test_parsing.py::test_skill_mapping -v

# Show print() output
pytest tests/test_parsing.py::test_cgpa_normalization -v -s
```

### Notes on tests

- `test_parsing.py` — pure unit tests; no server required.
- `test_rag_concurrency.py` — uses `unittest.mock` + `tempfile`; no external dependencies.
- `test_security_perimeter.py`, `test_interview_abandon.py`, `test_credit_durability.py`,
  `test_code_hardening.py`, `test_evaluation_recovery.py`, `test_env_validation.py`,
  `test_migrations.py`, `test_security_followups.py` — sqlite/TestClient regression suites
  added by the completion cycle (auth perimeter, BOLA, credits atomicity/refunds, code
  lockouts, abandon HMAC flow, evaluation retry, env validation, migration chain).
- `test_interview.py`, `test_learning_path.py`, `test_recommendation_fallback.py`,
  `test_recommendation_system.py` — restored to CI; run against the in-memory SQLite stub
  created by `db.py` when `CI_SKIP_DB_VALIDATION=true` (shared DB, schema auto-created).
- `test_retrieval_rerank.py` — staged-pipeline tests: TF-IDF retrieval (rank order,
  lenient hard filters, top-100 bound, no network), reranking (diversity cap,
  freshness, gap signals), and the `purpose` parameter (`jobs`/`skill_gaps`/`digest`).
  Golden proof scripts: `scripts/golden_capture.py` (saves pre-refactor full-ranking
  output to `tests/golden_recommendations.json`) + `scripts/golden_verify.py`
  (retrieval recall ≥95%, stable ranking order).
- `test_api.py` — a single live-key OpenCode connectivity smoke test only; it is NOT an
  integration suite and is the ONLY module excluded from CI.
- `probe_semantic_indexing_strategy.py` and `probe_smtp_password_reset.py` (in `backend/tests/`) are interactive
  CLI probe scripts (collect zero pytest tests); run manually, never via pytest.
- This fork has no Alembic; the demo schema is created by SQLAlchemy at boot and the SQLite file is seeded by `backend/scripts/seed_demo_db.py`
  service container (idempotency + real PG DDL coverage). See `.github/workflows/ci-cd.yml`.
- Set `GEMINI_MOCK_MODE=true` in `.env` to stub LLM calls during testing.

### Frontend tests (Vitest + React Testing Library)

```powershell
# From frontend/
npm test          # Single run (release gate)
npm run test:watch
```

- Config: `vitest.config.mjs` (jsdom, `@` → `src/` alias, setup at `src/test/setup.js`).
- Mock the HTTP boundary with `vi.mock('../config/api', ...)`; never mock component internals.
- framer-motion is globally mocked as passthrough in setup.js (AnimatePresence portals do
  not mount under jsdom; animation is not under test).

---

## Code Style — Python (Backend)

### Formatting & tooling

- No Black/isort enforced; follow existing style (4-space indent, ~100 char line length).
- Pyright is configured but all type errors are suppressed in `pyrightconfig.json` (SQLAlchemy compatibility).
- Add `# pyright: reportAttributeAccessIssue=false` at module top only when needed for ORM descriptors.

### Imports

```python
# Order: stdlib → third-party → local (relative)
import json
from pathlib import Path
from typing import Optional, List, Dict, Any, Tuple

from fastapi import HTTPException, Depends
import sqlalchemy

from ..routers.deps import get_db
from ..db import User, Applicant
from ..constants import CREDIT_CONFIG
```

Always use **relative imports** within the `resume_pipeline` package.

### Type hints

- All function signatures must have type annotations.
- Use `Optional[X]`, `List[X]`, `Dict[str, Any]` from `typing` (not bare `X | None` except in `config.py`).
- Pydantic v2 models use `Field()`, `EmailStr`, `Optional`, `List`.

### Naming

| Kind | Convention | Example |
|---|---|---|
| Files/modules | `snake_case` | `parse_service.py` |
| Classes | `PascalCase` | `ResumeParserService` |
| Functions/methods | `snake_case` | `get_current_user()` |
| Variables | `snake_case` | `applicant_id` |
| Constants | `UPPER_SNAKE_CASE` | `RECOMMENDATION_WEIGHTS` |
| Pydantic schemas | `PascalCase` + suffix | `JobCreate`, `JobResponse` |
| SQLAlchemy models | `PascalCase` singular | `CollegeApplicabilityLog` |
| Enum values | `UPPER_SNAKE_CASE` | `UserRole.STUDENT` |

### Error handling

- Raise `HTTPException(status_code=..., detail="...")` for all API errors.
- Use `try/finally` to ensure `db.close()` is always called.
- Log with `logger.error(f"...")` before raising or returning a safe default.
- Credit eligibility failures → `HTTPException(402)`.
- JWT failures → `HTTPException(401)` with `WWW-Authenticate: Bearer`.
- Never silently swallow exceptions; either log+raise or log+return safe default.

### Database patterns

- Use `joinedload` to avoid N+1 queries when accessing related models.
- New routes go in `app/routers/` (one module per domain, shared helpers in `routers/deps.py`) with `@require_role('student'|'employer'|'college')` guard; `main.py` only wires routers and startup/shutdown.
- Extend `app/db/` for new models; update `app/schemas.py` for new Pydantic shapes.
- Tune weights/costs in `config.py` module constants (the former `constants.py` was merged there), not inline.

---

## Code Style — JavaScript (Frontend)

### Imports

```javascript
// Order: React → third-party → internal (all relative paths)
import React, { useState, useEffect } from 'react'
import { useNavigate, Link } from 'react-router-dom'
import { motion } from 'framer-motion'
import { Briefcase } from 'lucide-react'
import api from '../config/api'
import { ANIMATION_DELAYS } from '../config/constants'
import { useToast } from '../hooks/useToast'
import StatusBadge from '../components/StatusBadge'
```

- No path aliases (`@/`) — use relative paths only.
- No TypeScript; `@types/react` is present only for IDE intellisense.
- No PropTypes used.

### Naming

| Kind | Convention | Example |
|---|---|---|
| Component files | `PascalCase` | `StudentDashboard.jsx` |
| Hook files | `camelCase` | `useAuth.js`, `useToast.js` |
| Utility files | `camelCase` | `apiRetry.js`, `secureStorage.js` |
| Config files | `camelCase` | `api.js`, `constants.js` |
| React components | `PascalCase` function | `export default function StudentDashboard()` |
| Hooks | `use` prefix | `useAuth`, `useOptimistic` |
| State/variables | `camelCase` | `applicantData`, `uploadLoading` |
| JS Constants | `UPPER_SNAKE_CASE` | `ANIMATION_DELAYS`, `API_TIMEOUTS` |
| Event handlers | `handle` prefix | `handleReset`, `handleChange` |

### Component patterns

- Functional components with hooks only — no class components (except `ErrorBoundary`).
- Default exports for pages and components; named exports for hooks and utilities.
- Framer Motion for all animations; use `ANIMATION_DELAYS` from `constants.js`.
- Lucide React for icons.

### Error handling

- `ErrorBoundary` wraps the entire app — catches render errors.
- Axios interceptors handle 401 (clear session + redirect) and 5xx/429 globally.
- Hooks return `{ success: false, error }` on failure — never throw from hooks.
- `apiRetry.js` applies exponential backoff (3 retries, 1s→10s) for transient errors.
- Surface errors to users via `useToast`, not `alert()`.
- Use `console.error()` for frontend error logging.

---

## Key Environment Variables

| Variable | Purpose |
|---|---|
| `OPENCODE_API_KEY` | All chat/explanation workloads (interview, learning paths, RAG answers) via `llm_router`; parsing is offline and needs no key |
| `GCP_PROJECT` | Container entrypoint switch: set on GCP → load secrets from Secret Manager; unset → local `.env` passthrough |
| `GEMINI_MOCK_MODE=true` | Stub LLM calls (interview/RAG) — use for testing without API calls |
| `PG_DSN` | Full DB connection string (`postgresql+psycopg2://...`); falls back to SQLite in-memory if `PG_HOST` not set |
| `PG_HOST` / `PG_PORT` / `PG_USER` / `PG_PASSWORD` / `PG_DB` | Discrete PostgreSQL connection fields (alternative to `PG_DSN`) |
| `SECRET_KEY` | JWT signing (min 32 chars) |
| `GMAIL_USER` / `GMAIL_APP_PASSWORD` | Email verification via Gmail SMTP |
| `GROQ_API_KEY` | Interview generation/evaluation + learning-path structuring via `llm_router` (optional; degrades gracefully when unset) |
| `VITE_API_URL` | Frontend production API base URL |

---

## Critical Conventions

- **ID types**: External `applicant_id` is `app_<uuid>` (string). Many endpoints (e.g., recommendations) require the integer DB id (`db_applicant_id`). Never confuse them.
- **Job visibility**: Jobs must have `status='approved'` AND `expires_at > now` to appear publicly.
- **Skill matching**: Word-boundary regex (`\bPython\b`) for skill names ≥ 3 chars; exact match for shorter.
- **Credits**: Always call `CreditService.check_eligibility()` before executing premium features; call `spend_credits()` only after success.
- **File storage**: All file writes go under `data/raw_files/app_<uuid>/`; update `metadata.json` when user-provided fields affect parsing.
- **CORS origins**: `http://localhost:3000`, `http://localhost:5173`, `https://career-guidance-frontend-pcjn.onrender.com` — keep Vite proxy config and Render `CORS_ORIGINS` env var aligned when adding new domains.
- **Recommendation weights**: Tuned constants live in `config.py` (the former `constants.py` was merged there); do not hardcode new weights inline.

---

## Production Deployment

### Deployed Services

| Component | Host / Provider | Details / Settings |
|---|---|---|
| Frontend (React) | Cloud Run `careersync-web` | nginx image in Artifact Registry, port 8080 |
| Backend (FastAPI) | Cloud Run `careersync-api` (demo) / GCE VM (production) | Docker Hub image, SQLite + Litestream on the demo |
| Database | SQLite file + Litestream (demo) / Supabase Postgres (production) | Demo: `DB_BACKEND=sqlite`, replicated to `gs://careersync-demo-uploads/sqlite` |

### API service (Cloud Run)

- **Deployment**: `deploy/cloudrun/deploy.sh` — builds and pushes the image, deploys a revision with `--no-traffic` behind a canary tag, health-checks `/health` and `/health/deep`, then shifts traffic and rolls back if the shift does not serve 200.
- **Port**: container listens on `8080` (`PORT` is reserved by Cloud Run and must never be set in the env file).
- **Limits**: `--max-instances=1` is mandatory — the SQLite file lives in `/tmp` per instance, and Litestream replicates it to `gs://careersync-demo-uploads/sqlite`.
- **`PG_DSN` is NOT set**: derived from `PG_*` inside `config.py` using `quote_plus`; `DB_BACKEND=sqlite` swaps it for `sqlite:///$SQLITE_PATH`.

### Web service (Cloud Run)

- **Build**: `frontend/Dockerfile` — node:22-alpine builds the SPA, nginx:1.27-alpine serves it on port 8080 as a non-root user.
- **SPA routing**: nginx `try_files … /index.html`; there is no `vercel.json` in this fork (Vercel was retired for the demo).
- **`VITE_API_URL`**: baked at image build time with the Cloud Run API URL; `frontend/nginx.conf` also templates it into the CSP `connect-src` (`__API_ORIGIN__`), which is what made login work after the CSP blocked it.

### Database

- **Demo**: SQLite file (`DB_BACKEND=sqlite`, `SQLITE_PATH=/tmp/careersync.db`), seeded from `backend/data/demo.db`, restored from the Litestream replica on cold start.
- **Production**: managed Postgres reached through `PG_*` (Supabase pooler on 5432/6543). Credentials come from Secret Manager, never from a file on the box.
- **Schema**: created by SQLAlchemy at boot (`Base.metadata.create_all`). There is **no Alembic** in this fork — no `alembic.ini`, no migrations directory. `scripts/init_db.py` drops and recreates everything and is dev-only.

### Key Deployment Conventions

- **`config.py`** uses `model_config = SettingsConfigDict(env_file=None)` — pydantic-settings loads from OS environment variables injected into the container/shell on production.
- **`db/`** uses `SQLAlchemy URL.create()` for Supabase connections to avoid string-parsing issues with special characters in passwords.
- **`IS_SUPABASE`** flag in `config.py` is auto-detected from `PG_HOST` containing `supabase.co` or `supabase.com`; controls SSL mode and startup behaviour.
- **Docker build context** is `backend/` (`-f backend/Dockerfile backend`); `COPY` paths are relative to it (`app/`, `requirements.txt`).
- **Do not bake `.env` into the Docker image** — `.dockerignore` at repo root excludes it.

### Common Deployment Pitfalls

- Using the wrong Supabase pooler region (e.g. `aws-0-us-east-1` instead of `aws-1-ap-south-1`) → `FATAL: Tenant or user not found`.
- Setting `PG_DSN` as an environment variable with special chars in the password → causes a malformed DSN. Always use the individual `PG_*` fields instead.
- Adding a new frontend domain without updating `CORS_ORIGINS` on the backend → API calls blocked by CORS.

---

## Common Pitfalls

- Passing string `applicant_id` where an integer DB id is expected.
- Missing `.env` values (`OPENCODE_API_KEY` for chat/RAG/interview, PostgreSQL credentials) — DB init fails silently or stubs features. Resume parsing itself is offline and needs no API key.
- Running integration tests without the backend server — use `GEMINI_MOCK_MODE=true` and start `uvicorn` first.
- N+1 queries — always use `joinedload` when loading relations in SQLAlchemy.
- Rate limiting is in-memory (`defaultdict(list)` in `routers/deps.py`) — not safe for multi-process deployments.
