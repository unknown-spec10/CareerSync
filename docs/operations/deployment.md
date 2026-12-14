# Deployment

> How the demo reaches Cloud Run, what `deploy/cloudrun/deploy.sh` actually does, and how to get back to the
> previous revision.
> Source of truth: `deploy/cloudrun/bootstrap-iam.sh`, `deploy/cloudrun/secrets.list`,
> `deploy/cloudrun/deploy.sh`, `backend/Dockerfile`,
> `backend/docker-entrypoint.py`, `frontend/Dockerfile`, `frontend/nginx.conf`.

## Topology

Two Cloud Run services in `us-central1`, project `gen-lang-client-0977081292` by default. Both
accept unauthenticated traffic; the SPA is public and the API is guarded by JWT.

| Service | Image | Where the image lives | Why there |
|---|---|---|---|
| `careersync-api` | `backend/Dockerfile` | Docker Hub `deepdocker2023/careersync-api` | Cloud Run cannot pull these public repos through `mirror.gcr.io`; Artifact Registry bills per GB for no benefit here. |
| `careersync-web` | `frontend/Dockerfile` | Artifact Registry `${REGION}-docker.pkg.dev/${PROJECT}/careersync/web` | The SPA image is the only thing kept in Artifact Registry. |

Both containers listen on **8080**. `PORT` is injected by Cloud Run and must never be set by
hand — `backend/app/main.py` reads it only for a local direct run.

Service URLs are not recorded in this repository (they change); `deploy/cloudrun/deploy.sh` prints them and
reuses the existing ones on every run.

## One-time prerequisites

1. `gcloud auth login` on a machine with Docker running and `buildx` available.
2. The nine secrets listed in `deploy/cloudrun/secrets.list` exist in Secret Manager under those exact names.
3. Run `deploy/cloudrun/bootstrap-iam.sh` once with project IAM admin permissions. It enables `run.googleapis.com` and `secretmanager.googleapis.com`, creates the runtime service account `careersync-run` if absent, verifies each secret exists, grants `roles/secretmanager.secretAccessor` per secret (only on the secrets in `deploy/cloudrun/secrets.list`), and removes any legacy project-level `roles/secretmanager.secretAccessor` binding once all per-secret bindings succeed. Re-run `deploy/cloudrun/bootstrap-iam.sh` whenever a secret is added to `deploy/cloudrun/secrets.list`.
4. A repo-root `.env` exists (gitignored). The script reads it only for non-secret config.
5. The Google OAuth client lists `<api url>/api/auth/google/callback` as an authorized
   redirect URI — the script prints the URL but cannot register it.

## Release procedure

`deploy/cloudrun/deploy.sh` is the whole procedure. It requires an authenticated `gcloud`,
`docker` with `buildx`, and a populated `.env` at the repository root for non-secret config.

**Before running it, the frontend gates must be green.** No CI enforces this; run them from
`frontend/` and paste the results into the change description:

```powershell
npm run lint            # eslint --max-warnings 0, includes the feedback guard rules
npm test                # includes src/test/uiFeedback.test.js (duplicate-channel + dead-error-state guard)
npm run audit:feedback  # static: double-report / duplicate-toast / dead-error-state must be 0
npm run audit:failures  # browser: every route under 500, aborted network and 401; duplicated and
                        # empty-while-failing must be 0, no blank render, no page errors
npm run build           # chunk list
```

`audit:failures` needs Playwright Chromium (`npx playwright install chromium`) and port 3993 free.
A regression in any of these is a release blocker, not a follow-up: the 2026-11 UI pass found that
individual routes can report the same failure twice (banner + toast), show an empty state while a
read failed, or misreport an outage as "not found", and none of that fails a unit test.

1. **Preflight** — sets the project and performs a read-only check that the runtime service
   account `careersync-run` exists (failing with the `deploy/cloudrun/bootstrap-iam.sh` command if
   absent). Routine deploys do not enable APIs or mutate IAM bindings.
2. **Config file** — writes the API env file under `deploy/cloudrun/.generated/` (gitignored,
   regenerated on every run) from a fixed key list read out of `.env`, plus the demo overrides
   below. Secret *values* are
   never read by the script.
3. **API image** — a single `docker buildx build --platform linux/amd64 --provenance=false
   --sbom=false -t ...:<tag> -t ...:latest --output type=image,push=true,oci-mediatypes=false
   --metadata-file ...` pushes both tags remotely (never invoking local `docker tag` or
   `docker push`, so clean hosts work without pre-existing local images). The provenance and
   `oci-mediatypes=false` flags are load-bearing: a default BuildKit push adds an attestation
   to the image index and Cloud Run then reports "Image not found". The script extracts
   `containerimage.digest` from the metadata file and aborts if the `sha256:...` digest is
   missing or malformed.
4. **API deploy** — `gcloud run deploy --no-traffic --tag api<stamp>` using the immutable
   `@sha256:...` image reference (not the mutable tag), with `--cpu 1 --memory 2Gi
   --concurrency 8 --timeout 900 --min-instances 0 --max-instances 1`, the env file, and nine
   secrets from Secret Manager.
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
7. **Web image** — builds and pushes both `:<tag>` and `:latest` in one `docker buildx build
   --platform linux/amd64 --build-arg VITE_API_URL=<api url> --push --metadata-file ...`
   step to Artifact Registry, validates the extracted `sha256:...` digest, and deploys the
   immutable `@sha256:...` reference through the same gate.
8. **Follow-up revision** — if either service URL changed, the API is updated once more so
   `BACKEND_URL`, `FRONTEND_URL` and `CORS_ORIGINS` match the new origin.
9. **Release manifest** — writes `release-<tag>.json` and its `release-<tag>.json.sha256`
   checksum under `deploy/cloudrun/.generated/` (gitignored) recording the release tag, UTC
   timestamp, git commit, deployed `@sha256` image digests, and Cloud Run revision names. No
   secrets or `.env` values are written to the manifest. Verify a manifest locally with:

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

- There is no CI: `deploy/cloudrun/deploy.sh` is run by a person, from a workstation, with a local `.env`.
- `deploy/docker/build-and-push.sh` and `.ps1` are a legacy Docker Hub helper for the API
  image; they are not part of the Cloud Run flow.
- The production system (GCE VM + Supabase at `D:/Projects/CareerSync`) is a separate
  repository with its own procedure. Nothing here deploys it.
