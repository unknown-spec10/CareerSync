#!/usr/bin/env bash
# Deploy CareerSync to Cloud Run: one API service + one web service.
#
#   ./deploy/cloudrun/deploy.sh              # build images locally and push
#   BUILD=cloudbuild ./deploy/cloudrun/deploy.sh   # build on Cloud Build instead
#
# Prerequisites (one-time, manual):
#   * gcloud auth login, and a GCS bucket for resume files
#   * secrets already exist in Secret Manager (see README.md for the list)
#   * the repo-root .env is present locally — it is read only to derive
#     NON-secret config (hostnames, ids, model names). Secret VALUES are never
#     read, printed, or uploaded by this script; Cloud Run mounts them from
#     Secret Manager at runtime.
#
# Nothing here touches your VM stack; it creates new Cloud Run services.
set -euo pipefail

PROJECT=${PROJECT:-gen-lang-client-0977081292}
# us-central1 per the org standard (other Cloud Run services live there).
# Measured: us-central1 -> Supabase (Incheon, AWS ap-northeast-2) TCP connect ~160 ms,
# vs ~140 ms from Kolkata and ~2 ms from Seoul. Every DB round trip pays it, so the
# dashboard handlers must run their queries CONCURRENTLY, not in sequence.
REGION=${REGION:-us-central1}
REPO=${REPO:-careersync}
API_SERVICE=${API_SERVICE:-careersync-api}
WEB_SERVICE=${WEB_SERVICE:-careersync-web}
QUEUE=${QUEUE:-career-sync-parse}
RUN_SA=${RUN_SA:-careersync-run}
TASKS_SA=${TASKS_SA:-careersync-tasks}
GCS_BUCKET=${GCS_BUCKET:-career-sync-demo-files}
TAG=${TAG:-$(date +%Y%m%d-%H%M%S)}
BUILD=${BUILD:-local}
MAX_INSTANCES=${MAX_INSTANCES:-5}

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"
AR="${REGION}-docker.pkg.dev/${PROJECT}/${REPO}"
OUT_DIR="deploy/cloudrun/.generated"
mkdir -p "$OUT_DIR"

log() { printf '\n==> %s\n' "$*"; }

log "project ${PROJECT} / region ${REGION}"
gcloud config set project "$PROJECT" --quiet

log "enabling APIs"
for api in run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com \
           cloudtasks.googleapis.com secretmanager.googleapis.com storage.googleapis.com; do
  gcloud services enable "$api" --quiet
done

log "artifact registry repo ${REPO}"
gcloud artifacts repositories describe "$REPO" --location="$REGION" >/dev/null 2>&1 ||
  gcloud artifacts repositories create "$REPO" --repository-format=docker \
    --location="$REGION" --description="CareerSync demo images"

log "service accounts"
for sa in "$RUN_SA" "$TASKS_SA"; do
  gcloud iam service-accounts describe "${sa}@${PROJECT}.iam.gserviceaccount.com" >/dev/null 2>&1 ||
    gcloud iam service-accounts create "$sa" --display-name="$sa"
done
for role in roles/secretmanager.secretAccessor roles/storage.objectAdmin roles/cloudtasks.enqueuer; do
  gcloud projects add-iam-policy-binding "$PROJECT" --quiet \
    --member="serviceAccount:${RUN_SA}@${PROJECT}.iam.gserviceaccount.com" --role="$role" >/dev/null
done
gcloud projects add-iam-policy-binding "$PROJECT" --quiet \
  --member="serviceAccount:${TASKS_SA}@${PROJECT}.iam.gserviceaccount.com" \
  --role=roles/run.invoker >/dev/null

log "cloud tasks queue ${QUEUE}"
gcloud tasks queues describe "$QUEUE" --location="$REGION" >/dev/null 2>&1 ||
  gcloud tasks queues create "$QUEUE" --location="$REGION" \
    --max-attempts=3 --max-retry-duration=3600s \
    --min-backoff=10s --max-backoff=300s --max-doublings=4 --max-dispatch-burst=10

log "GCS bucket ${GCS_BUCKET}"
gcloud storage buckets describe "gs://${GCS_BUCKET}" >/dev/null 2>&1 ||
  gcloud storage buckets create "gs://${GCS_BUCKET}" --location="$REGION" --uniform-bucket-level-access

# ---------------------------------------------------------------------------
# Non-secret config, derived from the local .env (values never printed).
# ---------------------------------------------------------------------------
CONFIG_KEYS="APP_ENV PG_HOST PG_PORT PG_USER PG_DB GOOGLE_CLIENT_ID GOOGLE_SEARCH_ENGINE_ID \
ADMIN_EMAIL GMAIL_USER OPENCODE_API_BASE_URL OPENCODE_CHAT_MODEL MODEL_CHAT_PRIMARY_PROVIDER \
MODEL_CHAT_PRIMARY_NAME MODEL_EXPLAIN_PRIMARY_PROVIDER MODEL_EXPLAIN_PRIMARY_NAME \
MODEL_STT_PROVIDER MODEL_STT_NAME EMBEDDING_MODEL SEMANTIC_MATCHING_ENABLED \
SEMANTIC_SIMILARITY_THRESHOLD MAX_RECOMMENDATIONS MAX_PARSE_TOKENS"

