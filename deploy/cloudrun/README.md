# Cloud Run deploy (CareerSync demo)

Two services, one image each. No VM, no Caddy, no DuckDNS, no static IP.

| Service | Image | Port | Notes |
|---|---|---|---|
| `careersync-api` | `resume_pipeline/Dockerfile` | 8080 | FastAPI, 2 GiB / 1 vCPU, concurrency 20, 0–5 instances |
| `careersync-web` | `frontend/Dockerfile` | 8080 | nginx serving the built SPA, `VITE_API_URL` baked at build |

`deploy.sh` is **one-shot and idempotent** — rerun it for every release. It
creates the queue, SAs, bucket and repo if missing, builds both images, deploys
the API, then the web, then rewrites the API env with the final URLs (CORS,
OAuth redirect base, Cloud Tasks audience).

## One-time prerequisites

1. `gcloud auth login` on a machine with Docker running.
2. Secrets already present in Secret Manager, named exactly:
   `PG_PASSWORD`, `SECRET_KEY`, `ADMIN_PASSWORD`, `OPENCODE_API_KEY`,
   `GROQ_API_KEY`, `GOOGLE_API_KEY`, `GOOGLE_SEARCH_API_KEY`,
   `GOOGLE_CLIENT_SECRET`, `GMAIL_APP_PASSWORD`, `YOUTUBE_DATA_API_KEY`.
   Create any missing one with `gcloud secrets create NAME --data-file=-`.
3. The repo-root `.env` exists (git-ignored). The script reads it **only** for
   non-secret config — hostnames, ids, model names — into
   `deploy/cloudrun/.generated/env.api.yaml`. It never reads or prints secret
   values; secrets reach the container through `--set-secrets`.
4. In Google Cloud Console, add the redirect URI the script prints at the end:
   `https://<api-url>/api/auth/google/callback`.

## Run

```bash
./deploy/cloudrun/deploy.sh                 # docker build + push locally
BUILD=cloudbuild ./deploy/cloudrun/deploy.sh  # API image built by Cloud Build
```

Overridables: `PROJECT`, `REGION`, `REPO`, `API_SERVICE`, `WEB_SERVICE`,
`QUEUE`, `RUN_SA`, `TASKS_SA`, `GCS_BUCKET`, `TAG`, `MAX_INSTANCES`.

## Why the shape is what it is

- **`CLOUD_TASKS_ENABLED=true`** — resume parsing is dispatched to Cloud Tasks
  and executed by `POST /internal/parse` inside a real request. Without this,
  CPU throttling after the upload response silently stalls the parse.
- **`CLOUD_TASKS_TARGET_URL` must equal the Cloud Run service URL exactly** —
  it is the OIDC audience the task token is verified against.
- **`STORAGE_BACKEND=gcs`** — Cloud Run has no gcsfuse; `FILE_STORAGE_PATH`
  points at `/tmp` scratch and the GCS client handles persistence. The runtime
  SA needs `roles/storage.objectAdmin` on the bucket.
- **Pool caps** `PG_POOL_SIZE=2 / PG_MAX_OVERFLOW=3` — 5 instances × 5 = 25
  connections max against the shared Supabase instance.
- **`RATE_LIMIT_DB_BACKED=true`** — AI pacing and the breaker live in
  `rate_limit_state`, so instances share one budget.
- **No `--no-cpu-throttling`** — not needed once parsing is out of
  BackgroundTasks, which keeps scale-to-zero economics.

## Verify after deploy

```bash
curl -fsS "$API_URL/health"
curl -fsS -o /dev/null -w '%{http_code}\n' -X POST "$API_URL/internal/parse"   # expect 404
curl -fsS "$WEB_URL/health"                                                    # expect ok
```

Then in the browser: log in, upload a resume, poll the applicant until the parse
lands, open an interview and confirm the SSE stream answers. Cold start from
idle is the one number to record — it is unmeasured until the first deploy.

## Known gaps

- First boot on the shared DB adds `rate_limit_state` (additive, `create_all`).
- Uploads made against the VM live under `gs://<bucket>/raw_files/…`; the GCS
  backend reads `resumes/<id>/…`. Copy them across if pre-existing applicants
  must resolve their files — command printed at the end of the script.
