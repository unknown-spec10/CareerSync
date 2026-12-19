# Deployment

> How the demo reaches Cloud Run via `.github/workflows/release-cloudrun.yml` and
> `deploy/cloudrun/deploy.sh`, what one-time GCP bootstrap is required, and how to get back to
> the previous revision.
> Source of truth: `.github/workflows/release-cloudrun.yml`, `deploy/cloudrun/deploy.sh`,
> `deploy/cloudrun/config.demo.yaml`, `deploy/cloudrun/cleanup-policy.json`,
> `backend/Dockerfile`, `backend/docker-entrypoint.py`, `frontend/Dockerfile`,
> `frontend/nginx.conf`.

## Topology

Two Cloud Run services in `us-central1`, project `gen-lang-client-0977081292` by default. Both
accept unauthenticated traffic; the SPA is public and the API is guarded by JWT.

| Service | Image | Where the image lives | Why there |
|---|---|---|---|
| `careersync-api` | `backend/Dockerfile` | Docker Hub `docker.io/<DOCKERHUB_USERNAME>/careersync-api` | Existing Docker Hub registry retained by owner decision; the release workflow builds and pushes immutable commit-SHA-tagged images directly with Docker Hub credentials and deploys by `@sha256:` digest (without updating a mutable `latest` tag). |
| `careersync-web` | `frontend/Dockerfile` | Artifact Registry `${REGION}-docker.pkg.dev/${PROJECT}/careersync/web` | Same Artifact Registry repository, built with `VITE_API_URL` baked in and deployed by immutable `@sha256:` digest. |

Both containers listen on **8080**. `PORT` is injected by Cloud Run and must never be set by
hand — `backend/app/main.py` reads it only for a local direct run.

Service URLs are not recorded in this repository (they change); `deploy/cloudrun/deploy.sh` prints them and
reuses the existing ones on every run.

## One-time bootstrap prerequisites

Runtime API enablement, Artifact Registry creation, and IAM policy mutations are intentionally
excluded from `deploy/cloudrun/deploy.sh` and CI so the deployer identity stays least-privilege.
Run these bootstrap steps once per GCP project with an administrator identity:

1. **Enable required Google Cloud APIs**:

   ```bash
   gcloud services enable \
     run.googleapis.com \
     secretmanager.googleapis.com \
     artifactregistry.googleapis.com \
     iamcredentials.googleapis.com \
     --project "$PROJECT"
   ```

2. **Create the Cloud Run runtime service account (`careersync-run`)** and grant it Secret
   Manager read access:

   ```bash
   gcloud iam service-accounts create careersync-run \
     --display-name="careersync-run" --project "$PROJECT"
   gcloud projects add-iam-policy-binding "$PROJECT" \
     --member="serviceAccount:careersync-run@${PROJECT}.iam.gserviceaccount.com" \
     --role="roles/secretmanager.secretAccessor"
   ```

3. **Create the Artifact Registry Docker repository and apply the cleanup policy** in
   `deploy/cloudrun/cleanup-policy.json` (prunes untagged images after 7 days and old tagged
   images after 14 days while keeping the 5 most recent versions per package to cap demo
   storage cost):

   ```bash
   gcloud artifacts repositories create careersync \
     --repository-format=docker --location="$REGION" \
     --description="CareerSync demo container images" --project "$PROJECT"
   gcloud artifacts repositories set-cleanup-policies careersync \
     --location="$REGION" --project "$PROJECT" \
     --policy=deploy/cloudrun/cleanup-policy.json
   ```

4. **Create a dedicated GitHub Actions deployer service account** (e.g.
   `careersync-deployer@${PROJECT}.iam.gserviceaccount.com`) authenticated via Workload Identity
   Federation (OIDC). Never grant `roles/owner`, `roles/editor`, or project-wide IAM admin
   rights. Grant only:
   - `roles/artifactregistry.writer` scoped to the `careersync` repository,
   - `roles/run.developer` to deploy Cloud Run revisions and update traffic,
   - `roles/iam.serviceAccountUser` scoped **only** to
     `careersync-run@${PROJECT}.iam.gserviceaccount.com`,
   - `roles/iam.workloadIdentityUser` bound to the GitHub repository's OIDC subject.

