# AGENTS.md — working agreement for this repository

> Read this before changing anything. It is deliberately short: the system description lives
> in [`docs/`](docs/README.md), and this file covers how to work here, not what the code is.
>
> Start with [`docs/reference/status.md`](docs/reference/status.md) before claiming a feature
> works, and [`docs/architecture/overview.md`](docs/architecture/overview.md) before
> changing one.

---

## What this repo is

A FastAPI backend (`backend/`, entry `app.main:app`) plus a React 18 + Vite frontend
(`frontend/`), packaged as the **demo profile**: one Cloud Run instance serving a seeded
SQLite database.

Two environments exist and must never be conflated:

| | This repo (demo) | Production (separate repo, `D:/Projects/CareerSync`) |
|---|---|---|
| Host | Cloud Run `careersync-api` + `careersync-web` | GCE Spot VM, `us-central1-a` |
| Database | SQLite in `/tmp`, replicated by Litestream | Supabase PostgreSQL |
| Git | `master`, pushed to `origin` (GitHub) | `main`, has a remote |
| Backend layout | `backend/app/` | its own layout, ported by file copy, never merged |

GitHub Actions CI (`.github/workflows/ci.yml`) runs `repo-hygiene` (pre-commit `check-yaml`, `check-json`, `check-merge-conflict`, `detect-private-key`, plus `bash -n` and `shellcheck` across `deploy/cloudrun/*.sh`), backend tests on Python 3.11/3.12 via `.github/workflows/_verify-backend.yml`, backend and frontend container `/health` checks, and frontend verification via `.github/workflows/_verify-frontend.yml` (`frontend-checks` for lint, unit tests, static `audit:feedback`, and build in parallel with `frontend-browser-checks` for `audit:failures` and `test:e2e` against `vite preview`) on every pull request targeting `master` and every push to `master`. Cloud Run releases are manual: trigger `.github/workflows/release-cloudrun.yml` with `workflow_dispatch`; it shares `.github/workflows/_verify-backend.yml` and `.github/workflows/_verify-frontend.yml` with CI as release gates, builds the images, and executes the traffic-gated rollout via `deploy/cloudrun/deploy.sh`. Run the matching commands locally before pushing or releasing.

## Commands

Backend, from `backend/`:

```powershell
python -m venv .venv; .\.venv\Scripts\Activate.ps1
pip install -r requirements.lock
python -m app.db.alembic_bootstrap       # once per database; the container entrypoint does it
uvicorn app.main:app --reload --port 8000

$env:DB_BACKEND="sqlite"; $env:SQLITE_PATH="data/demo.db"; python scripts/seed_demo_db.py
python -m scripts.set_demo_password data/demo.db "your-password"   # positional args, no flags
python scripts/init_db.py                                          # DESTRUCTIVE, dev only
```

Frontend, from `frontend/`: `npm install`, `npm run dev` (:3000), `npm run lint`, `npm test`,
`npm run audit:feedback`, `npm run audit:failures` (uses 4 concurrent workers by default;
override with `--concurrency=<n>` or `AUDIT_CONCURRENCY=<n>`, e.g. `--concurrency=1` for
serial debugging), `npm run build`, `npm run preview`, `npm run test:e2e`.

Release gate checks (identical to `.github/workflows/release-cloudrun.yml`, which shares
`.github/workflows/_verify-backend.yml` and `.github/workflows/_verify-frontend.yml` with
`.github/workflows/ci.yml`). Install `backend/requirements-dev.lock` on Python 3.11 to match
the container runtime; CI and releases also verify that `backend/requirements.lock` and
`backend/requirements-dev.lock` have not drifted from `backend/requirements.txt` and
`backend/requirements-dev.txt`.

Lockfiles (regenerate for Linux Python 3.11 whenever `backend/requirements.txt` or
`backend/requirements-dev.txt` changes):

```bash
docker run --rm -v "$(pwd)/backend:/work" -w /work python:3.11-slim bash -euo pipefail -c "
  pip install --no-cache-dir -q pip-tools &&
  pip-compile --no-emit-index-url --strip-extras --output-file=requirements.lock requirements.txt &&
  pip-compile --no-emit-index-url --strip-extras -c requirements.lock --output-file=requirements-dev.lock requirements-dev.txt
"
```


