# Cloud Run Migration

## Resume parse dispatch

Flow (Cloud Tasks enabled):
1. Upload/resume parse request triggers enqueue via `create_parse_task(applicant_id, applicant_dir)`.
2. Google Cloud Tasks POSTs to `{CLOUD_TASKS_TARGET_URL}/internal/parse` with JSON `{"applicant_id", "applicant_dir"}`.
3. `/internal/parse` authenticates (X-Internal-Token if `CLOUD_TASKS_SECRET` set, else Google OIDC with audience = `CLOUD_TASKS_TARGET_URL` when enabled), runs `parse_resume_task` in a threadpool, returns result.

Local fallback:
- If `CLOUD_TASKS_ENABLED=false` (default) or dispatch fails, the routers fall back to FastAPI `BackgroundTasks` calling `parse_resume_task` directly (unchanged local behavior). Upload/parse never fail due to queue issues.

Required env vars (Cloud Run):
- `CLOUD_TASKS_ENABLED=true`
- `CLOUD_TASKS_PROJECT`
- `CLOUD_TASKS_LOCATION` (default `us-central1`)
- `CLOUD_TASKS_QUEUE` (default `career-sync-parse`)
- `CLOUD_TASKS_TARGET_URL` (service base URL, used as OIDC audience)
- `CLOUD_TASKS_SERVICE_ACCOUNT` (for OIDC token)
- `CLOUD_TASKS_SECRET` (optional shared secret; if set, must match `X-Internal-Token`)
