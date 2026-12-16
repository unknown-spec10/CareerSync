#!/usr/bin/env bash
# Deploy the CareerSync demo to Cloud Run: one API service + one web service.
#
#   ./deploy/cloudrun/deploy.sh                 # build both images, push to Artifact Registry,
#                                               # deploy Cloud Run by immutable @sha256 digest
#   ./deploy/cloudrun/deploy.sh --deploy-only   # deploy pre-built @sha256 digests (used by CI)
#
# Demo profile facts (see docs/operations/deployment.md):
#   * SQLite database baked into the image, copied to /tmp at boot
#   * therefore max-instances = 1 and writes are lost on restart
#   * resume parsing runs inside the upload request (no Cloud Tasks, no queue)
#
# Non-secret config comes from deploy/cloudrun/config.demo.yaml plus optional
# environment variable overrides (GitHub Environment vars in CI). No local .env
# file is read. Secret VALUES are never read or printed here; Cloud Run mounts
# them from Secret Manager via --set-secrets.
#
# One-time GCP bootstrap (API enablement, Artifact Registry repository creation
# and cleanup policy, runtime service account, and IAM bindings) is documented
# in docs/operations/deployment.md and is NOT mutated at deploy time.
set -euo pipefail

DEPLOY_ONLY=false
while [ "$#" -gt 0 ]; do
  case "$1" in
    --deploy-only)
      DEPLOY_ONLY=true
      shift
      ;;
    *)
      echo "ERROR: unknown argument: $1" >&2
      echo "Usage: $0 [--deploy-only]" >&2
      exit 2
      ;;
  esac
done

PROJECT=${PROJECT:-gen-lang-client-0977081292}
# us-central1 per the org standard (other Cloud Run services live there).
REGION=${REGION:-us-central1}
# API image stays public on Docker Hub (Cloud Run cannot pull these public repos
# through mirror.gcr.io, and Artifact Registry bills per GB for no benefit here).
# The web image is the only one kept in Artifact Registry.
DH_USER=${DH_USER:-deepdocker2023}
API_IMAGE=${API_IMAGE:-careersync-api}
AR_REPO=${AR_REPO:-careersync}
AR_BASE="${REGION}-docker.pkg.dev/${PROJECT}/${AR_REPO}"
API_SERVICE=${API_SERVICE:-careersync-api}
WEB_SERVICE=${WEB_SERVICE:-careersync-web}
RUN_SA=${RUN_SA:-careersync-run}
CONFIG_FILE=${CONFIG_FILE:-deploy/cloudrun/config.demo.yaml}
API_IMAGE_REF=${API_IMAGE_REF:-}
WEB_IMAGE_REF=${WEB_IMAGE_REF:-}

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

if [ -z "${TAG:-}" ]; then
  if git rev-parse --verify HEAD >/dev/null 2>&1; then
    TAG="$(git rev-parse HEAD)"
  else
    TAG="$(date +%Y%m%d-%H%M%S)"
  fi
fi

# Sanitize a short lowercase alphanumeric suffix for Cloud Run canary tags.
TAG_SUFFIX="$(printf '%s' "$TAG" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9' | cut -c1-12)"
[ -n "$TAG_SUFFIX" ] || TAG_SUFFIX="canary"

OUT_DIR="deploy/cloudrun/.generated"
mkdir -p "$OUT_DIR"

log() { printf '\n==> %s\n' "$*"; }

# ---------------------------------------------------------------------------
# Non-secret config, derived from committed config.demo.yaml + env overrides.
# ---------------------------------------------------------------------------
CONFIG_KEYS="APP_ENV GOOGLE_CLIENT_ID GOOGLE_SEARCH_ENGINE_ID ADMIN_EMAIL GMAIL_USER \
OPENCODE_API_BASE_URL OPENCODE_CHAT_MODEL MODEL_CHAT_PRIMARY_PROVIDER MODEL_CHAT_PRIMARY_NAME \
MODEL_EXPLAIN_PRIMARY_PROVIDER MODEL_EXPLAIN_PRIMARY_NAME MODEL_STT_PROVIDER MODEL_STT_NAME \
EMBEDDING_MODEL MAX_RECOMMENDATIONS"