```powershell
# Backend + docs guard (from backend/; tests/test_docs.py runs inside this suite)
cd backend
pip install -r requirements-dev.lock
ruff check .
ruff format --check .
$env:CI_SKIP_DB_VALIDATION="true"
$env:SECRET_KEY="test_secret_key_at_least_32_characters_long_for_signing_jwt"
pytest tests/ -q --ignore=tests/test_api.py

# Frontend release gates (from frontend/; install Chromium once with `npx playwright install chromium`)
cd frontend
npm ci
npm run lint
npm test
npm run audit:feedback
npm run audit:failures                   # default 4 workers; override via -- --concurrency=<n> or AUDIT_CONCURRENCY=<n>
npm run build
# In one terminal: npm run preview -- --host 127.0.0.1 --port 4173
# In another terminal:
$env:E2E_BASE_URL="http://127.0.0.1:4173"; npm run test:e2e
```

Verify Python 3.11 parity (including lockfile drift) and both container images locally (matching CI and release):

```bash
# Python 3.11 backend test run in Linux container
docker run --rm -v "$(pwd):/repo" -w /repo/backend \
  -e CI_SKIP_DB_VALIDATION=true \
  -e SECRET_KEY=test_secret_key_at_least_32_characters_long_for_signing_jwt \
  python:3.11-slim bash -euo pipefail -c "
    pip install --no-cache-dir -r requirements-dev.lock &&
    ruff check . &&
    ruff format --check . &&
    pytest tests/ -q --ignore=tests/test_api.py
  "

# Repo hygiene hooks and Cloud Run shell syntax/lint (matching CI repo-hygiene)
for hook in check-yaml check-json check-merge-conflict detect-private-key; do
  pre-commit run "$hook" --all-files
done
for script in deploy/cloudrun/*.sh; do bash -n "$script"; done
shellcheck deploy/cloudrun/*.sh

# GitHub Actions SHA-pinning check (matching CI and pre-commit)
python backend/scripts/check_workflow_pinning.py

# Container builds (same targets as .github/workflows/ci.yml)
docker build -t careersync-backend backend/
docker build --build-arg VITE_API_URL=http://localhost:8000 -t careersync-web frontend/
```

`tests/test_api.py` is a live-key smoke test and is excluded on purpose. The suite list and
what each file protects: [`docs/operations/testing.md`](docs/operations/testing.md).

Docs, from `backend/` (`tests/test_docs.py` also runs inside the full backend pytest run):

```powershell
python scripts/docs_guard.py --write   # regenerate docs/reference/api.md after route changes
pytest tests/test_docs.py -q           # broken paths, dead links, API drift, retired terms
```

## Non-negotiables

Violating one of these is a bug even if the feature appears to work.

1. **Two applicant identifiers.** `applicant_id` is the opaque string `app_<32 hex>` the API
   exposes; `applicants.id` is the integer foreign keys need. Never pass one where the other
   belongs — some endpoints resolve either, several accept only one.
2. **Job visibility** requires `status='approved'` and an unexpired listing — the predicate is
   `expires_at IS NULL OR expires_at > now`, and it lives in `active_job_criteria` in
   `backend/app/db/helpers.py`. Use that helper rather than re-writing the filter.
3. **Credits**: `check_eligibility()` before the work, then charge through
   `charge_for_success()` (the work is persisted first) or `charge_for_attempt()`
   (charge first, with a compensating refund on failure) — never by calling `spend_credits()`
   directly. The daily/weekly caps are enforced inside `spend_credits()` with conditional
   updates, not only by the advisory eligibility check; a retried paid operation passes an
   `idempotency_key` so it cannot debit twice. Live interviews charge the flat
   `LIVE_INTERVIEW_COST` (10) once at session create: reusing a CREATED/ACTIVE session
   never charges again, and turns/copilot carry no per-turn charge.
4. **Parsing is offline.** `backend/app/resume/` must not call an LLM or the network. It is
   the one feature that has to work with no provider key.
5. **Authorisation is not authentication.** Applicant-scoped endpoints call
   `authorize_applicant_access`; a student only ever reaches their own rows.
   (Live-interview and learning-path generation routes resolve ownership through
   `get_owned_live_session` in `backend/app/live_interview/common.py` instead —
   unknown id 404 before ownership 403.)
6. **One instance only.** SQLite lives in `/tmp`; `--max-instances=1` is a correctness
   constraint, and writes are disposable.
7. **Nothing runs after the response.** Cloud Run throttles CPU to ~0 once a response is sent,
   so a thread or `BackgroundTask` started in a request will not finish. Do the work inside the
   request or make it an offline script — never a fire-and-forget thread. Live-interview
   debrief grading therefore runs inside `GET /debrief` polls, never in a background task.
   Details and the decisions behind this: [`docs/architecture/serverless-decisions.md`](docs/architecture/serverless-decisions.md).
8. **Schema changes are migrations.** Add a revision under `backend/alembic/versions/` and the
   matching model change; the container entrypoint migrates, and startup only verifies that
   `alembic_version` is at `SCHEMA_HEAD`. Never run DDL from the application lifespan.
