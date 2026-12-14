#!/usr/bin/env bash
# Deploy the CareerSync demo to Cloud Run: one API service + one web service.
#
#   ./deploy/cloudrun/deploy.sh    # build and push both images with buildx,
#                                 # deploy Cloud Run by immutable @sha256 digest
#
# Demo profile facts (see docs/operations/deployment.md):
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

# Extract and validate the immutable sha256 digest from a buildx --metadata-file.
extract_image_digest() {
  local meta_file="$1" label="$2" digest=""
  if [ ! -s "$meta_file" ]; then
    log "FAILED: missing or empty buildx metadata file for ${label}: ${meta_file}"
    return 1
  fi
  if command -v jq >/dev/null 2>&1; then
    digest="$(jq -r '.["containerimage.digest"] // empty' "$meta_file" 2>/dev/null || true)"
  elif command -v python3 >/dev/null 2>&1; then
    digest="$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1])).get("containerimage.digest", ""))' "$meta_file" 2>/dev/null || true)"
  elif command -v python >/dev/null 2>&1; then
    digest="$(python -c 'import json, sys; print(json.load(open(sys.argv[1])).get("containerimage.digest", ""))' "$meta_file" 2>/dev/null || true)"
  else
    digest="$(sed -n 's/.*"containerimage\.digest"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$meta_file" | head -1)"
  fi
  if [[ ! "$digest" =~ ^sha256:[0-9a-fA-F]{64}$ ]]; then
    log "FAILED: invalid or missing ${label} image digest '${digest}' in ${meta_file}"
    return 1
  fi
  printf '%s\n' "$digest"
}

write_release_manifest() {
  local manifest_file="${OUT_DIR}/release-${TAG}.json"
  local checksum_file="${manifest_file}.sha256"
  local git_commit deployed_at
  git_commit="$(git rev-parse HEAD 2>/dev/null || echo unknown)"
  deployed_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

  cat > "$manifest_file" <<EOF
{
  "release_tag": "${TAG}",
  "deployed_at_utc": "${deployed_at}",
  "git_commit": "${git_commit}",
  "project": "${PROJECT}",
  "region": "${REGION}",
  "services": {
    "api": {
      "service": "${API_SERVICE}",
      "image_tag": "${DH}/${API_IMAGE}:${TAG}",
      "image_digest": "${API_DIGEST}",
      "image_ref": "${DH}/${API_IMAGE}@${API_DIGEST}",
      "revision": "${API_REVISION}",
      "url": "${API_URL}"
    },
    "web": {
      "service": "${WEB_SERVICE}",
      "image_tag": "${AR_WEB}/web:${TAG}",
      "image_digest": "${WEB_DIGEST}",
      "image_ref": "${AR_WEB}/web@${WEB_DIGEST}",
      "revision": "${WEB_REVISION}",
      "url": "${WEB_URL}"
    }
  }
}
EOF

  if command -v sha256sum >/dev/null 2>&1; then
    (cd "$OUT_DIR" && sha256sum "$(basename "$manifest_file")" > "$(basename "$checksum_file")")
  elif command -v shasum >/dev/null 2>&1; then
    (cd "$OUT_DIR" && shasum -a 256 "$(basename "$manifest_file")" > "$(basename "$checksum_file")")
  else
    log "FAILED: neither sha256sum nor shasum is available to checksum ${manifest_file}"
    return 1
  fi
  RELEASE_MANIFEST_FILE="$manifest_file"
  RELEASE_CHECKSUM_FILE="$checksum_file"
}

log "project ${PROJECT} / region ${REGION}"
gcloud config set project "$PROJECT" --quiet

SA_EMAIL="${RUN_SA}@${PROJECT}.iam.gserviceaccount.com"
log "verifying runtime service account ${SA_EMAIL}"
if ! gcloud iam service-accounts describe "$SA_EMAIL" --project="$PROJECT" >/dev/null 2>&1; then
  printf 'ERROR: runtime service account %s does not exist in project %s.\n' "$SA_EMAIL" "$PROJECT" >&2
  printf 'Run the one-time IAM bootstrap first:\n  PROJECT=%s RUN_SA=%s ./deploy/cloudrun/bootstrap-iam.sh\n' "$PROJECT" "$RUN_SA" >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# Non-secret config, derived from the local .env (values never printed).
