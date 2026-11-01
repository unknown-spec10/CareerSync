# Cloud Run deploy (CareerSync demo)

Two services, one image each. No VM, no Caddy, no DuckDNS, no Postgres.

| Service | Image | Port | Notes |
|---|---|---|---|
| `careersync-api` | `backend/Dockerfile` | 8080 | FastAPI + baked SQLite file, 2 GiB / 1 vCPU, concurrency 8, **max 1 instance** |
| `careersync-web` | `frontend/Dockerfile` | 8080 | nginx serving the built SPA, `VITE_API_URL` baked at build |

`deploy.sh` is one-shot and idempotent — rerun it for every release. It creates
the runtime service account if missing, builds and pushes both images (API →
Docker Hub, web → Artifact Registry), deploys each revision without traffic
behind a canary tag, health-checks it, then shifts traffic — rolling back if the
shift does not serve 200.

**Registry split (important):** the API image goes to Docker Hub
(`deepdocker2023/careersync-api`); the web image is the only one kept in
Artifact Registry. Cloud Run cannot resolve our public Docker Hub repositories
through `mirror.gcr.io` — every deploy attempt fails with
`Image 'mirror.gcr.io/…' not found`, regardless of tag, digest or manifest
format — so anything it must pull reliably has to live in a GCP registry. API
deploys from Docker Hub succeed on retry because Cloud Run reuses the cached
digest.

## One-time prerequisites

1. `gcloud auth login` on a machine with Docker running.
2. Secrets present in Secret Manager, named exactly:
   `SECRET_KEY`, `ADMIN_PASSWORD`, `OPENCODE_API_KEY`, `GROQ_API_KEY`,
   `GOOGLE_API_KEY`, `GOOGLE_SEARCH_API_KEY`, `GOOGLE_CLIENT_SECRET`,
   `GMAIL_APP_PASSWORD`, `YOUTUBE_DATA_API_KEY`.
   (`PG_PASSWORD` is no longer needed — the demo has no Postgres.)
3. The repo-root `.env` exists (git-ignored). The script reads it **only** for
   non-secret config — client ids, model names — into
   `deploy/cloudrun/.generated/env.api.yaml`.
4. Add the redirect URI the script prints to the Google OAuth client:
   `https://<api-url>/api/auth/google/callback`.

## Run

```bash
./deploy/cloudrun/deploy.sh                    # docker build + push locally
BUILD=cloudbuild ./deploy/cloudrun/deploy.sh   # API image built by Cloud Build
```

Overridables: `PROJECT`, `REGION`, `REPO`, `API_SERVICE`, `WEB_SERVICE`,
`RUN_SA`, `TAG`.

## Why the shape is what it is

- **`DB_BACKEND=sqlite`** — the demo data is a baked snapshot (`backend/data/demo.db`),
  copied to `/tmp` at boot because the image filesystem is read-only. Queries
  cost microseconds instead of a ~160 ms Postgres round trip.
- **`--max-instances=1` is mandatory.** Two instances would each hold their own
  copy of the database. Writes (signups, uploads, credits) live in the
  instance's `/tmp` and are lost when it recycles — that is the demo trade-off.
- **`ASYNC_PARSE_ENABLED=false`** — parsing runs inside the upload request.
  `BackgroundTasks` would be throttled to nothing after the response, and Cloud
  Tasks would need the SDK, a queue and a service account the demo no longer
  ships.
- **`STORAGE_BACKEND=local`, `FILE_STORAGE_PATH=/tmp/raw_files`** — uploads land
  on the instance's ephemeral disk, consistent with the SQLite lifetime.
- Secrets arrive as Cloud Run env vars; the image no longer includes the Google
  Cloud SDKs.

## Verify after deploy

```bash
curl -fsS "$API_URL/health"
curl -fsS "$API_URL/api/jobs" | head -c 200     # seeded rows, not []
curl -fsS "$WEB_URL/health"                     # ok
```

Then in the browser: log in, upload a resume (it parses inline, so the request
takes tens of seconds), open an interview and confirm the SSE stream answers.
Record the cold start from idle — that is the one number still unmeasured.

## Re-seeding the demo data

```bash
cd backend
DB_BACKEND=sqlite SQLITE_PATH=data/demo.db SEED_ROWS=20 python scripts/seed_demo_db.py
```

Reads production through `PG_*` env vars (SELECT only), writes the local file.
Rebuild the image afterwards so the new snapshot is baked in.

## Known gaps

- Demo data is a point-in-time snapshot; nothing syncs back to production.
- No rate limiting across instances is needed (single instance), but the
  DB-backed limiter still works and is left enabled.
