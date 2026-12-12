# Local development

> The two supported ways to run this checkout on a dev machine — a bare venv and the compose
> stack — with the ports, environment and scripts each one needs. Source of truth:
> `docker-compose.local.yml`, `backend/app/config.py`, `backend/docker-entrypoint.py`,
> `frontend/vite.config.mjs`.

Everything here is the demo profile: one SQLite file, no Postgres server, no task queue. The
same images run on Cloud Run; that side is in [deployment.md](deployment.md), the settings
reference is in [configuration.md](configuration.md), and the routes are in
[../reference/api.md](../reference/api.md).

## Prerequisites

| Requirement | Note |
|---|---|
| Python 3.12 | the image is `python:3.11-slim` (`backend/Dockerfile`); keep code valid on both |
| Node.js | Vite 5; the web image builds on `node:22-alpine` (`frontend/Dockerfile`) |
| Docker Desktop | compose path only |
| A repo-root `.env` | gitignored; `.env.example` lists every key. This checkout already has one |

Two dependencies are worth knowing before the first run. `backend/requirements.txt` is the
runtime set; `backend/requirements-dev.txt` adds `pytest`, `pytest-asyncio` and
`psycopg2-binary`, the last only because `backend/scripts/seed_demo_db.py` reads Postgres. The
embedding stack (ONNX Runtime plus the MiniLM weights) downloads from Hugging Face on first use;
the image pre-bakes it because `backend/app/core/minilm_onnx.py` runs in the Dockerfile.

## Setup

### Path A — bare venv

Run backend commands from `backend/`; a relative `SQLITE_PATH` resolves against the current
directory, not the repository root.

```powershell
cd backend
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements-dev.txt
```

A `.env` copied from `.env.example` already carries the demo profile:

```dotenv
DB_BACKEND=sqlite
SQLITE_PATH=./data/local.db
```

`DB_BACKEND` defaults to `postgres` (`backend/app/config.py`), so an older `.env` that
predates the template — or one carrying only the Postgres block (`PG_HOST` through `PG_DSN`)
— is configured against Postgres, not the SQLite file until those two lines are added. Then
copy the baked seed, which holds 16 users and 20 jobs, and set a password you know on two of
those accounts:

```powershell
Copy-Item data\demo.db data\local.db
python -m scripts.set_demo_password data/local.db "demo-pass-1"
```

`-m` matters. `python scripts/set_demo_password.py` fails with `ModuleNotFoundError: No module
named 'app'`, because Python puts `scripts/` on `sys.path` rather than `backend/`. The script
takes positional arguments — SQLite path, then password — and prints the two accounts it
touched (one student that has applicant rows, one admin). Those two emails plus the password
are the demo logins.

Start the API:

```powershell
uvicorn app.main:app --reload --port 8000
```

In a second terminal, start the web app:

```powershell
cd frontend
npm install
npm run dev
```

`frontend/vite.config.mjs` serves on port 3000 and proxies `/api`, `/upload` and `/parse` to
`VITE_API_BASE_URL`, else `VITE_API_URL`, else `http://localhost:8000`.

### Path B — Docker compose

```powershell
docker compose -f docker-compose.local.yml up --build
```

| Service | URL | What it is |
|---|---|---|
| `backend` | http://localhost:8000 | the API image, one uvicorn worker, SQLite at `/tmp/careersync.db` |
| `frontend` | http://localhost:8090 | nginx serving the built SPA; the container listens on 8080 |

The compose file reads the repo-root `.env` (`env_file:`), then forces the demo profile on top
of it:

| Variable | Value | Why |
|---|---|---|
| `DB_BACKEND` | `sqlite` | there is no Postgres service in this profile |
| `SQLITE_PATH` | `/tmp/careersync.db` | writable copy of the seed on disposable storage |
| `STORAGE_BACKEND` | `local` | uploads go to the filesystem, not GCS |
| `RATE_LIMIT_DB_BACKED` | `true` | limiter state shared through the database |
| `APP_ENV` | `local` | keeps the production-only checks off |
| `GCP_PROJECT` | empty | an entrypoint switch; set, it fetches Secret Manager values and aborts when the client is missing |
| `PORT` | `8000` | listen port inside the container |
| `FILE_STORAGE_PATH` | `/tmp/raw_files` | backed by the named volume `careersync_uploads` |
| `CORS_ORIGINS`, `FRONTEND_URL` | `http://localhost:8090` | the browser origin in this profile; CORS also allows `127.0.0.1:8090` |
| `BACKEND_URL` | `http://localhost:8000` | base for OAuth redirects |

The last three are overridable at compose time through `LOCAL_API_URL`, `LOCAL_CORS_ORIGINS`
and `LOCAL_FRONTEND_URL`.

The backend image bakes `backend/data/demo.db` in as `/app/demo.db`; on first boot
`backend/docker-entrypoint.py` copies it to `/tmp/careersync.db` and runs the Alembic bootstrap.
So you log in with whatever
password that file carries. To set one, do it before building — `scripts/` is excluded from the
image (`backend/.dockerignore`), so the script cannot run inside the container:

```powershell
cd backend
python -m scripts.set_demo_password data/demo.db "demo-pass-1"
cd ..
docker compose -f docker-compose.local.yml up --build
```

