# Troubleshooting

Symptoms this profile actually produces, the code that produces them, and what to check.
Commands assume the API on `http://localhost:8000` and the demo database at `/tmp/careersync.db`;
substitute your own `SQLITE_PATH` (on Windows a drive path such as D:\tmp\careersync.db).

## Health endpoints

| Endpoint | What it covers |
|---|---|
| `GET /health` (alias `/api/health`) | Static `{"status": "ok"}`. Touches nothing, so a platform probe cannot flap it. |
| `GET /health/deep` (alias `/api/health/deep`) | `SELECT 1` through the app's session factory, the storage backend's `healthcheck()`, the `alembic_version`/`SCHEMA_HEAD` check, and (SQLite) WAL mode plus free space. 200 only when all pass; otherwise 503 with `status: "degraded"` and generic `"ok"`/`"unavailable"` `detail` values per check (full diagnostics are written to server logs). The result is cached for 30 s. |

`/health/deep` does **not** check the LLM provider, the parse pipeline, email delivery, or the
frontend. A 200 means "database answered and upload storage is writable", nothing more.

## Symptom → cause → fix

| Symptom | Likely cause | What to check / fix |
|---|---|---|
| `/health/deep` 503, `checks.database.ok=false`, detail `unavailable` | The engine cannot open the database file or the file is corrupt/locked (exact error is logged server-side) | Check the server logs for `Deep health database probe failed` and verify that `SQLITE_PATH` and its parent directory exist; on Cloud Run confirm the entrypoint logged `seeded sqlite database: /app/demo.db -> /tmp/careersync.db`. Remember the 30 s cache: a fix does not clear a cached 503 immediately. |
| `/health/deep` 503, `checks.storage.ok=false`, detail `unavailable` | Local: `FILE_STORAGE_PATH` missing, or not writable by the process uid. GCS: bucket unreadable with the runtime credentials (exact path/bucket/error is logged server-side) | Check the server logs for `storage healthcheck failed`. Local: `mkdir -p "$FILE_STORAGE_PATH"`, check ownership of a Docker volume mounted over it. GCS: the runtime service account needs object list on `GCS_BUCKET_NAME`; the probe lists one object, not bucket metadata. |
| Container exits before uvicorn, a JSON line with `"logger": "entrypoint"`, `"severity": "ERROR"`, message starting `FATAL:` | One of the entrypoint's ordered steps failed | Steps run in this order: Litestream restore, SQLite copy, storage write probe, Secret Manager (only when `GCP_PROJECT` is set), then `alembic_bootstrap`. The message names the failing step; read it before changing anything else. |
| Entrypoint JSON `"message": "FATAL: Alembic bootstrap failed: …"` or a local `RuntimeError: alembic_version is missing` / `expected …` | The database was not migrated, a migration failed, or the file is partial/foreign | Run `python -m app.db.alembic_bootstrap` from `backend/`. A blank file upgrades; a pre-Alembic file is converged and stamped once. A partial/foreign file is refused by design — rebuild it with `alembic upgrade head` rather than forcing a stamp. |
| `FATAL: storage path /tmp/raw_files is not writable by uid 10001: …` | A volume mounted over `FILE_STORAGE_PATH` arrived owned by another uid | Recreate the volume, or `chown` the mount to the runtime uid. `docker-compose.local.yml` mounts `careersync_uploads` at `/tmp/raw_files`. |
| `FATAL: GCP_PROJECT is set but google-cloud-secret-manager is not installed in this image` | `GCP_PROJECT` set on an image that has no Secret Manager SDK | Unset `GCP_PROJECT` and inject values as env vars (`--set-secrets` / compose `environment:`). This checkout ships `google-cloud-storage` only. |
| `FATAL: required Secret Manager secret(s) missing or empty: projects/...` | Secret does not exist, or the runtime service account lacks per-secret `roles/secretmanager.secretAccessor` | Create the named secret, ensure it is listed in `deploy/cloudrun/secrets.list`, and re-run `deploy/cloudrun/bootstrap-iam.sh` to grant `roles/secretmanager.secretAccessor` on that specific secret (avoid project-level bindings). A `PermissionDenied` is reported as its own fatal message naming the path. |
| Boot succeeds, log says `litestream restore rc=…` and then the data is the old seed | Restore failed; the entrypoint continues from the baked snapshot by design | Check the replica URL (`LITESTREAM_REPLICA_URL`) and that the bucket is reachable. `no replica … yet — starting from the baked seed` on a first boot is normal. |
| 401 with detail `Session expired due to a password change. Please log in again.` | Working as designed: the token's `iat` is at or before `password_changed_at` | Log in again. Every token issued before a password change or reset is rejected; a token with no `iat` (or a malformed one) also fails closed once a change exists. |
| 401 `Could not validate credentials` / `Invalid authentication credentials` after a restart | `SECRET_KEY` is shorter than 32 chars, so a new ephemeral key was generated at boot | Set a 32+ char `SECRET_KEY` (the log has one `SECURITY: … EPHEMERAL per-boot JWT key` warning). |
| 403 `Account is deactivated` | `is_active` is false | Reactivate the user; the check is in `get_current_user`. |
| 400 `This email is already registered with a different sign-in method.` | Account was created through Google OAuth and has no password hash | Sign in with Google, or use "forgot password" to set a password; the reset flips `login_method` back to `password`. |
| 403 `Access denied. You do not own this profile.` | Request authenticated as a different student, or the applicant was looked up by the wrong identifier | Compare the token's user with `applicants.user_id`; see the identifier note below. |
| Browser console: `has been blocked by CORS policy`; `curl` to the same URL works | The page's origin is not in `CORS_ORIGINS` (exact match on scheme, host and port, no trailing slash) | Add the exact origin and restart. `deploy/cloudrun/deploy.sh` writes only the web service URL; compose writes `:8090`. Empty `CORS_ORIGINS` allows no browser origin at all. |
| Browser requests hit the SPA and return HTML instead of JSON (`Unexpected token '<'`) | `VITE_API_URL` was empty at build time, so the SPA calls `/api/...` on its own origin and nginx's SPA fallback serves `index.html` | Rebuild the web image with `VITE_API_URL` set to the API origin. `frontend/Dockerfile` bakes it; changing it later has no effect. |
| Browser blocks the API call with a CSP violation mentioning `connect-src`, while the request itself is fine | The nginx CSP was not templated: `__API_ORIGIN__` is still literal (browsers ignore it) and the API origin is plain HTTP | Check the built server block (generated from `frontend/nginx.conf`) for the substituted origin. The substitution happens in `frontend/Dockerfile` at image build, from the same `VITE_API_URL` build arg. |
| Google returns `redirect_uri_mismatch` | `BACKEND_URL` is not the public API origin, or ends in `/` (the code appends `/api/auth/google/callback` verbatim) | Set `BACKEND_URL` to the API base with no trailing slash and register `{BACKEND_URL}/api/auth/google/callback` on the OAuth client. |
| `422 Unprocessable Entity` on `/api/learning-paths/applicant/app_…` | That route declares `applicant_id: int`; the string external id cannot bind | Pass the integer `applicants.id` (the upload response's `db_id`). |
| `403 Access denied. You can only parse your own resume.` when re-parsing your own upload | `POST /parse/{applicant_id}` was given the integer `db_id`; it looks owners up by the `app_<32 hex>` string | Send the external `applicant_id`. |
| Recommendations are empty for a fresh applicant | Parse did not reach `accepted`, so embedding + recommendation chaining was skipped | Inspect `llm_parsed_records.parse_status`: only `accepted` triggers the chain; `pending_review` writes a `human_reviews` row instead. |
| Parse never leaves `processing` | The work was killed before it could report: a container recycle, the request timeout, or throttled background work on Cloud Run. A parse that *raises* is now recorded as `failed` with `needs_review`, so a row still sitting in `processing` means the process died, not that the parse errored | Check the instance logs around the upload time and re-run `POST /parse/{applicant_id}`. Run with `ASYNC_PARSE_ENABLED=false` (inline parse, as `deploy/cloudrun/deploy.sh` does) or `?sync=true` so the request owns the work. |
| Upload succeeds, then the request times out after ~15 minutes | Inline parse on Cloud Run, where `--timeout 900` caps the request | Check the parse log; large scanned PDFs are the usual cause. OCR plus rule extraction is CPU-bound in-request on this profile. |
| Writes vanish, accounts must re-register, credits reset | Expected: SQLite lives in `/tmp` and dies with the instance; `--max-instances=1` is a correctness constraint, not a suggestion | Treat the database as disposable. Litestream restore limits the loss to writes that had not been replicated yet; it does not make the file durable across a concurrent-instance deploy. |
| `GET /api/jobs` returns `[]` | The API is reading an empty database: wrong `SQLITE_PATH`, or the baked seed was never copied | The image's `backend/data/demo.db` holds 20 jobs and 17 users. Check the entrypoint line `seeded sqlite database: …` and that `SQLITE_PATH` points at the file it copied (`DB_BACKEND=sqlite`). |
| Chat features 500, or interview questions are generic and repetitive | `OPENCODE_API_KEY` is empty (startup warning `OPENCODE_API_KEY not set - chat features will raise`) | Set the key. Callers with fallbacks degrade quietly: interview generation pads from the static bank, explanations return `offline_fallback`, learning paths use the template. Endpoints without a fallback surface a 5xx. |
| `OPENCODE_API_KEY` is set but responses are empty strings | Reasoning model spent the whole `max_tokens` budget on `reasoning_content`; the router logs `finish_reason=length` and `reasoning_tokens=<n>` and raises an explicit empty-content error | This is the default: `OPENCODE_DISABLE_REASONING=true` sends `reasoning_effort: "none"`. Only an explicit `OPENCODE_DISABLE_REASONING=false` re-enables reasoning; check for that override before changing model or caps. |
| Setting `GEMINI_MOCK_MODE=true` changes nothing | `[inert]` No code reads it in this checkout | Nothing to fix: the mock path (`_mock_completion`) is defined but never called. Stub at the HTTP boundary instead, as the tests do. |
| `429 Rate limit exceeded. Max 5 requests per 300 seconds.` on `POST /parse/{applicant_id}` or `/api/auth/forgot-password` | Per-IP/per-path soft throttle in `rate_limit()`; the parse route has the same 5 / 300 s budget as `/upload`, counted after the ownership check | Wait out the 300-second window; the bucket is per IP and path, and `?sync=true` does not bypass it. The in-process bucket resets on restart; nothing is stored in the DB. |
| Reset or verification mail never arrives, yet the API answers success | Missing Gmail credentials, the 3-per-hour per-email cap (fourth and subsequent sends are suppressed with a uniform 200 response and a warning log), or a blocked port | Set `GMAIL_USER` **and** `GMAIL_APP_PASSWORD` (an App Password, not the account password); delivery is hard-coded to `smtp.gmail.com:587` with STARTTLS and a 20 s timeout. Both endpoints return intentionally uniform 200 responses so they cannot reveal whether the address exists, is already verified, hit the hourly cap, or failed to send; check the API log for `Gmail credentials not configured` or `hourly cap reached`. |
| `429 Too many failed login attempts. Try again later.` on `/api/auth/login` | Five failed credentials for one address in 15 minutes (`security_attempts` key `login:<email>`) | Wait out the 15-minute window. A successful login clears the counter; the same five-failure lockout protects `/api/auth/change-password` against a stolen token guessing the current password. |
| `opencode circuit breaker is OPEN.` | A failed call tripped the breaker; it stays open for 60 s | Wait 60 s for a half-open trial, or reset the row: `python -c "import sqlite3;c=sqlite3.connect('/tmp/careersync.db');c.execute(\"UPDATE rate_limit_state SET state='CLOSED', last_call_at=0, last_state_change=0, trial_start_time=0 WHERE name='opencode'\");c.commit()"`. A 400/401/403 does not trip it; timeouts and 5xx do. |
| AI calls are slow (about 3 s apart) | Pacing, not a fault: 20 calls/minute per limiter (`min_interval = 60/20`) | Nothing to fix unless you change the constant. `RATE_LIMIT_DB_BACKED=true` shares the pacing through `rate_limit_state`. |
| Cloud Run revision never becomes ready | Container does not listen on the injected `PORT`, or the boot steps above failed | `deploy/cloudrun/deploy.sh` passes `--port 8080`; the container must bind it. It refuses to shift traffic until both `/health` and `/health/deep` return 200 (`/health` immediately, `/health/deep` polled up to six times, 10 s apart). |

## Notes

**What `/health/deep` returning 503 actually tells you.** Four independent checks, all reported
in the body with generic `"ok"` or `"unavailable"` `detail` values (internal paths, bucket names,
free space, Alembic revisions, and raw exceptions are logged server-side rather than returned to
unauthenticated callers). `database` is a single `SELECT 1` on the app's configured engine — it
catches a missing file, a read-only mount, a locked database, and (in the Postgres profile)
credentials or pool exhaustion. `storage` calls the configured backend: for `local` it writes and
deletes a `.health-probe` file and logs mountpoint status; for `gcs` it lists one object. `schema`
compares `alembic_version` with `SCHEMA_HEAD`; a stale revision is a failed boot, not a warning.
`sqlite` checks WAL mode and at least 100 MiB free beside the file. The 30 s cache exists so a
one-minute uptime monitor cannot turn into load — it also means a fixed problem can still report
503 for half a minute.

**Boot failures come from the entrypoint, not from FastAPI.** `backend/docker-entrypoint.py`
runs six steps before uvicorn: (1) Litestream restore when `DB_BACKEND=sqlite` and
`LITESTREAM_REPLICA_URL` is set — a failure is logged (`litestream restore rc=…`) and boot
continues from the baked seed; (2) copy `DEMO_DB_PATH` to `SQLITE_PATH` if the target is absent,
logging `no baked sqlite database at …` and starting empty when the source is missing;
(3) write-probe `FILE_STORAGE_PATH`; (4) load Secret Manager values when `GCP_PROJECT` is set;
(5) run `alembic_bootstrap`; (6) exec the command, wrapped in `litestream replicate` when
replication is configured. Steps 3, 4 and 5 are the ones that abort the container: they emit a
JSON line with `"logger": "entrypoint"` and message `FATAL: …`, naming the path, secret or
migration, and exit 1. By the time uvicorn logs anything, all six have already passed.

**A 401 right after changing or resetting a password is correct.** `create_access_token` embeds
`iat`; `_token_is_revoked` revokes a token when `iat <= password_changed_at`, truncating the
change time to whole seconds so a token minted in the same second is also revoked. Tokens with
no `iat`, or an unparseable one, fail closed as soon as `password_changed_at` is set. The client
has to log in again; there is no refresh endpoint.

**CORS and CSP are two separate gates.** The backend rejects the request (Starlette CORSMiddleware,
credentials allowed, origins matched exactly) and the browser's CSP decides whether the request
may be attempted at all. `frontend/nginx.conf` allows `'self' https:` plus the templated
`__API_ORIGIN__`; `frontend/Dockerfile` replaces that placeholder with the `VITE_API_URL` build
arg. Changing one of `CORS_ORIGINS`, `VITE_API_URL` and the nginx build without the others
produces a failure that looks like a backend outage but never reaches the backend.

**The identifier class of bug.** Two identifiers exist for the same applicant: `applicant_id`
is the string `app_<32 hex>` the API exposes, `applicants.id` is the integer that foreign keys
use. Helpers such as `resolve_applicant` and `GET /api/applicant/{id}` accept either; routes
typed `applicant_id: int` (`/api/learning-paths/applicant/{applicant_id}`) reject the string
with 422, and `POST /parse/{applicant_id}` resolves ownership by the string, so an integer id
yields 403. The upload response returns both (`applicant_id` and `db_id`) for this reason —
pick the one the route asks for.

**Parse "stuck" is usually the dispatch mode.** With `ASYNC_PARSE_ENABLED=true`, uploads and
`POST /parse/{id}` hand the work to the request's `BackgroundTasks` and return `parse_task_id`.
There is no queue and no internal parse route in this checkout: Cloud Tasks was removed and
`backend/app/tasks/dispatch.py` has no other branch. Cloud Run throttles CPU after the response,
so the queued job may never finish and the row sits at `parse_status='processing'` forever. The
demo deploy therefore sets `ASYNC_PARSE_ENABLED=false` and parses inside the request (bounded by
`--timeout 900`); `?sync=true` forces the same path locally. On Cloud Run it must be false —
nothing else will pick the job up.

**Data that "reverts" is not a bug.** The SQLite file is per-instance in `/tmp`, the entrypoint
restores it from the Litestream replica at boot, and the API is pinned to `--max-instances=1`.
A recycle loses anything not yet replicated; two instances would each hold their own copy. The
web service may run up to 3 instances because it holds no state.

**AI failures split into "missing key" and "provider failure".** With no `OPENCODE_API_KEY`,
startup logs a warning and each call raises `ValueError: OpenCode API key is not configured.`;
the router makes exactly one attempt and has no fallback chain, so each caller decides.
Provider failures are different: 4xx raises without touching the breaker, while timeouts and
5xx call `report_failure()` and open the circuit. `GEMINI_MOCK_MODE` does nothing here — old
docs describe it as the global mock switch, but no code reads it and `_mock_completion` is
unreferenced.

**Resetting the AI limiter and breaker.** State is one row per limiter name in
`rate_limit_state` (`opencode`, plus `groq` if that limiter is ever used). Update `state` to
`CLOSED`, `last_call_at` to 0 and `trial_start_time` to 0, as in the table above. With
`RATE_LIMIT_DB_BACKED=false`, or when the database is unreachable, the same state lives in the
process and a restart clears it. The HTTP throttle in `backend/app/routers/deps.py` is a `defaultdict`
keyed by client IP and path — restart-only, and per worker.

**Email needs both halves.** `GMAIL_USER` + `GMAIL_APP_PASSWORD`, an App Password with 2FA
enabled, port 587 with STARTTLS. Port 465 is not used. Missing credentials make the send
functions return `False`, the caller logs a warning, and registration/reset still returns its
uniform success message. The per-email cap is 3 reset/verification sends per
address per **hour** (a 3600-second window, not the 15-minute code window), it is
deliberately not reset on success, and further sends within the hour are
suppressed while returning the same uniform 200 response (with a server-side
warning log) to avoid account enumeration; the per-IP rate limit still answers
429. Failed
credential attempts are tracked in `security_attempts`: login and
change-password lock an address/account for 15 minutes after five failures, and
reset/verify codes do the same per IP and per account.

**Cloud Run constraints worth repeating.** The container must listen on the injected `PORT`
(`--port 8080`); do not set `PORT` yourself in deploy config. The API runs with
`--max-instances=1`
by correctness, not cost. `--timeout 900` bounds an inline parse. `deploy/cloudrun/deploy.sh` deploys with
`--no-traffic` behind a canary tag, waits for the revision to become ready, checks `/health` and
`/health/deep` (both gate the shift), shifts 100%, then verifies `/health` through
the public URL and rolls back to the previous revision if that fails. A rollback therefore
shows as a failed deploy with traffic already returned to the old revision.

## Related

- [configuration.md](configuration.md) — every setting, its default, and what breaks without it.
- [../README.md](../README.md) — documentation index.
