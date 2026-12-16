# CareerSync

Career guidance for students: parse a resume offline, match it against approved jobs,
practise interviews, and turn skill gaps into a learning roadmap.

This checkout is the **demo profile** — a single-instance Cloud Run deployment serving a
seeded SQLite database. It is honest about what that means: writes live in the instance's
`/tmp` and reset when it recycles. It is not production storage, and the hosted instance is
disposable by design.

Production is a separate repository on a GCE VM with Supabase PostgreSQL. The two share no
git history; porting a change between them is a file copy.

---

## What it does

| Feature | Reality |
|---|---|
| Resume parsing | Fully offline rule-based pipeline. No LLM, no network, no provider key needed. |
| Job matching | Staged retrieval → ranking → reranking over approved, unexpired jobs, with a 24-hour refresh cooldown. |
| Live mock interviews | Voice-first live coding sessions: a deterministic interviewer streamed over SSE (coach-mode copilot, silent code/telemetry snapshots), with a poll-graded debrief; code execution stays disabled until a runner service is configured. |
| Learning paths | Skill gaps from an interview become a roadmap; videos come from the YouTube Data API when a key is present. |
| Credits | Premium features are metered; spends are atomic and refunded on failure. |

Per-feature truth — including what is partial, missing or deferred — is in
[docs/reference/status.md](docs/reference/status.md). Read it before trusting any claim about
this codebase.

## Quick start

The fastest path needs only Docker:

```powershell
docker compose -f docker-compose.local.yml up --build
# API  http://localhost:8000
# Web  http://localhost:8090
```

Writes reset when the container is recreated, because SQLite lives in `/tmp`.

### Without Docker

Backend (Python 3.12 locally, `python:3.11-slim` in the image — code must suit both):

```powershell
cd backend
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
python -m app.db.alembic_bootstrap   # once per database; the container entrypoint does it
uvicorn app.main:app --reload --port 8000
```

The seeded rows live in `backend/data/demo.db`; copy it to your `SQLITE_PATH` before the
bootstrap if you want the demo data rather than an empty schema (the full walkthrough is
[docs/operations/local-development.md](docs/operations/local-development.md)).

Frontend (separate terminal):

```powershell
cd frontend
npm install
npm run dev      # http://localhost:3000, proxies /api, /upload, /parse to :8000
```

Configure with a single `.env` at the repository root; the backend loads it from there. Every
setting, its default, and what degrades without it: [docs/operations/configuration.md](docs/operations/configuration.md).

Useful database commands (run from `backend/`):

```powershell
# Rebuild the SQLite demo slice. Reads the SOURCE through PG_*, and refuses to
# run unless the target is SQLite. It adds rows; it does not clear the file.
$env:DB_BACKEND="sqlite"; $env:SQLITE_PATH="data/demo.db"; python scripts/seed_demo_db.py

# Set a known password on the first student and the admin in that file
python -m scripts.set_demo_password data/demo.db "your-password"
```

`scripts/init_db.py` is destructive on Postgres — it drops the `public` schema, enables
pgvector, then runs the Alembic bootstrap. On the SQLite demo target the schema drop fails with
a warning and the bootstrap still brings the file to head. Dev-only either way.

### Health

| Endpoint | Meaning |
|---|---|
| `GET /health` | Static OK. Platform probes use this so they never flap. |
| `GET /health/deep` | Database round trip, storage probe, schema head and (on SQLite) WAL/free-space check; **503** when any fails. |

## Repository layout

```
backend/            FastAPI package `app` (entry point app.main:app)
  app/routers/      HTTP surface, one module per domain
  app/core/         LLM routing, credits, rate limiting, storage, embeddings
  app/resume/       offline parser        app/recommendation/  matching pipeline
  app/live_interview/  live sessions + SSE  app/learning/        roadmaps
  app/db/           SQLAlchemy models     scripts/             seed, migrate, prove
  tests/            pytest suites         data/demo.db         baked demo snapshot
frontend/           React 18 + Vite 5, feature-first under src/
deploy/cloudrun/    deploy.sh (canary revision, health gate, traffic shift)
docs/               architecture, operations, reference
```

## Tests

GitHub Actions CI (`.github/workflows/ci.yml`) runs the backend pytest suite on Python `3.11`
and `3.12`, verifies both container builds plus `/health` probes, and runs frontend lint,
Vitest, and the production build on every pull request targeting `master` and every push to
`master`. Locally, run the backend suite on Python 3.11 in a venv built from `backend/requirements-dev.lock`
(matching CI/release; Windows can use `backend/requirements-dev.txt` for the platform marker) -
it pins `bcrypt` and installs the optional runtime deps the suites need; a bare interpreter reports environment failures that
look like regressions.

```powershell
# from backend/, with the venv active
pip install -r requirements-dev.lock
$env:CI_SKIP_DB_VALIDATION="true"
$env:SECRET_KEY="test_secret_key_at_least_32_characters_long_for_signing_jwt"
pytest tests/ -q --ignore=tests/test_api.py

# from frontend/
$env:PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD="1"
npm ci
npm run lint
npm test
npm run build
```

Verify both container images locally from the repository root:

```bash
docker build -t careersync-backend backend/
docker build --build-arg VITE_API_URL=http://localhost:8000 -t careersync-web frontend/
```

When updating `backend/requirements.txt` or `backend/requirements-dev.txt`, recompile
`backend/requirements.lock` and `backend/requirements-dev.lock` for Linux Python 3.11 with
`pip-compile` (see `AGENTS.md`).

`tests/test_api.py` needs a live provider key and is excluded on purpose. The
documentation has its own suite (included in the backend CI run): `pytest tests/test_docs.py`
fails when a doc references a file that no longer exists, when a link dies, or when the API
reference drifts from the routers. Details: [docs/operations/testing.md](docs/operations/testing.md).

## Documentation

Start at [docs/README.md](docs/README.md). The short version:

| Question | Answer |
|---|---|
| How is this built? | [docs/architecture/overview.md](docs/architecture/overview.md) |
| Where do I run it? | [docs/operations/local-development.md](docs/operations/local-development.md) |
| Which env var does what? | [docs/operations/configuration.md](docs/operations/configuration.md) |
| How do I deploy or roll back? | [docs/operations/deployment.md](docs/operations/deployment.md) |
| What endpoints exist? | [docs/reference/api.md](docs/reference/api.md) |
| Does feature X work? | [docs/reference/status.md](docs/reference/status.md) |

## Deploying

`deploy/cloudrun/deploy.sh` builds both images, deploys a revision with **no traffic** behind
a tag, health-checks it, then shifts traffic — rolling back if the shift does not serve 200.
The API runs with `--max-instances=1` because a second instance would be a second database.

The script is run deliberately, by a person, with an authenticated `gcloud`. Full procedure
and constraints: [docs/operations/deployment.md](docs/operations/deployment.md).

## License and data

`backend/data/demo.db` is a small coherent slice of production — demo users, jobs,
applicants, credits and parsed records. Uploaded files and the SQLite replica live in the
`careersync-demo-uploads` bucket, never the live application's.