# ---------------------------------------------------------------------------
CONFIG_KEYS="APP_ENV GOOGLE_CLIENT_ID GOOGLE_SEARCH_ENGINE_ID ADMIN_EMAIL GMAIL_USER \
OPENCODE_API_BASE_URL OPENCODE_CHAT_MODEL MODEL_CHAT_PRIMARY_PROVIDER MODEL_CHAT_PRIMARY_NAME \
MODEL_EXPLAIN_PRIMARY_PROVIDER MODEL_EXPLAIN_PRIMARY_NAME MODEL_STT_PROVIDER MODEL_STT_NAME \
EMBEDDING_MODEL MAX_RECOMMENDATIONS"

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
# Demo profile: no external queue exists — parsing runs inside the request and
# POST /parse/{applicant_id}. BackgroundTasks and Cloud Tasks both need CPU
# outside a request, which Cloud Run throttles away.
ASYNC_PARSE_ENABLED: "false"
RATE_LIMIT_DB_BACKED: "true"
# Durable daily ceiling on outbound LLM calls (llm_call_budget table). 0 would
# mean unlimited; the demo sets a real cap so a runaway loop cannot drain the
# provider account.
LLM_MAX_CALLS_PER_DAY: "800"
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

SECRETS_FILE="${SECRETS_FILE:-deploy/cloudrun/secrets.list}"

