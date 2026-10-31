#!/usr/bin/env bash
# Deploy the CareerSync demo to Cloud Run: one API service + one web service.
#
#   ./deploy/cloudrun/deploy.sh    # build both images locally, push to Docker Hub,
#                                 # deploy Cloud Run from docker.io
#
# Demo profile facts (see docs_wiki/CLOUDRUN-MIGRATION.md):
#   * SQLite database baked into the image, copied to /tmp at boot
#   * therefore max-instances = 1 and writes are lost on restart
#   * resume parsing runs inside the upload request (no Cloud Tasks, no queue)
#
# The repo-root .env is read ONLY for non-secret config (ids, host names, model
# names). Secret VALUES are never read or printed here; Cloud Run mounts them
# from Secret Manager via --set-secrets.
set -euo pipefail

PROJECT=${PROJECT:-gen-lang-client-0977081292}
# us-central1 per the org standard (other Cloud Run services live there).
REGION=${REGION:-us-central1}
# Docker Hub only: Artifact Registry is deliberately not used (it bills per GB
# and adds nothing here). Images are public, so Cloud Run pulls them with no
# registry credentials at all.
DH_USER=${DH_USER:-deepdocker2023}
API_IMAGE=${API_IMAGE:-careersync-api}
# The web image is the ONLY thing kept in Artifact Registry: Cloud Run cannot
# fetch our public Docker Hub repos through mirror.gcr.io ("Image not found"),
# so the API lives on Docker Hub (worked on retry) and the SPA does not.
AR_REPO=${AR_REPO:-careersync}
AR_WEB="${REGION}-docker.pkg.dev/${PROJECT}/${AR_REPO}"
WEB_IMAGE=${WEB_IMAGE:-careersync-web}
API_SERVICE=${API_SERVICE:-careersync-api}
WEB_SERVICE=${WEB_SERVICE:-careersync-web}
RUN_SA=${RUN_SA:-careersync-run}
TAG=${TAG:-$(date +%Y%m%d-%H%M%S)}

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"
DH="${DH_USER}"
OUT_DIR="deploy/cloudrun/.generated"
mkdir -p "$OUT_DIR"

log() { printf '\n==> %s\n' "$*"; }

log "project ${PROJECT} / region ${REGION}"
gcloud config set project "$PROJECT" --quiet

log "enabling APIs"
for api in run.googleapis.com secretmanager.googleapis.com; do
  gcloud services enable "$api" --quiet
done

log "runtime service account ${RUN_SA}"
gcloud iam service-accounts describe "${RUN_SA}@${PROJECT}.iam.gserviceaccount.com" >/dev/null 2>&1 ||
  gcloud iam service-accounts create "$RUN_SA" --display-name="$RUN_SA"
gcloud projects add-iam-policy-binding "$PROJECT" --quiet \
  --member="serviceAccount:${RUN_SA}@${PROJECT}.iam.gserviceaccount.com" \
  --role=roles/secretmanager.secretAccessor >/dev/null

# ---------------------------------------------------------------------------
# Non-secret config, derived from the local .env (values never printed).
# ---------------------------------------------------------------------------
CONFIG_KEYS="APP_ENV GOOGLE_CLIENT_ID GOOGLE_SEARCH_ENGINE_ID ADMIN_EMAIL GMAIL_USER \
OPENCODE_API_BASE_URL OPENCODE_CHAT_MODEL MODEL_CHAT_PRIMARY_PROVIDER MODEL_CHAT_PRIMARY_NAME \
MODEL_EXPLAIN_PRIMARY_PROVIDER MODEL_EXPLAIN_PRIMARY_NAME MODEL_STT_PROVIDER MODEL_STT_NAME \
EMBEDDING_MODEL SEMANTIC_MATCHING_ENABLED SEMANTIC_SIMILARITY_THRESHOLD \
MAX_RECOMMENDATIONS MAX_PARSE_TOKENS"

write_env_file() { # $1=api url (may be empty)  $2=web url (may be empty)
  local api_url="$1" web_url="$2" f="$OUT_DIR/env.api.yaml"
  : > "$f"
  for key in $CONFIG_KEYS; do
    val="$(grep -E "^${key}=" .env | head -1 | cut -d= -f2- || true)"
    [ -n "${val:-}" ] && printf '%s: "%s"\n' "$key" "${val//\"/\\\"}" >> "$f"
  done
  cat >> "$f" <<EOF
DB_BACKEND: "sqlite"
SQLITE_PATH: "/tmp/careersync.db"
DEMO_DB_PATH: "/app/demo.db"
# Uploads go to the demo bucket, never the live app's bucket. Cloud Run's /tmp
# is per-instance and dies with the container, so object storage is the only
# durable place for resumes and avatars.
STORAGE_BACKEND: "gcs"
GCS_BUCKET_NAME: "careersync-demo-uploads"
GCS_PROJECT_ID: "${PROJECT}"
FILE_STORAGE_PATH: "/tmp/raw_files"
# Demo profile: parse inline in the upload request. BackgroundTasks and Cloud
# Tasks both need CPU outside a request, which Cloud Run throttles away.
ASYNC_PARSE_ENABLED: "false"
CLOUD_TASKS_ENABLED: "false"
RATE_LIMIT_DB_BACKED: "true"
# Litestream: restore on boot, stream WAL segments continuously. Without this
# every cold start would reset the demo to the baked snapshot.
LITESTREAM_REPLICA_URL: "gcs://careersync-demo-uploads/sqlite"
# The Go gateway models spend the token budget on reasoning_content and return
# empty content without this — which the app treats as "no LLM" and falls back.
OPENCODE_DISABLE_REASONING: "true"
BACKEND_URL: "${api_url}"
FRONTEND_URL: "${web_url}"
CORS_ORIGINS: "${web_url}"
EOF
}