9. **The live interviewer is deterministic code.** The phase machine
   (`backend/app/live_interview/machine.py`) decides pacing, probes and hints; the LLM only
   phrases the directive, no scores or praise are emitted mid-interview, and the copilot is
   coach-mode (hints only, never the full solution). Code execution stays disabled (503, Run
   hidden) until `RUNNER_URL` is set, and debrief grading must not penalise the absence of
   runs while it is disabled.

## Code style

**Python** — relative imports inside `app`; type hints on every signature; 4-space indent,
100 columns. Linting and formatting are enforced by Ruff (`backend/pyproject.toml`, Python 3.11
target) via `ruff check .`, `ruff format --check .`, and the root `.pre-commit-config.yaml`
(`pre-commit install` once per clone, or run all hooks on demand with `pre-commit run --all-files`).

## Code Quality & Maintainability

Write the simplest code that solves the problem cleanly. Before writing new helpers or components, search the codebase for an existing one you can reuse.

- **Keep it simple:** Prefer flat control flow, early returns, and small focused functions. Do not add wrapper classes, factories, or abstractions for single-use logic.
- **Avoid duplication, not clarity:** Reuse existing utilities instead of copy-pasting logic across files. Extract shared helpers when logic is genuinely repeated—do not create speculative abstractions for one-off code.
- **Delete dead code:** Remove unused imports, variables, unreachable branches, obsolete helpers, and commented-out blocks in any file you touch. Do not leave legacy shims or unused fallbacks unless explicitly asked.
- **No unnecessary `try/catch`:** Only catch errors at real boundaries where you can meaningfully recover, clean up resources, or translate them into a domain/API error. Never swallow errors, log-and-rethrow without adding value, or wrap internal logic that should fail loudly.
- **Trust validated boundaries:** Skip redundant null checks, type checks, and fallback defaults for data already guaranteed by types, schemas, or upstream validation.
- **Keep scope tight:** Leave files you touch cleaner than you found them, without sneaking in unrelated refactors outside the current task.

```python
import json
from typing import Optional, List, Dict

from ..routers.deps import get_db
from ..config import settings
```

- Errors: raise `HTTPException(status_code=..., detail=...)`. 401 auth, 402 credits,
  403 ownership, 409 state, 429 throttled. Never swallow silently — log and raise, or log and
  return a safe default.
- Relations: `joinedload` when a list endpoint reads related rows; an N+1 is a regression.
- Tunables: `backend/app/config.py` only. Scoring weights live in
  `backend/app/recommendation/aggregator.py` and `reranking.py`.

**JavaScript** — no TypeScript, no PropTypes, relative imports (the `@` alias exists only for
Vitest). Components are PascalCase files with hooks; default-export pages and components,
named-export hooks and utilities. Errors surface through `useToast`, never `alert()`.

## Where code goes

| Adding… | Put it in |
|---|---|
| An endpoint | the domain module under `backend/app/routers/`, then regenerate the API reference (live-interview endpoints live in `backend/app/live_interview/` instead; the learning-path trigger keeps its legacy `/api/interview/generate-learning-path/{id}` path in `backend/app/learning/router.py`) |
| A setting | `backend/app/config.py`, and document it in `docs/operations/configuration.md` |
| A table or column | `backend/app/db/` plus an Alembic revision under `backend/alembic/versions/`, then reseed the demo database |
| A shape | `backend/app/schemas.py` (live-interview request/response models: `backend/app/live_interview/schemas.py`) |
| A scoring change | `backend/app/recommendation/` and the golden scripts |
| A feature page | `frontend/src/features/<feature>/` |

## Documentation rule

A change that makes a document wrong must fix that document in the same change. Specifically:

- route added, moved or removed → `python scripts/docs_guard.py --write`
- behaviour changed → the relevant page under `docs/`, and `docs/reference/status.md` if it
  changes what is implemented
- new setting → `docs/operations/configuration.md`
- new document → link it from `docs/README.md`, or the guard fails

Point-in-time reports are not kept in the tree — git history holds them. Do not add audit
logs, progress logs or briefing files.

## Working rules

- **Ask before shipping.** Nothing gets pushed or deployed without an explicit go-ahead.
- **Report measured state.** Quote the command you ran and what it returned; do not claim a
  deploy is healthy without `/health/deep` returning 200.
- **Be honest about gaps.** If something is mocked, partial or deferred, say so and keep
  `docs/reference/status.md` correct.
- **Do not treat the demo database as durable.** It is copied to `/tmp` and resets on recycle.