build_secrets_arg() {
  local file="$1" line spec=""
  if [ ! -f "$file" ]; then
    printf 'ERROR: secrets manifest not found: %s\n' "$file" >&2
    return 1
  fi
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    line="${line%%#*}"
    line="${line#"${line%%[![:space:]]*}"}"
    line="${line%"${line##*[![:space:]]}"}"
    [ -z "$line" ] && continue
    spec="${spec:+${spec},}${line}=${line}:latest"
  done < "$file"
  if [ -z "$spec" ]; then
    printf 'ERROR: secrets manifest is empty: %s\n' "$file" >&2
    return 1
  fi
  printf '%s' "$spec"
}

SECRETS="$(build_secrets_arg "$SECRETS_FILE")"

# ---------------------------------------------------------------------------
# API image + service
# ---------------------------------------------------------------------------
log "building api image ${TAG}"
# buildx with --provenance=false --sbom=false and oci-mediatypes=false is REQUIRED:
# a default BuildKit push adds an attestation entry to an OCI image index, and Cloud
# Run's mirror then reports "Image not found" even though Docker Hub serves it.
API_META_FILE="${OUT_DIR}/api.metadata.json"
rm -f "$API_META_FILE"
docker buildx build --platform linux/amd64 --provenance=false --sbom=false \
  -t "${DH}/${API_IMAGE}:${TAG}" \
  -t "${DH}/${API_IMAGE}:latest" \
  --output type=image,push=true,oci-mediatypes=false \
  --metadata-file "$API_META_FILE" \
  -f backend/Dockerfile backend
API_DIGEST="$(extract_image_digest "$API_META_FILE" "api")"
log "api digest ${API_DIGEST}"

# Reuse the URLs the services already publish. Re-running `gcloud run services
# update` after the web deploy used to create a second API revision, which meant
# a second instance restore + a second Litestream generation on every release.
EXISTING_API_URL="$(gcloud run services describe "$API_SERVICE" --region "$REGION"   --format='value(status.url)' 2>/dev/null || true)"
EXISTING_WEB_URL="$(gcloud run services describe "$WEB_SERVICE" --region "$REGION"   --format='value(status.url)' 2>/dev/null || true)"
write_env_file "$EXISTING_API_URL" "$EXISTING_WEB_URL"

# Deploy a revision without traffic, prove it healthy, then shift traffic.
#
# Why: Cloud Run keeps the old revision alive while the new one boots. With a
# SQLite file behind Litestream, both instances restore the database and start
# their own replica generation, so a revision that comes up broken is only
# discovered after users hit it. Routing 0% first means the old revision keeps
# serving (and keeps writing) until the new one has answered a real health
# check, and the shift is a single atomic step.
deploy_traffic_gated() {
  local service="$1" image="$2" tag="$3"; shift 3
  local revision canary_url status deep

  log "deploying ${service} without traffic (canary tag ${tag})"
  # Cloud Run reads Docker Hub through mirror.gcr.io, which can answer "Image ... not found"
  # for a tag Docker Hub is already serving (pull-through cache lag, minutes long). The image
  # is not broken and rebuilding changes nothing, so retry the same reference instead: a
  # failed attempt costs nothing because --no-traffic keeps the live revision serving.
  local attempt=0 deploy_log="${OUT_DIR}/deploy.${service}.log"
  while :; do
    attempt=$((attempt + 1))
    if gcloud run deploy "$service" --image "$image" --region "$REGION" --no-traffic --tag "$tag" "$@" --quiet >"$deploy_log" 2>&1; then
      break
    fi
    if [ "$attempt" -ge 8 ] || ! grep -q "not found" "$deploy_log"; then
      log "FAILED: ${service} could not deploy ${image} (attempt ${attempt})"
      tail -20 "$deploy_log" >&2
      return 1
    fi
    log "attempt ${attempt}: ${image} is not in Cloud Run's mirror yet; retrying in 90s"
    sleep 90
  done

  revision="$(gcloud run services describe "$service" --region "$REGION"     --format='value(status.latestCreatedRevisionName)')"
  log "waiting for ${revision} to become ready"
  for _ in $(seq 1 60); do
    status="$(gcloud run revisions describe "$revision" --region "$REGION"       --format='value(status.conditions[0].status)' 2>/dev/null || echo "")"
    [ "$status" = "True" ] && break
    sleep 5
  done
  [ "$status" = "True" ] || { log "FAILED: ${revision} never became ready"; return 1; }

  # /health/deep exists on the API only: the SPA's catch-all answers that path
  # with index.html, so probing it on the web service proves nothing either way.
  probe_paths="/health"
  [ "$service" = "$API_SERVICE" ] && probe_paths="/health /health/deep"

  canary_url=""
  for _ in $(seq 1 8); do
    canary_url="$(gcloud run services describe "$service" --region "$REGION" \
      --format="value(status.traffic[?tag='${tag}'].url)" 2>/dev/null || true)"
    [ -n "$canary_url" ] && break
    sleep 10
  done
  if [ -z "$canary_url" ]; then
    # Without a canary URL there is no way to prove the new revision healthy
    # before it serves users. Refuse the traffic shift; the old revision stays live.
    log "FAILED: tag ${tag} has no URL; refusing to shift traffic without a canary pre-check"
    return 1
  fi

  # The shallow probe must answer immediately; the deep probe exercises the database and
  # the storage backend, which can take a few seconds after the revision reports Ready, so
  # it is polled. Both are gating: a revision whose database or storage mount is broken
  # looks perfectly healthy on /health alone.
  for path in $probe_paths; do
    code="000"
    attempts=1
    [ "$path" = "/health/deep" ] && attempts=6
    for attempt in $(seq 1 "$attempts"); do
      code="$(curl -s -m 20 -o /dev/null -w '%{http_code}' "${canary_url}${path}" || echo 000)"
      [ "$code" = "200" ] && break
      [ "$attempt" -lt "$attempts" ] && sleep 10
    done
    log "canary ${path} -> ${code}"
    if [ "$code" != "200" ]; then
      log "FAILED: ${revision} unhealthy at ${canary_url}${path}; leaving traffic on the old revision"
      return 1
    fi
  done

  prev="$(gcloud run services describe "$service" --region "$REGION" \
    --format='value(status.traffic[?percent==`100`].revisionName)' 2>/dev/null | head -1)"
  log "shifting 100% traffic to ${revision}"
  gcloud run services update-traffic "$service" --region "$REGION" --to-latest --quiet >/dev/null

  # Verify through the public URL: a revision can be Ready and still fail to
  # serve (bad entrypoint, missing secret), and /health alone cannot see a
  # broken database or storage mount. Both probes are gating after the shift;
  # a non-200 rolls traffic back to the revision that was serving before it.
  service_url="$(gcloud run services describe "$service" --region "$REGION" \
    --format='value(status.url)' 2>/dev/null || true)"
  for path in $probe_paths; do
    live="000"
    attempts=3
    [ "$path" = "/health/deep" ] && attempts=12
    for attempt in $(seq 1 "$attempts"); do
      live="$(curl -s -m 20 -o /dev/null -w '%{http_code}' "${service_url}${path}" || echo 000)"
      [ "$live" = "200" ] && break
      [ "$attempt" -lt "$attempts" ] && sleep 10
    done
    log "${revision} ${path} after shift -> ${live}"
    if [ "$live" != "200" ]; then
      if [ -n "$prev" ] && [ "$prev" != "$revision" ]; then
        log "FAILED: ${revision} serving ${live} at ${path} after shift — rolling back to ${prev}"
        gcloud run services update-traffic "$service" --region "$REGION" \
          --to-revisions "${prev}=100" --quiet >/dev/null
      else
        log "FAILED: ${revision} serving ${live} at ${path} after shift; no previous revision to roll back to"
      fi
      return 1
    fi
  done
  log "${revision} live"
  gcloud run services update-traffic "$service" --region "$REGION" --remove-tags "$tag" --quiet >/dev/null 2>&1 || true
  LAST_DEPLOYED_REVISION="$revision"
}

log "deploying ${API_SERVICE}"
deploy_traffic_gated "$API_SERVICE" "${DH}/${API_IMAGE}@${API_DIGEST}" "api${TAG//[-.]/}" \
  --service-account "${RUN_SA}@${PROJECT}.iam.gserviceaccount.com" \
  --allow-unauthenticated --port 8080 \
  --cpu 1 --memory 2Gi --concurrency 8 --timeout 900 \
  --min-instances 0 --max-instances 1 \
  --env-vars-file "$OUT_DIR/env.api.yaml" \
  --set-secrets "$SECRETS"
API_REVISION="$LAST_DEPLOYED_REVISION"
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
WEB_META_FILE="${OUT_DIR}/web.metadata.json"
rm -f "$WEB_META_FILE"
docker buildx build --platform linux/amd64 \
  --build-arg VITE_API_URL="$API_URL" \
  -t "${AR_WEB}/web:${TAG}" \
  -t "${AR_WEB}/web:latest" \
  --push \
  --metadata-file "$WEB_META_FILE" \
  frontend
WEB_DIGEST="$(extract_image_digest "$WEB_META_FILE" "web")"
log "web digest ${WEB_DIGEST}"

log "deploying ${WEB_SERVICE}"
deploy_traffic_gated "$WEB_SERVICE" "${AR_WEB}/web@${WEB_DIGEST}" "web${TAG//[-.]/}" \
  --allow-unauthenticated --port 8080 --cpu 1 --memory 512Mi \
  --min-instances 0 --max-instances 3
WEB_REVISION="$LAST_DEPLOYED_REVISION"

WEB_URL="$(gcloud run services describe "$WEB_SERVICE" --region "$REGION" --format='value(status.url)')"
log "web url ${WEB_URL}"

if [ -z "$EXISTING_API_URL" ] || [ -z "$EXISTING_WEB_URL" ] ||
   [ "$EXISTING_API_URL" != "$API_URL" ] || [ "$EXISTING_WEB_URL" != "$WEB_URL" ]; then
  log "service URLs changed - updating ${API_SERVICE} env (one extra revision)"
  write_env_file "$API_URL" "$WEB_URL"
  gcloud run services update "$API_SERVICE" --region "$REGION" \
    --env-vars-file "$OUT_DIR/env.api.yaml" --quiet
  API_REVISION="$(gcloud run services describe "$API_SERVICE" --region "$REGION" --format='value(status.latestCreatedRevisionName)')"
else
  log "service URLs unchanged - no extra API revision needed"
fi

write_release_manifest
log "wrote release manifest ${RELEASE_MANIFEST_FILE} and checksum ${RELEASE_CHECKSUM_FILE}"

cat <<EOF

Done.
  api      : ${API_URL} (${API_REVISION}, ${API_DIGEST})
  web      : ${WEB_URL} (${WEB_REVISION}, ${WEB_DIGEST})
  manifest : ${RELEASE_MANIFEST_FILE}
  checksum : ${RELEASE_CHECKSUM_FILE}

Manual follow-ups:
  1. Google OAuth authorized redirect URI: ${API_URL}/api/auth/google/callback
  2. Demo data is a baked SQLite snapshot (backend/data/demo.db). Writes —
     signups, uploads, credits — live in that instance's /tmp and reset when
     the instance recycles. Re-seed with backend/scripts/seed_demo_db.py.
  3. max-instances=1 is required: two instances would each hold their own copy
     of the database.
EOF