5. **Configure the GitHub `demo` Environment variables** (`vars.*`):
   - Required: `GCP_WORKLOAD_IDENTITY_PROVIDER`, `GCP_DEPLOYER_SERVICE_ACCOUNT`.
   - Optional overrides: `GCP_PROJECT_ID`, `GCP_REGION`, `AR_REPO`, `API_SERVICE`,
     `WEB_SERVICE`, `RUN_SA`, `API_URL`, plus non-secret runtime identifiers (`GOOGLE_CLIENT_ID`,
     `GOOGLE_SEARCH_ENGINE_ID`, `ADMIN_EMAIL`, `GMAIL_USER`, `MODEL_STT_NAME`, etc.).

6. **Create the nine runtime secrets** in Secret Manager under the exact names listed in
   [Configuration and secrets](#configuration-and-secrets).

7. **Register the Google OAuth redirect URI**: `<api url>/api/auth/google/callback` — the
   workflow and script print the URL but cannot register it.

## Release procedure

Cloud Run releases run through `.github/workflows/release-cloudrun.yml` by manually triggering
`workflow_dispatch` in GitHub Actions:

- **Live release (`dry_run=false`, `environment=demo`)** — allowed only from `refs/heads/master`
  (dispatching from any other branch fails fast in `validate-release-guard` before image builds or
  pushes). Runs verification, pushes immutable commit-SHA images, publishes Web provenance
  attestations, and executes the traffic-gated Cloud Run rollout by `@sha256:` digest.
- **Dry run (`dry_run=true`)** — allowed from any branch. Runs backend and frontend verification
  and builds both container images locally (`push=false`) without Docker Hub or GCP logins,
  registry pushes, provenance attestations, release manifest uploads, or deployment.

### Local verification parity

Before triggering a release, run the exact same verification commands that
`.github/workflows/release-cloudrun.yml` enforces:


```powershell
# Backend tests + docs guard (from backend/; Python 3.11, includes tests/test_docs.py)
cd backend
pip install -r requirements-dev.lock
ruff check .
ruff format --check .
$env:CI_SKIP_DB_VALIDATION="true"
$env:SECRET_KEY="test_secret_key_at_least_32_characters_long_for_signing_jwt"
pytest tests/ -q --ignore=tests/test_api.py
```

```powershell
# Frontend release gates (from frontend/)
cd frontend
npm ci
npm run lint            # eslint --max-warnings 0, includes the feedback guard rules
npm test                # includes src/test/uiFeedback.test.js (duplicate-channel + dead-error-state guard)
npm run audit:feedback  # static: double-report / duplicate-toast / dead-error-state must be 0
npm run audit:failures  # browser: every route under 500, aborted network and 401; duplicated and
                        # empty-while-failing must be 0, no blank render, no page errors
npm run build           # chunk list
# In one terminal: npm run preview -- --host 127.0.0.1 --port 4173
# In another terminal: $env:E2E_BASE_URL="http://127.0.0.1:4173"; npm run test:e2e
```

`audit:failures` needs Playwright Chromium (`npx playwright install chromium`) and port 3993 free; the E2E smoke uses the same browser against `vite preview` on port 4173.
A regression in any of these is a release blocker, not a follow-up: the 2026-11 UI pass found that
individual routes can report the same failure twice (banner + toast), show an empty state while a
read failed, or misreport an outage as "not found", and none of that fails a unit test.

### Pipeline stages

1. **Branch guard and pre-release verification (`validate-release-guard`, `verify-backend`, `verify-frontend`)** —
   run with read-only `contents: read` permissions. `validate-release-guard` blocks live releases
   (`dry_run=false`) from any branch other than `refs/heads/master`. `verify-backend` calls
   `.github/workflows/_verify-backend.yml` on Python 3.11 with `backend/requirements-dev.lock`,
   lockfile drift verification, Ruff checks, and the full backend test suite (including
   `tests/test_docs.py`). `verify-frontend` calls `.github/workflows/_verify-frontend.yml`,
   running `frontend-checks` (lint, unit tests, static UI-feedback audit, build) and cached
   `frontend-browser-checks` (browser failure-mode audit, build, Playwright E2E smoke) in
   parallel. Any failure in backend or frontend verification blocks image builds and
   deployment. CI (`.github/workflows/ci.yml`) shares both reusable workflows on every PR and
   push to `master`.
2. **Parallel image build (`build-api`, `build-web`)** — on live `master` releases
   (`dry_run=false`), `build-api` logs in to Docker Hub, builds the `linux/amd64` API image with an
   immutable commit-SHA tag only (no mutable `latest` tag), and pushes it to
   `docker.io/<DOCKERHUB_USERNAME>/careersync-api`; `build-web` authenticates to GCP via Workload
   Identity Federation (`google-github-actions/auth`), builds with `provenance: true` and
   `sbom: true`, pushes to Artifact Registry, and publishes verifiable provenance via
   `actions/attest-build-provenance`. Both upload distinct manifest artifacts
   (`api-release-manifest-${GITHUB_SHA}` and `web-release-manifest-${GITHUB_SHA}`) with SHA-256
   digests and checksums. On dry runs (`dry_run=true`, any branch), both jobs skip `demo`
   environment binding, registry/GCP logins, pushes (`push=false`), provenance attestations, and
   manifest uploads—building `backend/Dockerfile` and `frontend/Dockerfile` locally (using
   `vars.API_URL` or `https://dry-run.invalid` for `VITE_API_URL`) and emitting a local dry-run
   step summary.
3. **Config file (`deploy/cloudrun/deploy.sh`)** — writes the API env file under
   `deploy/cloudrun/.generated/` (gitignored, regenerated on every run) from committed non-secret defaults in
   `deploy/cloudrun/config.demo.yaml` merged with non-secret GitHub Environment variables (or
   exported shell variables when invoked locally). No local `.env` file is read, and secret
   *values* are never read by the script.
4. **API deploy (`--deploy-only` by `@sha256:` digest)** — `gcloud run deploy --no-traffic
   --tag api<sha-prefix>` with `--cpu 1 --memory 2Gi --concurrency 8 --timeout 900
   --min-instances 0 --max-instances 1`, the env file, and nine secrets from Secret Manager.
5. **Gate** — the container entrypoint restores the replica, runs `alembic_bootstrap`,
   re-seeds the live-interview problem bank (idempotent upsert, so a replica restored
   from before the bank shipped still serves a full picker), and
   starts uvicorn; a migration or seed failure aborts the revision before it listens. The script waits
   up to 5 minutes for the revision to report `Ready`, then up to 80 s for the tagged canary
   URL. **No canary URL is a hard failure**: the script refuses to shift traffic when it
   cannot pre-check the revision. `/health` must answer 200 immediately; the API's
   `/health/deep` is polled up to six times, 10 s apart and checks the database, storage,
   `alembic_version` at head, and the SQLite WAL. If either probe never answers 200, the
   shift is abandoned and the old revision keeps serving. The SPA has only `/health`: its
   catch-all would answer any deep path with `index.html`.
6. **Shift and verify** — `update-traffic --to-latest`, then poll the public URL for `/health`
   → 200, plus `/health/deep` → 200 on the API (up to 2 minutes for the deep probe). A
   non-200 on either probe shifts traffic back to the previous revision explicitly; the
   script exits non-zero rather than leaving a broken revision live.
7. **Web deploy** — deploys the pre-built `@sha256:` web image (built with
   `--build-arg VITE_API_URL=<api url>`) through the same traffic-gated canary rollout.
8. **Follow-up revision** — if either service URL changed, the API env file is rewritten so
   `BACKEND_URL`, `FRONTEND_URL` and `CORS_ORIGINS` match the new origin and deployed through the
   same traffic-gated canary rollout (`--no-traffic`, `/health` and `/health/deep` canary probes,
   traffic shift, post-shift verification, and rollback).
9. **Release manifest** — writes `release-<tag>.json` and its `release-<tag>.json.sha256`
   checksum under `deploy/cloudrun/.generated/` (gitignored) recording the release tag, UTC
   timestamp, git commit, deployed `@sha256` image digests, and Cloud Run revision names. No
   secrets or `.env` values are written to the manifest. In CI, `deploy-cloudrun` uploads both
   files as the `cloudrun-release-manifest-${GITHUB_SHA}` workflow artifact so operators can
   download and verify the exact deployed revisions after the runner exits. Verify a manifest
   locally with:

   ```bash
   (cd deploy/cloudrun/.generated && sha256sum -c release-<tag>.json.sha256)
   ```

Traffic is gated because Cloud Run keeps the previous revision alive during the rollout. With
SQLite behind Litestream, two live revisions mean two restores and two replication
generations, so a broken revision must be found *before* it serves a single request.

## Logs

The API emits one JSON object per line on stdout (`core/logging_config.py`): `timestamp`,
`severity`, `logger`, `message`, `request_id`, `user_id`, and request fields (`method`, `path`,
`status`, `duration_ms`). Uvicorn's plain-text access log is disabled (`--no-access-log`), so a
request produces exactly one structured access line. The entrypoint and Alembic use the same
JSON format. Headers, bodies and query strings are never logged. Each line is pure ASCII
(`ensure_ascii`): a status glyph or box-drawing character the local code page cannot represent
would otherwise raise inside the handler's `emit`, print a traceback and drop the record — which
is exactly what a cp1252 Windows console or pipe did at boot.

## Configuration and secrets

Non-secret config travels in `--env-vars-file`; credentials only as `--set-secrets` from
Secret Manager. No `.env` is shipped in either image.

Secrets mounted (all `:latest`, read from `deploy/cloudrun/secrets.list`): `SECRET_KEY`,
`ADMIN_PASSWORD`, `OPENCODE_API_KEY`, `GROQ_API_KEY`, `GOOGLE_API_KEY`, `GOOGLE_SEARCH_API_KEY`,
`GOOGLE_CLIENT_SECRET`, `GMAIL_APP_PASSWORD`, `YOUTUBE_DATA_API_KEY`. Access is granted per secret
to `careersync-run` by `deploy/cloudrun/bootstrap-iam.sh`, not at the project level.

The demo overrides written into the env file on every deploy:

| Variable | Value | Why |
|---|---|---|
| `DB_BACKEND` | `sqlite` | No Postgres in this profile. |
| `SQLITE_PATH` | `/tmp/careersync.db` | Restored from the replica at boot. |
| `DEMO_DB_PATH` | `/app/demo.db` | The baked snapshot the entrypoint copies. |
| `STORAGE_BACKEND` | `gcs` | `/tmp` dies with the container, so uploads must be durable. |
| `GCS_BUCKET_NAME` | `careersync-demo-uploads` | Never the live application's bucket. |
| `FILE_STORAGE_PATH` | `/tmp/raw_files` | Local scratch inside the container. |
| `ASYNC_PARSE_ENABLED` | `false` | Cloud Run throttles CPU outside a request, so parsing runs inside the upload or `POST /parse/{applicant_id}` request. There is no queue to fall back to. |
| `RATE_LIMIT_DB_BACKED` | `true` | AI pacing state shared through the database. |
| `LLM_MAX_CALLS_PER_DAY` | `800` | Durable daily ceiling on outbound LLM calls in `llm_call_budget`; `0` would mean unlimited. Sized for the live interview (~30–35 calls per session). |
| `LITESTREAM_REPLICA_URL` | `gcs://careersync-demo-uploads/sqlite` | Restore on boot, stream WAL continuously. |
| `OPENCODE_DISABLE_REASONING` | `true` | The gateway spends the budget on reasoning and returns empty content otherwise, which reads as "no LLM" and silently triggers fallbacks. |

## Persistence

The API is a **single-instance** service by necessity (`--max-instances 1`). The database is a
SQLite file in `/tmp`:

- `backend/docker-entrypoint.py` loads secrets, restores the replica from Cloud Storage,
  write-probes the local storage path, brings the schema to the Alembic head, and
  idempotently re-seeds the live-interview problem bank before
  starting uvicorn. A replica without `alembic_version` is converged once and stamped at
  `0001`, then upgraded through the later revisions.
- Litestream streams the WAL to `gs://careersync-demo-uploads/sqlite` and restores on cold
  start, so the demo survives a recycle with an RPO of roughly a second.
- Anything written that is not in the replica — a signup, an upload record, a credit spend —
  exists only in that instance's lifetime plus whatever reached the replica before the
  recycle. **Treat writes as disposable.**
- Uploaded resumes and avatars go to the same bucket under `resumes/` and are therefore the
  one durable user artifact.

Reseeding resets the demo to a known state: `backend/scripts/seed_demo_db.py` rebuilds
`backend/data/demo.db` through the Alembic chain, which becomes the new baked snapshot on the
next image build.

## Constraints

| Constraint | Why |
|---|---|
| `--max-instances=1` on the API | Two instances would each hold a private copy of the database. |
| `alembic_version` must equal `SCHEMA_HEAD` | The entrypoint migrates; startup refuses to serve a schema the models do not understand. |
| Port 8080; never set `PORT` | Reserved and injected by Cloud Run. |
| Build context `backend/` for the API, `frontend/` for the web | Both Dockerfiles `COPY` paths relative to those directories. |
| `backend/data/demo.db` is optional at build time | The Dockerfile stages `backend/data/`, copies `backend/data/demo.db` to `/app/demo.db` only when it exists, and otherwise logs `no baked demo seed — the service will start with an empty database`. A fresh clone builds and boots with an empty database; run `backend/scripts/seed_demo_db.py` (needs source-Postgres `PG_*` credentials) and rebuild to ship rows. |
| `CORS_ORIGINS` must contain the web origin | Otherwise every browser call fails preflight. |
| `VITE_API_URL` must match the API origin | It is baked into the bundle *and* substituted into the nginx CSP `connect-src` as `__API_ORIGIN__`. |
| Google OAuth redirect URI | Must be `<api url>/api/auth/google/callback`. |
| No `.env` in the image | Secrets come from Secret Manager only. |

## Rotating pinned digests and checksums

Both Dockerfiles pin all base images to immutable `@sha256` multi-arch index digests, and
`backend/Dockerfile` verifies the Litestream release tarball against `ARG LITESTREAM_SHA256`
with `sha256sum -c -` before extraction (a mismatch aborts the build immediately).

To rotate a base image digest (`python:3.11-slim` in `backend/Dockerfile`, or
`node:22-alpine` / `nginx:1.27-alpine` in `frontend/Dockerfile`):

```bash
docker buildx imagetools inspect python:3.11-slim
docker buildx imagetools inspect node:22-alpine
docker buildx imagetools inspect nginx:1.27-alpine
```

Copy the top-level `Digest: sha256:...` (the multi-arch index digest, so both `linux/amd64`
Cloud Run builds and local dev hosts resolve) into every matching `FROM` line in
`backend/Dockerfile` or `frontend/Dockerfile`, then rebuild locally to verify.

To update Litestream in `backend/Dockerfile`:

```bash
LITESTREAM_VERSION=0.3.13
curl -fsSL "https://github.com/benbjohnson/litestream/releases/download/v${LITESTREAM_VERSION}/litestream-v${LITESTREAM_VERSION}-linux-amd64.tar.gz" \
  | sha256sum
```

Update both `ARG LITESTREAM_VERSION` and `ARG LITESTREAM_SHA256` in `backend/Dockerfile` with
the new version and 64-character hex digest.

## Rolling back

The script rolls back automatically when the post-shift health check fails. To do it by hand,
shift traffic to a known-good revision:

```bash
gcloud run revisions list --service careersync-api --region us-central1
gcloud run services update-traffic careersync-api --region us-central1 \
  --to-revisions <revision-name>=100
```

Rolling back the API rolls the database back too: the previous revision restores the replica
as it stood before the newer one wrote to it. Anything created after that point is gone.

## Verifying a deploy

```bash
curl -s -o /dev/null -w '%{http_code}\n' <api url>/health        # expect 200
curl -s <api url>/health/deep | jq '.checks'                     # expect database/storage/schema/sqlite ok
curl -s <api url>/ | jq '.status'                                # expect "online"
```

`/health/deep` is cached for 30 seconds and answers 503 when the database, storage, schema
head or SQLite WAL/free-space probe is broken. **Both probes gate the traffic shift:**
`/health` must answer 200 immediately, and `/health/deep` is polled up to six times, 10 s
apart; a revision that never answers 200 on either is rejected and traffic stays on the old
revision. The post-shift check probes the same paths again (`/health` three attempts,
`/health/deep` twelve, 10 s apart) and shifts traffic back to the previous revision on a
non-200, so a deep failure that appears after the shift is rolled back automatically.

## Known gaps

- Cloud Run releases are manual: trigger `.github/workflows/release-cloudrun.yml` with
  `workflow_dispatch`. It runs the release gates, builds the API on Docker Hub and the web
  image in Artifact Registry, then executes `deploy/cloudrun/deploy.sh --deploy-only`.
- The legacy Docker Hub helper scripts were removed; `deploy/cloudrun/deploy.sh` is the single
  deploy path for both local and workflow runs.
- The production system (GCE VM + Supabase at `D:/Projects/CareerSync`) is a separate
  repository with its own procedure. Nothing here deploys it.
