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
| Git | `master`, no remote | `main`, has a remote |
| Backend layout | `backend/app/` | its own layout, ported by file copy, never merged |

There is **no CI**. The pytest and Vitest commands below are the release check; run them.

## Commands

Backend, from `backend/`:

```powershell
python -m venv .venv; .\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
uvicorn app.main:app --reload --port 8000

$env:DB_BACKEND="sqlite"; $env:SQLITE_PATH="data/demo.db"; python scripts/seed_demo_db.py
python scripts/set_demo_password.py data/demo.db "your-password"   # positional args, no flags
python scripts/init_db.py                                          # DESTRUCTIVE, dev only
```

Frontend, from `frontend/`: `npm install`, `npm run dev` (:3000), `npm run build`, `npm run lint`, `npm test`.

Tests — the release gate. Install `backend/requirements-dev.txt` first; the pins there
(`bcrypt`, plus the optional runtime deps) are what make the suite meaningful.

```powershell
cd backend
pip install -r requirements-dev.txt
$env:CI_SKIP_DB_VALIDATION="true"
$env:SECRET_KEY="test_secret_key_at_least_32_characters_long_for_signing_jwt"
pytest tests/ -q --ignore=tests/test_api.py

cd frontend; npm test
```

`tests/test_api.py` is a live-key smoke test and is excluded on purpose. The suite list and
what each file protects: [`docs/operations/testing.md`](docs/operations/testing.md).

Docs, from `backend/`:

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
3. **Credits**: `check_eligibility()` before the work, `spend_credits()` only after success,
   and a refund when the work fails afterwards.
4. **Parsing is offline.** `backend/app/resume/` must not call an LLM or the network. It is
   the one feature that has to work with no provider key.
5. **Authorisation is not authentication.** Applicant-scoped endpoints call
   `authorize_applicant_access`; a student only ever reaches their own rows.
6. **One instance only.** SQLite lives in `/tmp`; `--max-instances=1` is a correctness
   constraint, and writes are disposable.
7. **Nothing runs after the response.** Cloud Run throttles CPU to ~0 once a response is sent,
   so a thread or `BackgroundTask` started in a request will not finish. Do the work inside the
   request or make it an offline script — never a fire-and-forget thread. Details and the
   decisions behind this: [`docs/architecture/serverless-decisions.md`](docs/architecture/serverless-decisions.md).

## Code style

**Python** — relative imports inside `app`; type hints on every signature; 4-space indent,
~100 columns; no formatter is enforced, match the surrounding file.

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
| An endpoint | the domain module under `backend/app/routers/`, then regenerate the API reference |
| A setting | `backend/app/config.py`, and document it in `docs/operations/configuration.md` |
| A table | `backend/app/db/`, then reseed the demo database |
| A shape | `backend/app/schemas.py` |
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