write_env_file() { # $1=api url (may be empty)  $2=web url (may be empty)
  local api_url="$1" web_url="$2" f="$OUT_DIR/env.api.yaml"
  : > "$f"
  for key in $CONFIG_KEYS; do
    val="$(grep -E "^${key}=" .env | head -1 | cut -d= -f2- || true)"
    [ -n "${val:-}" ] && printf '%s: "%s"\n' "$key" "${val//\"/\\\"}" >> "$f"
  done
  cat >> "$f" <<EOF
PORT: "8080"
STORAGE_BACKEND: "gcs"
GCS_BUCKET_NAME: "${GCS_BUCKET}"
GCS_PROJECT_ID: "${PROJECT}"
FILE_STORAGE_PATH: "/tmp/raw_files"
ASYNC_PARSE_ENABLED: "true"
RATE_LIMIT_DB_BACKED: "true"
PG_POOL_SIZE: "2"
PG_MAX_OVERFLOW: "3"
PG_POOL_TIMEOUT: "10"
PG_POOL_RECYCLE: "300"
CLOUD_TASKS_ENABLED: "true"
CLOUD_TASKS_PROJECT: "${PROJECT}"
CLOUD_TASKS_LOCATION: "${REGION}"
CLOUD_TASKS_QUEUE: "${QUEUE}"
CLOUD_TASKS_SERVICE_ACCOUNT: "${TASKS_SA}@${PROJECT}.iam.gserviceaccount.com"
CLOUD_TASKS_TARGET_URL: "${api_url}"
BACKEND_URL: "${api_url}"
FRONTEND_URL: "${web_url}"
CORS_ORIGINS: "${web_url}"
EOF
}

# Secrets mounted from Secret Manager: ENV_VAR=secret-name.
SECRETS="PG_PASSWORD=PG_PASSWORD:latest,SECRET_KEY=SECRET_KEY:latest,ADMIN_PASSWORD=ADMIN_PASSWORD:latest,OPENCODE_API_KEY=OPENCODE_API_KEY:latest,GROQ_API_KEY=GROQ_API_KEY:latest,GOOGLE_API_KEY=GOOGLE_API_KEY:latest,GOOGLE_SEARCH_API_KEY=GOOGLE_SEARCH_API_KEY:latest,GOOGLE_CLIENT_SECRET=GOOGLE_CLIENT_SECRET:latest,GMAIL_APP_PASSWORD=GMAIL_APP_PASSWORD:latest,YOUTUBE_DATA_API_KEY=YOUTUBE_DATA_API_KEY:latest"

# ---------------------------------------------------------------------------
# API image + service
# ---------------------------------------------------------------------------
log "building api image ${TAG}"
if [ "$BUILD" = "cloudbuild" ]; then
  gcloud builds submit --tag "${AR}/api:${TAG}" -f resume_pipeline/Dockerfile . --quiet
else
  gcloud auth configure-docker "${REGION}-docker.pkg.dev" --quiet
  docker build -f resume_pipeline/Dockerfile -t "${AR}/api:${TAG}" .
  docker push "${AR}/api:${TAG}"
fi

write_env_file "" ""
log "deploying ${API_SERVICE}"
gcloud run deploy "$API_SERVICE" \
  --image "${AR}/api:${TAG}" --region "$REGION" \
  --service-account "${RUN_SA}@${PROJECT}.iam.gserviceaccount.com" \
  --allow-unauthenticated --port 8080 \
  --cpu 1 --memory 2Gi --concurrency 20 --timeout 900 \
  --min-instances 0 --max-instances "$MAX_INSTANCES" \
  --env-vars-file "$OUT_DIR/env.api.yaml" \
  --set-secrets "$SECRETS" --quiet

API_URL="$(gcloud run services describe "$API_SERVICE" --region "$REGION" --format='value(status.url)')"
log "api url ${API_URL}"

# ---------------------------------------------------------------------------
# Web image + service (Vite bakes the API URL at build time)
# ---------------------------------------------------------------------------
log "building web image ${TAG}"
# Built locally: `gcloud builds submit --tag` cannot pass Docker build args, and
# VITE_API_URL must be baked in at build time.
docker build --build-arg VITE_API_URL="$API_URL" -t "${AR}/web:${TAG}" frontend
docker push "${AR}/web:${TAG}"

log "deploying ${WEB_SERVICE}"
gcloud run deploy "$WEB_SERVICE" \
  --image "${AR}/web:${TAG}" --region "$REGION" \
  --allow-unauthenticated --port 8080 --cpu 1 --memory 512Mi \
  --min-instances 0 --max-instances 3 --quiet

WEB_URL="$(gcloud run services describe "$WEB_SERVICE" --region "$REGION" --format='value(status.url)')"
log "web url ${WEB_URL}"

# ---------------------------------------------------------------------------
# Second pass: CORS / OAuth / Cloud Tasks now know the real URLs
# ---------------------------------------------------------------------------
write_env_file "$API_URL" "$WEB_URL"
log "updating ${API_SERVICE} env with final URLs"
gcloud run services update "$API_SERVICE" --region "$REGION" \
  --env-vars-file "$OUT_DIR/env.api.yaml" --quiet

cat <<EOF

Done.
  api : ${API_URL}
  web : ${WEB_URL}

Manual follow-ups:
  1. Google OAuth authorized redirect URI: ${API_URL}/api/auth/google/callback
  2. First boot creates the rate_limit_state table (additive) on the shared DB.
  3. Existing uploads live under gs://${GCS_BUCKET}/raw_files/… while the GCS
     backend reads resumes/<applicant_id>/… — copy old files across if the
     demo must show pre-existing applicants:
       gcloud storage cp -r "gs://${GCS_BUCKET}/raw_files/*" "gs://${GCS_BUCKET}/"
EOF
