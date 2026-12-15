#!/usr/bin/env bash
# One-time (and idempotent) GCP IAM bootstrap for CareerSync Cloud Run deploys.
#
#   ./deploy/cloudrun/bootstrap-iam.sh
#
# Run this with project IAM admin permissions whenever setting up a new GCP
# project or after adding a secret to deploy/cloudrun/secrets.list:
#   1. Enables run.googleapis.com and secretmanager.googleapis.com
#   2. Creates the runtime service account (careersync-run) if absent
#   3. Verifies every secret in deploy/cloudrun/secrets.list exists
#   4. Grants roles/secretmanager.secretAccessor per secret (least privilege)
#   5. Removes any legacy project-level roles/secretmanager.secretAccessor
#      binding for careersync-run only after all per-secret bindings succeed
set -euo pipefail

PROJECT=${PROJECT:-gen-lang-client-0977081292}
RUN_SA=${RUN_SA:-careersync-run}
SA_EMAIL="${RUN_SA}@${PROJECT}.iam.gserviceaccount.com"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

SECRETS_FILE="${SECRETS_FILE:-deploy/cloudrun/secrets.list}"

log() { printf '\n==> %s\n' "$*"; }

load_secrets() {
  local file="$1" line
  if [ ! -f "$file" ]; then
    printf 'ERROR: secrets manifest not found: %s\n' "$file" >&2
    return 1
  fi
  SECRETS_LIST=()
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    line="${line%%#*}"
    line="${line#"${line%%[![:space:]]*}"}"
    line="${line%"${line##*[![:space:]]}"}"
    [ -z "$line" ] && continue
    SECRETS_LIST+=("$line")
  done < "$file"
  if [ "${#SECRETS_LIST[@]}" -eq 0 ]; then
    printf 'ERROR: secrets manifest is empty: %s\n' "$file" >&2
    return 1
  fi
}

log "project ${PROJECT} / runtime service account ${SA_EMAIL}"
gcloud config set project "$PROJECT" --quiet

log "enabling required APIs"
for api in run.googleapis.com secretmanager.googleapis.com; do
  gcloud services enable "$api" --quiet
done

log "ensuring runtime service account ${RUN_SA}"
if ! gcloud iam service-accounts describe "$SA_EMAIL" --project="$PROJECT" >/dev/null 2>&1; then
  gcloud iam service-accounts create "$RUN_SA" --project="$PROJECT" --display-name="$RUN_SA"
else
  log "service account ${SA_EMAIL} already exists"
fi

load_secrets "$SECRETS_FILE"

log "verifying ${#SECRETS_LIST[@]} required secret(s) exist in Secret Manager"
MISSING_SECRETS=()
for secret in "${SECRETS_LIST[@]}"; do
  if ! gcloud secrets describe "$secret" --project="$PROJECT" >/dev/null 2>&1; then
    MISSING_SECRETS+=("$secret")
  fi
done
if [ "${#MISSING_SECRETS[@]}" -gt 0 ]; then
  printf 'ERROR: missing Secret Manager secret(s) in project %s:\n' "$PROJECT" >&2
  for secret in "${MISSING_SECRETS[@]}"; do
    printf '  - %s\n' "$secret" >&2
  done
  printf 'Create each missing secret first with:\n  gcloud secrets create <NAME> --project=%s --data-file=-\n' "$PROJECT" >&2
  exit 1
fi

log "granting per-secret roles/secretmanager.secretAccessor to ${SA_EMAIL}"
for secret in "${SECRETS_LIST[@]}"; do
  gcloud secrets add-iam-policy-binding "$secret" \
    --project="$PROJECT" \
    --member="serviceAccount:${SA_EMAIL}" \
    --role="roles/secretmanager.secretAccessor" \
    --quiet >/dev/null
done

log "checking for legacy project-level roles/secretmanager.secretAccessor binding"
HAS_PROJECT_BINDING="$(gcloud projects get-iam-policy "$PROJECT" \
  --flatten="bindings[].members" \
  --filter="bindings.role=roles/secretmanager.secretAccessor AND bindings.members=serviceAccount:${SA_EMAIL}" \
  --format="value(bindings.members)")"
if [ -n "$HAS_PROJECT_BINDING" ]; then
  log "removing legacy project-level roles/secretmanager.secretAccessor binding for ${SA_EMAIL}"
  gcloud projects remove-iam-policy-binding "$PROJECT" \
    --member="serviceAccount:${SA_EMAIL}" \
    --role="roles/secretmanager.secretAccessor" \
    --quiet >/dev/null
else
  log "no legacy project-level roles/secretmanager.secretAccessor binding found"
fi

log "IAM bootstrap complete (${#SECRETS_LIST[@]} per-secret bindings applied)"