write_env_file() { # $1=api url (may be empty)  $2=web url (may be empty)
  local api_url="$1" web_url="$2" f="$OUT_DIR/env.api.yaml"
  local dynamic_keys="GCS_PROJECT_ID BACKEND_URL FRONTEND_URL CORS_ORIGINS"

  if [ ! -f "$CONFIG_FILE" ]; then
    echo "ERROR: non-secret config file not found: ${CONFIG_FILE}" >&2
    return 1
  fi

  : > "$f"
  # Copy committed non-secret defaults, omitting any key that will be overridden
  # by an exported environment variable or dynamic URL/project key below.
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      ""|\#*) continue ;;
    esac
    local key="${line%%:*}"
    key="${key// /}"
    local skip=false
    for dk in $dynamic_keys; do
      if [ "$key" = "$dk" ]; then
        skip=true
        break
      fi
    done
    if [ "$skip" = "false" ]; then
      for ck in $CONFIG_KEYS; do
        if [ "$key" = "$ck" ] && [ -n "${!ck:-}" ]; then
          skip=true
          break
        fi
      done
    fi
    [ "$skip" = "false" ] && printf '%s\n' "$line" >> "$f"
  done < "$CONFIG_FILE"

  # Append non-empty environment variable overrides (e.g. GitHub Environment vars).
  for key in $CONFIG_KEYS; do
    local val="${!key:-}"
    if [ -n "$val" ]; then
      printf '%s: "%s"\n' "$key" "${val//\"/\\\"}" >> "$f"
    fi
  done

  cat >> "$f" <<EOF
GCS_PROJECT_ID: "${PROJECT}"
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

extract_digest() { # $1=buildx metadata json file
  python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))["containerimage.digest"])' "$1"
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
      "image_tag": "${API_IMAGE_REF%%@*}:${TAG}",
      "image_digest": "${API_DIGEST}",
      "image_ref": "${API_IMAGE_REF}",
      "revision": "${API_REVISION}",
      "url": "${API_URL}"
    },
    "web": {
      "service": "${WEB_SERVICE}",
      "image_tag": "${WEB_IMAGE_REF%%@*}:${TAG}",
      "image_digest": "${WEB_DIGEST}",
      "image_ref": "${WEB_IMAGE_REF}",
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
  local revision canary_url status prev service_url live attempts path probe_paths code

  log "deploying ${service} without traffic (canary tag ${tag})"
  local deploy_log="${OUT_DIR}/deploy.${service}.log"
  if ! gcloud run deploy "$service" --project "$PROJECT" --image "$image" --region "$REGION" \
    --no-traffic --tag "$tag" "$@" --quiet >"$deploy_log" 2>&1; then
    log "FAILED: ${service} could not deploy ${image}"
    tail -20 "$deploy_log" >&2
    return 1
  fi

  revision="$(gcloud run services describe "$service" --project "$PROJECT" --region "$REGION" \
    --format='value(status.latestCreatedRevisionName)')"
  log "waiting for ${revision} to become ready"
  for _ in $(seq 1 60); do
    status="$(gcloud run revisions describe "$revision" --project "$PROJECT" --region "$REGION" \
      --format='value(status.conditions[0].status)' 2>/dev/null || echo "")"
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
    canary_url="$(gcloud run services describe "$service" --project "$PROJECT" --region "$REGION" \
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

  # shellcheck disable=SC2016
  prev="$(gcloud run services describe "$service" --project "$PROJECT" --region "$REGION" \
    --format='value(status.traffic[?percent==`100`].revisionName)' 2>/dev/null | head -1)"
  log "shifting 100% traffic to ${revision}"
  gcloud run services update-traffic "$service" --project "$PROJECT" --region "$REGION" \
    --to-latest --quiet >/dev/null

  # Verify through the public URL: a revision can be Ready and still fail to
  # serve (bad entrypoint, missing secret), and /health alone cannot see a
  # broken database or storage mount. Both probes are gating after the shift;
  # a non-200 rolls traffic back to the revision that was serving before it.
  service_url="$(gcloud run services describe "$service" --project "$PROJECT" --region "$REGION" \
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
        gcloud run services update-traffic "$service" --project "$PROJECT" --region "$REGION" \
          --to-revisions "${prev}=100" --quiet >/dev/null
      else
        log "FAILED: ${revision} serving ${live} at ${path} after shift; no previous revision to roll back to"
      fi
      return 1
    fi
  done
  log "${revision} live"
  gcloud run services update-traffic "$service" --project "$PROJECT" --region "$REGION" \
    --remove-tags "$tag" --quiet >/dev/null 2>&1 || true
  LAST_DEPLOYED_REVISION="$revision"
}

log "project ${PROJECT} / region ${REGION} / repo ${AR_BASE}"

if [ "$DEPLOY_ONLY" = "true" ]; then
  if [[ "$API_IMAGE_REF" != *@sha256:* ]] || [[ "$WEB_IMAGE_REF" != *@sha256:* ]]; then
    echo "ERROR: --deploy-only requires API_IMAGE_REF and WEB_IMAGE_REF with immutable @sha256: digests" >&2
    exit 1
  fi
  API_DIGEST="${API_IMAGE_REF##*@}"
  WEB_DIGEST="${WEB_IMAGE_REF##*@}"