SECRETS="SECRET_KEY=SECRET_KEY:latest,ADMIN_PASSWORD=ADMIN_PASSWORD:latest,OPENCODE_API_KEY=OPENCODE_API_KEY:latest,GROQ_API_KEY=GROQ_API_KEY:latest,GOOGLE_API_KEY=GOOGLE_API_KEY:latest,GOOGLE_SEARCH_API_KEY=GOOGLE_SEARCH_API_KEY:latest,GOOGLE_CLIENT_SECRET=GOOGLE_CLIENT_SECRET:latest,GMAIL_APP_PASSWORD=GMAIL_APP_PASSWORD:latest,YOUTUBE_DATA_API_KEY=YOUTUBE_DATA_API_KEY:latest"

# ---------------------------------------------------------------------------
# API image + service
# ---------------------------------------------------------------------------
log "building api image ${TAG}"
# buildx with --provenance=false --oci-mediatypes=false is REQUIRED: a default
# BuildKit push adds an attestation entry to an OCI image index, and Cloud Run's
# mirror then reports "Image not found" even though Docker Hub serves it.
docker buildx build --platform linux/amd64 --provenance=false --sbom=false   --output type=image,name="${DH}/${API_IMAGE}:latest",push=true,oci-mediatypes=false   -f backend/Dockerfile backend
docker tag "${DH}/${API_IMAGE}:latest" "${DH}/${API_IMAGE}:${TAG}"
docker push "${DH}/${API_IMAGE}:${TAG}"

write_env_file "" ""
log "deploying ${API_SERVICE}"
gcloud run deploy "$API_SERVICE" \
  --image "${DH}/${API_IMAGE}:${TAG}" --region "$REGION" \
  --service-account "${RUN_SA}@${PROJECT}.iam.gserviceaccount.com" \
  --allow-unauthenticated --port 8080 \
  --cpu 1 --memory 2Gi --concurrency 8 --timeout 900 \
  --min-instances 0 --max-instances 1 \
  --env-vars-file "$OUT_DIR/env.api.yaml" \
  --set-secrets "$SECRETS" --quiet

API_URL="$(gcloud run services describe "$API_SERVICE" --region "$REGION" --format='value(status.url)')"
log "api url ${API_URL}"

# ---------------------------------------------------------------------------
# Web image + service (Vite bakes the API URL at build time)
# ---------------------------------------------------------------------------
log "artifact registry repo ${AR_REPO} (web image only)"
gcloud artifacts repositories describe "$AR_REPO" --location="$REGION" >/dev/null 2>&1 ||
  gcloud artifacts repositories create "$AR_REPO" --repository-format=docker     --location="$REGION" --description="CareerSync demo web image"
gcloud auth configure-docker "${REGION}-docker.pkg.dev" --quiet

log "building web image ${TAG}"
docker build --build-arg VITE_API_URL="$API_URL"   -t "${AR_WEB}/web:${TAG}" -t "${AR_WEB}/web:latest" frontend
docker push "${AR_WEB}/web:${TAG}"
docker push "${AR_WEB}/web:latest"

log "deploying ${WEB_SERVICE}"
gcloud run deploy "$WEB_SERVICE" \
  --image "${AR_WEB}/web:${TAG}" --region "$REGION" \
  --allow-unauthenticated --port 8080 --cpu 1 --memory 512Mi \
  --min-instances 0 --max-instances 3 --quiet

WEB_URL="$(gcloud run services describe "$WEB_SERVICE" --region "$REGION" --format='value(status.url)')"
log "web url ${WEB_URL}"

log "updating ${API_SERVICE} env with final URLs"
write_env_file "$API_URL" "$WEB_URL"
gcloud run services update "$API_SERVICE" --region "$REGION" \
  --env-vars-file "$OUT_DIR/env.api.yaml" --quiet

cat <<EOF

Done.
  api : ${API_URL}
  web : ${WEB_URL}

Manual follow-ups:
  1. Google OAuth authorized redirect URI: ${API_URL}/api/auth/google/callback
  2. Demo data is a baked SQLite snapshot (backend/data/demo.db). Writes —
     signups, uploads, credits — live in that instance's /tmp and reset when
     the instance recycles. Re-seed with backend/scripts/seed_demo_db.py.
  3. max-instances=1 is required: two instances would each hold their own copy
     of the database.
EOF