### Environment: required versus optional

A working stack needs only the database settings — `DB_BACKEND=sqlite` and a writable
`SQLITE_PATH` for the venv path; compose forces both. Everything listed below degrades one
feature when it is missing; the app still boots, and resume parsing, which is offline, keeps
working without any provider key.

| Variable | Without it |
|---|---|
| `SECRET_KEY` (32+ chars) | tokens are signed with a per-boot key, so every reload logs users out |
| `OPENCODE_API_KEY` | chat and explanation calls raise; interview generation falls back to its question bank, learning paths to the template |
| `GROQ_API_KEY` | `/api/interview/transcribe` answers with "speech-to-text is not configured" |
| `GMAIL_USER`, `GMAIL_APP_PASSWORD` | verification and password-reset email is disabled |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Google sign-in cannot complete |
| `YOUTUBE_DATA_API_KEY` | learning-path video discovery falls back to the template path |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | no admin account is seeded at startup |

There is no task queue. `ASYNC_PARSE_ENABLED` defaults to `True`, so a parse is handed to the
request's `BackgroundTasks`; locally that finishes because the process outlives the response.
On Cloud Run the deployed service sets it to `False` and parses inline.

## Daily commands

| Task | Command |
|---|---|
| Prepare/migrate the database | `python -m app.db.alembic_bootstrap` (from `backend/`; first run or after a pull that adds a revision) |
| Start the API | `uvicorn app.main:app --reload --port 8000` (from `backend/`) |
| Start the web dev server | `npm run dev` (from `frontend/`, port 3000) |
| Start both containers | `docker compose -f docker-compose.local.yml up` |
| Follow container logs | `docker compose -f docker-compose.local.yml logs -f backend` |
| Stop the containers | `docker compose -f docker-compose.local.yml down` |
| Stop and drop uploads | `docker compose -f docker-compose.local.yml down -v` |
| Shallow health probe | `Invoke-RestMethod http://localhost:8000/health` |
| Deep health probe | `Invoke-RestMethod http://localhost:8000/health/deep` |
| Run the test suites | see [testing.md](testing.md) |

`/health` and `/api/health` return `{"status":"ok"}` without touching the database.
`/health/deep` and `/api/health/deep` run one `SELECT 1`, a storage probe, an
`alembic_version`/head check, and (on SQLite) a WAL/free-space probe, answer `503` with
`"status":"degraded"` when any fails, and cache the answer for 30 seconds.

## What runs where

- **API process.** uvicorn serving the `app.main:app` FastAPI app. Compose runs it with one
  worker; the venv path adds `--reload`.
- **Web.** Vite's dev server on 3000, proxying to the API; or nginx on 8080 serving the built
  bundle that compose publishes on 8090.
- **Database.** The single SQLite file named by `SQLITE_PATH`. The schema is versioned with
  Alembic (`backend/alembic/`); run `python -m app.db.alembic_bootstrap` once before the first
  `uvicorn`, and again after a pull that adds a revision. The container entrypoint does this
  automatically.
- **Uploads.** `FILE_STORAGE_PATH`. The venv defaults to `data/raw_files` in the repository;
  compose writes to the `careersync_uploads` volume.
- **Not started locally.** Postgres and Litestream. There is no task queue either: dispatch
  uses the request's `BackgroundTasks`, or parses inline when `ASYNC_PARSE_ENABLED=false`. The
  entrypoint only replicates when `LITESTREAM_REPLICA_URL` is set, and compose leaves it unset.

Writes are container-local. Recreating the container copies the baked seed to `/tmp` again, so
every account, credit balance and application you created is gone. `docker compose restart`
reuses the existing container, which is the one case where `/tmp` survives.

## Pitfalls

- **The default backend is Postgres.** A venv run without `DB_BACKEND=sqlite` is configured
  against whatever `PG_*`/`PG_DSN` the `.env` names. Check the startup log line that reports the
  resolved backend before assuming you are on SQLite.
- **Your shell beats `.env`.** `backend/app/config.py` loads `.env` with `override=False` and
  skips it entirely on Cloud Run/Render, so an exported `DB_BACKEND` wins. Put durable local
  settings in `.env`; use the shell for one-off overrides.
- **`init_db.py` is destructive on Postgres.** It prints a `DESTRUCTIVE` banner, drops the
  `public` schema, recreates it, and then runs the Alembic bootstrap. On SQLite the schema drop
  fails with a warning; the bootstrap still brings the file to head.
- **`seed_demo_db.py` is not a local seeder.** It copies a slice out of a reachable Postgres
  (needs `psycopg2`, refuses unless `DB_BACKEND=sqlite`), appends rows without clearing the
  target, and rewrites job timestamps so the board looks live. Point it at a fresh file.
- **Ports are deliberate.** 3000 is the Vite dev server; compose publishes the web service on
  8090 because 3000 and 3100 are taken on the usual dev machine, and nginx listens on 8080.
- **CORS must list the browser origin.** The default is
  `http://localhost:3000,http://localhost:5173`; compose overrides it with 8090. A browser on any
  other port gets its API calls rejected while `/health` stays green.
- **Keep the seed pristine.** `backend/data/demo.db` is the file baked into the image
  (gitignored through `*.db`); work in `data/local.db` as shown above.