else
  gcloud auth configure-docker "${REGION}-docker.pkg.dev" --quiet

  # -------------------------------------------------------------------------
  # API image (Docker Hub, no attestation index so Cloud Run mirror can pull it)
  # -------------------------------------------------------------------------
  log "building api image ${DH_USER}/${API_IMAGE}:${TAG}"
  API_META="${OUT_DIR}/api.metadata.json"
  docker buildx build --platform linux/amd64 --provenance=false --sbom=false \
    --output type=image,push=true,oci-mediatypes=false \
    --metadata-file "$API_META" \
    -t "${DH_USER}/${API_IMAGE}:${TAG}" \
    -t "${DH_USER}/${API_IMAGE}:latest" \
    -f backend/Dockerfile backend
  API_DIGEST="$(extract_digest "$API_META")"
  API_IMAGE_REF="${DH_USER}/${API_IMAGE}@${API_DIGEST}"
  log "api digest ${API_IMAGE_REF}"
fi

# Reuse the URLs the services already publish. Re-running `gcloud run services
# update` after the web deploy used to create a second API revision, which meant
# a second instance restore + a second Litestream generation on every release.
EXISTING_API_URL="$(gcloud run services describe "$API_SERVICE" --project "$PROJECT" --region "$REGION" --format='value(status.url)' 2>/dev/null || true)"
EXISTING_WEB_URL="$(gcloud run services describe "$WEB_SERVICE" --project "$PROJECT" --region "$REGION" --format='value(status.url)' 2>/dev/null || true)"
write_env_file "$EXISTING_API_URL" "$EXISTING_WEB_URL"

log "deploying ${API_SERVICE} (${API_IMAGE_REF})"
deploy_traffic_gated "$API_SERVICE" "$API_IMAGE_REF" "api${TAG_SUFFIX}" \
  --service-account "${RUN_SA}@${PROJECT}.iam.gserviceaccount.com" \
  --allow-unauthenticated --port 8080 \
  --cpu 1 --memory 2Gi --concurrency 8 --timeout 900 \
  --min-instances 0 --max-instances 1 \
  --env-vars-file "$OUT_DIR/env.api.yaml" \
  --set-secrets "$SECRETS"
API_REVISION="$LAST_DEPLOYED_REVISION"
API_URL="$(gcloud run services describe "$API_SERVICE" --project "$PROJECT" --region "$REGION" --format='value(status.url)')"
log "api url ${API_URL}"

# ---------------------------------------------------------------------------
# Web image + service (Vite bakes the API URL at build time)
# ---------------------------------------------------------------------------
if [ "$DEPLOY_ONLY" != "true" ]; then
  log "building web image ${AR_BASE}/web:${TAG}"
  WEB_META="${OUT_DIR}/web.metadata.json"
  docker buildx build --platform linux/amd64 \
    --provenance=mode=max --sbom=true \
    --push \
    --metadata-file "$WEB_META" \
    --build-arg VITE_API_URL="$API_URL" \
    -t "${AR_BASE}/web:${TAG}" \
    -f frontend/Dockerfile frontend
  WEB_DIGEST="$(extract_digest "$WEB_META")"
  WEB_IMAGE_REF="${AR_BASE}/web@${WEB_DIGEST}"
  log "web digest ${WEB_IMAGE_REF}"
fi

log "deploying ${WEB_SERVICE} (${WEB_IMAGE_REF})"
deploy_traffic_gated "$WEB_SERVICE" "$WEB_IMAGE_REF" "web${TAG_SUFFIX}" \
  --allow-unauthenticated --port 8080 --cpu 1 --memory 512Mi \
  --min-instances 0 --max-instances 3
WEB_REVISION="$LAST_DEPLOYED_REVISION"

WEB_URL="$(gcloud run services describe "$WEB_SERVICE" --project "$PROJECT" --region "$REGION" --format='value(status.url)')"
log "web url ${WEB_URL}"

if [ -z "$EXISTING_API_URL" ] || [ -z "$EXISTING_WEB_URL" ] ||
   [ "$EXISTING_API_URL" != "$API_URL" ] || [ "$EXISTING_WEB_URL" != "$WEB_URL" ]; then
  log "service URLs changed - updating ${API_SERVICE} env (one extra revision)"
  write_env_file "$API_URL" "$WEB_URL"
  gcloud run services update "$API_SERVICE" --project "$PROJECT" --region "$REGION" \
    --env-vars-file "$OUT_DIR/env.api.yaml" --quiet
  API_REVISION="$(gcloud run services describe "$API_SERVICE" --project "$PROJECT" --region "$REGION" --format='value(status.latestCreatedRevisionName)')"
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
