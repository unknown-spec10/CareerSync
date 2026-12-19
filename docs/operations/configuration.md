# Configuration

Every setting this build reads, its default, and what changes when you set it. The list is
complete for `backend/app/config.py` (75 pydantic fields) plus the handful of variables that
are read straight from the environment by other modules.

This checkout is the **demo profile**: one Cloud Run instance, a SQLite file copied to `/tmp`,
no Postgres runtime, no Cloud Tasks queue. Where a setting only exists for a profile this
checkout does not run, the row says so instead of pretending it is wired.

> Eleven settings that used to be listed here were **deleted** because nothing read them: `API_HOST`, `API_PORT`, `MAX_PARSE_TOKENS`, `LLM_CONFIDENCE_THRESHOLD`, `CGPA_MISMATCH_THRESHOLD`, `MAX_SUMMARY_SENTENCES`, `MAX_UNKNOWN_SKILLS`, `LONG_DOC_WORD_THRESHOLD`, `SEMANTIC_MATCHING_ENABLED`, `SKILL_SEMANTIC_THRESHOLD` and `SEMANTIC_SIMILARITY_THRESHOLD`. They were advertised as tuning knobs (one was even pushed into the deployed environment) but changing them did nothing. The live values are module constants: `CONFIDENCE_WEIGHTS` and `RULE_*_THRESHOLD` in `backend/app/config.py` / `backend/app/resume/rule_parser.py`.

---

## How settings load

1. **`.env` is loaded by the config module, not by pydantic.** `backend/app/config.py` resolves
   the repo-root `.env` (`Path(__file__).resolve().parents[2] / ".env")` and, unless `RENDER`
   or `K_SERVICE` is set, calls `load_dotenv(..., override=False)`. A variable already exported
   in your shell **wins over `.env`**; the file only fills unset keys. Cloud Run/Render never
   read a file.
2. **`Settings` reads only the process environment.** The model is configured with
   `env_file=None, extra="ignore"`: pydantic never parses a file itself, and an unknown or
   misspelled variable is ignored without an error. Setting `DB_BACKND=sqlite` does nothing
   and reports nothing.
3. **One instance, built at import.** `settings = Settings()` runs when the package is
   imported, so every consumer sees the same object. Changing a value requires a restart;
   nothing re-reads the environment at runtime.
4. **One validator runs at import.** `_strip_credential_whitespace` (`mode="before"`,
   `check_fields=False`) trims a trailing CR/LF or spaces from `GOOGLE_CLIENT_ID`,
   `GOOGLE_CLIENT_SECRET`, `OPENCODE_API_KEY`, `GROQ_API_KEY`, `GOOGLE_API_KEY`,
   `GOOGLE_SEARCH_API_KEY`, `SECRET_KEY`, `ADMIN_PASSWORD`, `GMAIL_APP_PASSWORD`,
   `YOUTUBE_DATA_API_KEY`, `PG_PASSWORD`. One of those names
   (`GOOGLE_SEARCH_API_KEY`) is not a `Settings` field; `check_fields=False` makes the
   validator skip it. It exists because a secret pasted from Windows carries a newline that
   Google reports as `invalid_client`.
5. **Import-time rewriting, in this order:**
   `FILE_STORAGE_PATH` is resolved to an absolute path; `GOOGLE_SEARCH_API_KEY` fills
   `GOOGLE_API_KEY` and `GOOGLE_CSE_ID` fills `GOOGLE_SEARCH_ENGINE_ID` when those are empty;
   `DATABASE_URL` is copied onto `PG_DSN`; a `postgres://` or `postgresql://` DSN is rewritten
   to `postgresql+psycopg2://`; `IS_SUPABASE` is detected from the host or DSN (it selects the
   Supabase DSN options and the environment label, not database creation — startup never
   provisions a database);
   then either the SQLite DSN is built or the Postgres fields are validated (raising
   `RuntimeError` at import).
6. **Startup checks.** `validate_env()` (in `backend/app/routers/deps.py`) raises on a missing
   database configuration — the discrete `PG_*` fields are only required when `DB_BACKEND` is
   not `sqlite` — and, in production (`APP_ENV=production`, `RENDER`, or `K_SERVICE`), on a
   short `SECRET_KEY`, a wildcard `CORS_ORIGINS`, `STORAGE_BACKEND=local` on Cloud Run, or
   `ASYNC_PARSE_ENABLED=true` on Cloud Run. `auth._active_secret_key()` refuses to sign with a
   weak key in production and uses an ephemeral per-boot key anywhere else.

### Which source wins

| Where the process runs | Effective values |
|---|---|
| Host venv, `RENDER`/`K_SERVICE` unset | exported process environment first (`override=False`); `.env` fills the unset keys |
| Host venv, `RENDER` or `K_SERVICE` set | process environment only |
| Container (`docker-compose.local.yml`) | compose `environment:` block, then `env_file: .env`. No `.env` exists inside the image (`backend/.dockerignore` excludes it), so the dotenv step is a no-op |
| Cloud Run | `--env-vars-file` plus `--set-secrets`; the entrypoint can pre-fill values from Secret Manager when `GCP_PROJECT` is set **and** `google-cloud-secret-manager` is installed in the image |

### Markers used below

`[required]` the stack does not come up (or cannot stay usable) without it ·
`[degrades]` the app boots, one feature silently degrades · `[prod]` only meaningful in the
demo's Cloud Run profile · `[inert]` defined in `Settings` but read by no code in this
checkout — changing it has no effect.

---

## Database

Three layers decide the connection: `DB_BACKEND`, then a full DSN (`DATABASE_URL` or
`PG_DSN`), then the discrete fields.

| Variable | Default | Effect / why you'd change it |
|---|---|---|
| `DB_BACKEND` | `postgres` | `[required]` Set `sqlite` for this profile. Comparison is `.lower() == "sqlite"`; any other value takes the Postgres path. In SQLite mode `backend/app/config.py` **overwrites** `PG_DSN` with `sqlite:///$SQLITE_PATH` and forces `IS_SUPABASE = False`, so a DSN you set is discarded. |
| `SQLITE_PATH` | `/app/data/careersync.db` | `[required]` when `DB_BACKEND=sqlite`: the file the engine opens. The image default is `/tmp/careersync.db`. The parent directory must already exist (SQLite creates the file, never the directory). |
| `PG_HOST` | unset | Postgres host. Also drives `IS_SUPABASE` when it contains `supabase.co` or `supabase.com`; that flag now only selects the Supabase DSN options, the engine path and the environment label, because startup never creates a database. Ignored in SQLite mode. |
| `PG_PORT` | unset → `5432` | Postgres port, only used while building a DSN from parts. |
| `PG_USER` | unset | Postgres user. Missing `PG_HOST`, `PG_USER` or `PG_DB` on the Postgres path raises `RuntimeError: Missing PostgreSQL configuration: …` at import. |
| `PG_PASSWORD` | unset | Escaped with `quote_plus` while building the DSN, so `@ : / #` in a password are safe on that path. Whitespace is trimmed at import. |
| `PG_DB` | unset | Postgres database name. |
| `PG_DSN` | unset | Full DSN. If it starts with `sqlite` while `DB_BACKEND` is not `sqlite`, import raises `SQLite DSN set without DB_BACKEND=sqlite`. |
| `DATABASE_URL` | unset | Render/Supabase-style DSN. When set it is copied onto `PG_DSN` before any normalisation, so it wins over a `PG_DSN` you also supplied. |
| `PG_POOL_SIZE` | `3` | `[prod]` Pool size for the Postgres engine. Not read on the SQLite path. |
| `PG_MAX_OVERFLOW` | `4` | `[prod]` Extra connections above the pool size. |
| `PG_POOL_TIMEOUT` | `10` | `[prod]` Seconds to wait for a free connection before raising. |
| `PG_POOL_RECYCLE` | `300` | `[prod]` Recycle a connection after this many seconds; keeps poolers from dropping idle sessions. |

**This image has no Postgres driver.** `backend/requirements.txt` does not include `psycopg2`
(it is in `backend/requirements-dev.txt` for the seed script only). With `DB_BACKEND=postgres`
and valid `PG_*` values, engine creation fails with `ModuleNotFoundError: psycopg2`; with the
fields missing, import fails earlier, in `backend/app/config.py`. `DB_BACKEND=sqlite` is not optional here.

`CI_SKIP_DB_VALIDATION` is not a `Settings` field but is read twice: by `backend/app/config.py` (skip the
Postgres/DSN checks) and by `backend/app/db/helpers.py` (swap the engine for a shared
in-memory SQLite stub). Test-only.

---

## Auth / JWT

| Variable | Default | Effect / why you'd change it |
|---|---|---|
| `SECRET_KEY` | `(empty)` | `[required]` HMAC key for JWTs. Shorter than 32 characters: in production (`APP_ENV=production` or `RENDER` set) startup fails and token signing raises; anywhere else the process generates one ephemeral key per boot — every restart logs everyone out, with a warning in the log. |
| `JWT_ALGORITHM` | `HS256` | Algorithm read into `auth.ALGORITHM` at import and used for both signing and decoding. Changing it invalidates every token already issued. |
| `ACCESS_TOKEN_EXPIRE_MINUTES` | `1440` | Access-token lifetime (24 h). Raise for longer sessions, lower to shrink the stolen-token window; revocation also applies (see [troubleshooting.md](troubleshooting.md)). |
| `APP_ENV` | `development` | Gates the `SECRET_KEY` hard-fail (both `validate_env()` and `auth._is_production()`). Compose sets `local`, which is treated as non-production. |
| `ALLOW_DEMO_PLAN_SWITCHING` | `False` | Opt-in flag for self-service demo plan switching (`POST /api/credits/upgrade` and `POST /api/credits/downgrade`). Disabled by default; the committed Cloud Run demo config sets it to `true`, while production deployments must opt in deliberately. Upgrade top-ups are still capped to one per weekly refill window. |
| `ADMIN_EMAIL` | `(empty)` | With `ADMIN_PASSWORD`, seeds one verified, active `admin` user at startup (`backend/app/admin_seed.py`). Both empty → no seeding. An existing user with that email is left untouched, so changing the password here does not rotate it. |
| `ADMIN_PASSWORD` | `(empty)` | Plaintext in the environment, hashed with bcrypt at seeding, never logged. Seeding failures are logged as a warning and do not block startup. |

---

## Billing (Stripe)

| Variable | Default | Effect / why you'd change it |
|---|---|---|
| `STRIPE_SECRET_KEY` | `(empty)` | `[degrades]` Stripe API secret key used by `POST /api/billing/checkout-session` and `POST /api/billing/portal-session`. When unset, `checkout_enabled` and `portal_enabled` are `False`. Whitespace is trimmed at import. |
| `STRIPE_WEBHOOK_SECRET` | `(empty)` | `[degrades]` Signing secret (`whsec_...`) used by `POST /api/billing/webhook` to verify `Stripe-Signature` headers with HMAC-SHA256. Whitespace is trimmed at import. |
| `STRIPE_PRO_PRICE_ID` | `(empty)` | Stripe recurring Price ID (`price_...`) for the Practice Pro subscription checkout flow. Whitespace is trimmed at import. |
| `STRIPE_CREDIT_PACKS` | `(empty)` | Optional JSON mapping or array defining one-time credit packs (`price_id`, `credits`, `label`, `price_display`) offered on `/dashboard/upgrade`. |

---

## Email / SMTP and verification codes

| Variable | Default | Effect / why you'd change it |
|---|---|---|
| `GMAIL_USER` | unset | `[degrades]` Gmail address used as both SMTP login and `From`. Missing this or the password makes every send log `Gmail credentials not configured in environment` and return `False`; registration still succeeds and the code is still stored, so users land on "verify your email" with nothing in their inbox. |
| `GMAIL_APP_PASSWORD` | unset | `[degrades]` Gmail **App Password**, not the account password. Delivery is hard-coded to `smtp.gmail.com:587` with STARTTLS and a 20 s timeout (`backend/app/email_verification.py`); there is no port knob. |
| `VERIFICATION_CODE_LENGTH` | `6` | Digits per verification code. Read as `settings.VERIFICATION_CODE_LENGTH or 6`, so `0` means 6. |
| `VERIFICATION_CODE_TTL_MINUTES` | `30` | Validity of a verification code (`or 30`). Used by both the resend and verify paths. |
| `EMAIL_CHANGE_CODE_TTL_MINUTES` | `15` | Validity of a 6-digit primary email-change verification code (`or 15`). Used by `POST /api/auth/email-change/request`, `/resend`, and `/confirm`. |
| `PASSWORD_RESET_CODE_TTL_MINUTES` | `10` | Validity of a reset code (`or 10`). Deliberately shorter than the verification TTL. |
| `ACCOUNT_DELETION_GRACE_DAYS` | `7` | Days between self-service deletion scheduling (the account is deactivated immediately and a cancellation link is emailed) and permanent purge. Sweeps run inside login requests, the admin purge endpoint and `backend/scripts/purge_deleted_accounts.py` — never a background task. |

---

## OAuth, URLs and CORS

| Variable | Default | Effect / why you'd change it |
|---|---|---|
| `GOOGLE_CLIENT_ID` | `(empty)` | `[degrades]` Google OAuth client id. If it or the secret is empty, both `/api/auth/google/login` and the callback redirect to `$FRONTEND_URL/login?error=Google OAuth is not configured on this server.` |
| `GOOGLE_CLIENT_SECRET` | `(empty)` | `[degrades]` Google OAuth client secret. Trimmed at import. |
| `BACKEND_URL` | `http://localhost:8000` | Base for the OAuth `redirect_uri` (`{BACKEND_URL}/api/auth/google/callback`, built verbatim with no trailing-slash strip) and for avatar URLs in `backend/app/routers/media.py`. Must match the authorised redirect URI exactly, scheme and host included. |
| `FRONTEND_URL` | `http://localhost:5173` | Where OAuth success/failure redirects land (`/login?exchange=.`, `/login?error=.`) and the base of the emailed account-deletion cancellation link (`/cancel-account-deletion?token=.`). Verification is code-based (`/verify-code`). Worthless if it is not the URL users actually browse. |
| `CORS_ORIGINS` | `http://localhost:3000,http://localhost:5173` | Comma-separated browser origins, split and stripped in `backend/app/main.py`; credentials are allowed, so wildcards are not an option. An origin must match exactly (scheme + host + port, no trailing slash). Missing web origin → browser blocks the API while `curl` keeps working. Compose sets `:8090`; `deploy/cloudrun/deploy.sh` sets the web service URL. |

---

## AI providers and model slots

Chat and explanation resolve to **one** provider each; there is no fallback chain inside the
router. Callers own recovery (question bank, learning-path template, offline explanation).

| Variable | Default | Effect / why you'd change it |
|---|---|---|
| `OPENCODE_API_KEY` | `(empty)` | `[degrades]` Credential for every chat/explanation call. Empty → startup logs a warning, and each call raises `ValueError: OpenCode API key is not configured.` Those features degrade or fail (see below). |
| `OPENCODE_API_BASE_URL` | `https://opencode.ai/zen/v1` | Base URL; the chat endpoint is `{base without trailing slash}/chat/completions`. Point it at a gateway or a mock server. |
| `OPENCODE_CHAT_MODEL` | `deepseek-v4.1-flash` | Used only when `MODEL_CHAT_*_NAME`/`MODEL_EXPLAIN_*_NAME` is empty while the provider is `opencode`; with the shipped defaults the slot name wins. |
| `OPENCODE_DISABLE_REASONING` | `True` | Adds `"reasoning_effort": "none"` to the request body. Default is `True` so local dev, tests and the Cloud Run deploy agree; setting it to `false` is the explicit opt-in that re-enables reasoning. Reasoning models on the gateway can spend the whole `max_tokens` budget on `reasoning_content` and return empty content; the router now logs the reasoning-token count and raises an explicit error when that happens. |
| `MODEL_CHAT_PRIMARY_PROVIDER` | `opencode` | Adapter for `capability="chat"`. Must be a registered adapter (`groq` or `opencode`), otherwise the router raises `Unknown provider`. |
| `MODEL_CHAT_PRIMARY_NAME` | `deepseek-v4.1-flash` | Model string sent with chat requests. |
| `MODEL_EXPLAIN_PRIMARY_PROVIDER` | `opencode` | Adapter for `capability="explanation"` (recommendation explanations). |
| `MODEL_EXPLAIN_PRIMARY_NAME` | `deepseek-v4.1-flash` | Model string for explanation calls. |
| `MODEL_STT_PROVIDER` | `groq` | Adapter for speech-to-text. Must expose `transcribe()`; anything else raises `Unknown STT provider`. |
| `MODEL_STT_NAME` | `(empty)` | Empty → `GROQ_STT_MODEL` is used. |
| `GROQ_API_KEY` | unset | `[degrades]` Speech-to-text only (there are no Groq chat keys in this build). Missing → transcription raises `Groq API key is not configured.` |
| `GROQ_STT_MODEL` | `whisper-large-v3` | Default Whisper model when `MODEL_STT_NAME` is empty. |
| `LLM_MAX_CALLS_PER_DAY` | `0` | Durable ceiling on outbound LLM calls per UTC day; `0` = unlimited. The counter lives in the `llm_call_budget` table and is consumed with a conditional UPDATE, so it survives cold starts and is shared by every instance. Exceeding it (or losing the database) raises `LLMCallBudgetExceeded` instead of spending. The Cloud Run deploy sets `800` (one live interview session uses ~30–35 calls); rows older than 7 days are pruned at startup. |
| `RUNNER_URL` | `(empty)` | `[degrades]` Base URL of the cadence-runner code-execution service. Empty (the Phase 1 default) disables execution: `POST /api/live-interview/{id}/execute` answers 503, the UI hides Run, and debrief grading skips execution grounding. Set only when a runner service is deployed. |
| `RUNNER_TOKEN` | `(empty)` | Shared secret sent as `X-Runner-Token` to the runner when set. The Cloud Run phase replaces this with an OIDC ID token. |
| `RUNNER_TIMEOUT_SECONDS` | `30.0` | Wall-clock ceiling for one runner call (connect timeout is 5s). |

---

## LLM input truncation

`AI_INPUT_CONFIG` in `backend/app/config.py` is a code block, not an environment setting.
`truncate_for_llm()` in `backend/app/utils.py` applies it before chat calls.

| Key | Default | Effect |
|---|---|---|
| `interview_answer_max_chars` | `1000` | Legacy written-flow prompt truncation (retired with that flow at the Phase 5 cutover; the live engine caps injected code at 2000 chars in `backend/app/live_interview/prompts.py` instead). Kept in `AI_INPUT_CONFIG` for any remaining `truncate_for_llm` callers. |

---

## Embedding and semantic skill matching

| Variable | Default | Effect / why you'd change it |
|---|---|---|
| `EMBEDDING_MODEL` | `all-MiniLM-L6-v2` | Labels `job_embeddings` rows as `embedding_model` in `backend/app/embedding_tasks.py` (`generate_job_embedding_task`). It is **not** written to `applicant_embeddings`: that column is the cache variant (`document` / `_skills`), never a model name. It does **not** select the graph either — the ONNX model is pinned by `MODEL_NAME` in `backend/app/core/minilm_onnx.py` and baked into the image — nor the recommendation cache key, which hashes `MODEL_NAME` + dimension. Changing this value relabels job rows without changing vectors or invalidating caches. |
| `EMBEDDING_CACHE_MAX_ITEMS` | `2000` | In-memory embedding cache cap, applied as `max(100, value)`. |
| `SKILL_FUZZY_THRESHOLD` | `82.0` | Pass-1 rapidfuzz `WRatio` cutoff (0-100) in `backend/app/resume/extractors.py`, read with a `getattr` fallback of `82.0`. Lower it to accept looser spellings. |
| `SKILL_TAXONOMY_PATH` | `app/resume/skill_taxonomy.json` (absolute at runtime) | Read by the fuzzy extractor and the taxonomy curator (`backend/app/tasks/skill_taxonomy.py` / `backend/scripts/build_skill_taxonomy.py`). Point it at a rebuilt taxonomy to change the canonical skill list. |
| `SKILL_TAXONOMY_METADATA_PATH` | `app/resume/skill_taxonomy_metadata.json` | Companion metadata file read by the taxonomy curator. |

---

## Storage

| Variable | Default | Effect / why you'd change it |
|---|---|---|
| `STORAGE_BACKEND` | `local` | `gcs` selects `GCSFileStorage`; every other value (including a typo) silently uses local disk. Local: files under `FILE_STORAGE_PATH`. GCS: objects in `GCS_BUCKET_NAME`, which is what the demo deploy uses so uploads survive an instance recycle. |
| `FILE_STORAGE_PATH` | `./data/raw_files` | Local backend root, resolved to an absolute path at import and rewritten on `settings`. Created on client init. Also the directory the entrypoint write-probes before exec. `GET /static/...` serves only `avatars/` from this root; resumes and their metadata JSON sit under the same root and are reachable only through the applicant-scoped resume route. |
| `GCS_BUCKET_NAME` | `careersync-demo-uploads` | Bucket for the GCS backend; also probed by `/health/deep`. |
| `GCS_PROJECT_ID` | unset | Project passed to the storage client; unset means Application Default Credentials' project. |

---

## Async parse

| Variable | Default | Effect / why you'd change it |
|---|---|---|
| `ASYNC_PARSE_ENABLED` | `True` | `True` hands the parse to the request's `BackgroundTasks` and returns immediately; `False` parses inside the upload request. The demo deploy sets `False`: Cloud Run throttles CPU after the response, so a queued job stalls and the row stays `processing`. There is no queue: Cloud Tasks was removed, `backend/app/tasks/dispatch.py` has no other branch, and there is no `/internal/parse` route. `POST /parse/{applicant_id}` with `?sync=true` forces the in-request path locally. |

---

## External job ingestion

External ATS boards (Greenhouse, Lever, Ashby) sync from the admin endpoint
(`POST /api/admin/jobs/sync`) or the CLI (`backend/scripts/external_jobs_cli.py`); there is no
background worker or Cloud Scheduler job in this profile.

| Variable | Default | Effect / why you'd change it |
|---|---|---|
| `STORE_NON_INDIA_JOBS` | `False` | When `False`, only postings classified as India-eligible are upserted into canonical `jobs` rows; fetched counts still include the whole board. Set `True` to store every posting (the public visibility predicate still hides non-India external rows unless flagged eligible). |

---

## Rate limiting

| Variable | Default | Effect / why you'd change it |
|---|---|---|
| `RATE_LIMIT_DB_BACKED` | `True` | Keeps AI pacing and the circuit breaker in the `rate_limit_state` table (one row per limiter name) so restarts and, in a multi-instance setup, other instances share them. `False` → per-process state. If the DB is unreachable the class logs once and degrades to in-process state instead of failing the AI call. |
| `TRUSTED_PROXY_CIDRS` | `""` | Comma-separated IP addresses or CIDRs of trusted reverse proxies whose `X-Forwarded-For` header may be read. Empty by default so direct clients cannot spoof `X-Forwarded-For`. Automatically enabled on Cloud Run when `K_SERVICE` is set. |
| `TRUSTED_PROXY_HOPS` | `0` | How many rightmost `X-Forwarded-For` entries our own proxies appended (to strip before reading the client) when the peer is trusted (`K_SERVICE` set or `request.client.host` matches `TRUSTED_PROXY_CIDRS`). Cloud Run's front end appends the client IP itself as the rightmost entry, so on this profile the count stays `0` and the rightmost entry wins — a client-supplied spoofed prefix is never selected. The HTTP throttle keys on that address rather than `request.client.host`; authenticated uploads are keyed by user id instead. Raise it only behind an additional append-proxy of your own (e.g. nginx adding an entry after the client entry), and confirm the chain against the deployed service before relying on it. |
| `RATE_LIMIT_MAX_KEYS` | `10000` | Maximum number of keys retained in the in-process HTTP throttle cache (`rate_limiting_storage`) before oldest entries are evicted. |

Not tunable from the environment: pacing is 20 calls/minute per limiter (`RateLimiter(...)`
singletons in `backend/app/core/rate_limiter.py`), the breaker stays open for 60 s before a
half-open trial, and a trial call with no verdict is abandoned after 15 s. The HTTP throttle in
`backend/app/routers/deps.py` is an in-process bounded `OrderedDict` soft guard with expired-key
eviction, per worker, reset on restart.

---

## Credits and quota

Credit costs and limits live in `CREDIT_CONFIG` in `backend/app/config.py`. They are module
constants, **not** `Settings` fields, so no environment variable changes them: a compose or
Cloud Run edit cannot alter pricing.

| Key | Value | Meaning |
|---|---|---|
| `FULL_MOCK_INTERVIEW_COST` | 10 | Eligibility-map cost for the `full_interview` activity when no custom cost is passed (`credit_service.check_eligibility`); the live engine charges `LIVE_INTERVIEW_COST` instead |
| `LIVE_INTERVIEW_COST` | 10 | Flat credits charged once at live-session create (`backend/app/live_interview/sessions.py`); CREATED/ACTIVE reuse never re-charges, and turns/copilot are unmetered |
| `LEARNING_PATH_GENERATION_COST` | 10 | Credits per learning path |
| `RECOMMENDATION_REFRESH_COST` | 5 | Credits to refresh inside the cooldown |
| `COVER_LETTER_GENERATION_COST` | 2 | Credits per AI cover letter draft |
| `RECOMMENDATION_REFRESH_COOLDOWN_HOURS` | 24 | Free-refresh window |
| `DEFAULT_WEEKLY_CREDITS` | 60 | Opening balance (also the literal `60` used when the account is created on first upload) |
| `MAX_DAILY_CREDITS_USAGE` | 20 | Daily spend cap for every account; `<= 0` disables it |
| `CREDITS_REFILL_DAYS` | 7 | Refill period from the last refill |
| `MAX_FULL_INTERVIEWS_PER_WEEK` | 4 | Session cap |
| `FULL_MOCK_TOKEN_BUDGET` | 5000 | Target tokens per full interview |

`INTERVIEW_LIMITS` (same module) is likewise a constant block; only its `SESSION_START_*`
keys are read today (3 starts/day over a 300 s window, in `live_interview/limiter.py`).
The remaining `ANSWER_SUBMIT_*` keys are retired written-flow leftovers with no readers.
`INTERVIEW_CONFIG_V2` keeps only its YouTube cache keys (`YOUTUBE_CACHE_TTL_DAYS`,
`YOUTUBE_NEGATIVE_CACHE_TTL_MINUTES`, read by `app/learning/discovery.py`) in active use;
its reserve-pool/adaptive/eval-backoff keys likewise have no readers.
`LIVE_INTERVIEW_CONFIG` carries the live engine's tuning: 2700 s default duration, 2 s
turn/copilot pacing, 200 turns per session, 50 copilot calls and 50 log entries per session,
500 events per session (20 batched requests/min), 60 code executes per session (2 s minimum
spacing, 15 requests/min), 3 debrief retries per session (5 requests/min), sanitized runner
errors, debrief 4000 tokens / 120 s, SSE 120 s with a 15 s heartbeat, and AI Guru refresh
limits (30 s / 6 per hour) and coach limits (2 s / 30 per hour) (see
[interview.md](../architecture/interview.md)). None of these blocks are environment-driven. The v1 `INTERVIEW_CONFIG` block (MCQ counts, passing score,
micro-session length) was deleted along with the other configuration for flows this build
does not have.

---

## Miscellaneous

| Variable | Default | Effect / why you'd change it |
|---|---|---|
| `MAX_RECOMMENDATIONS` | `10` | Top-slice size returned by the recommendation service (`settings.MAX_RECOMMENDATIONS or 10`). Scoring weights are code literals in `backend/app/recommendation/`, not settings. |
| `MAX_TEXT_RESUME_CHARS` | `30,000` | Module constant in `backend/app/config.py`, **not** a `Settings` field: maximum decoded characters in a `.txt` resume and the cumulative character cap for PDF extraction. The upload gate refuses longer text with **400** before any storage write or parse task; an explicit re-parse of an oversized file already on disk answers **413**; the offline engine (`read_text_resume_capped()` in `backend/app/resume/ingest.py`) refuses direct callers with `ResumeTextTooLarge` before extraction. PDF/fallback extraction stops at the cap and records the `pdf_text_truncated` flag instead of failing. Counts characters, not UTF-8 bytes; a file exactly at the cap is accepted. |
| `MAX_PDF_PAGES` | `20` | Module constant in `backend/app/config.py`, **not** a `Settings` field: PDF page ceiling enforced off the event loop at upload (resume and marksheets), LinkedIn import and explicit re-parse, and again during ingestion (engine raises `PdfTooLargeError`). A PDF over 20 pages answers **413** before storage or extraction. Exactly 20 pages is accepted. |
| `PDFTOTEXT_TIMEOUT_SECONDS` | `10` | Module constant in `backend/app/config.py`, **not** a `Settings` field: timeout passed to the external `pdftotext` fallback subprocess. A timeout is caught and treated as an empty fallback instead of hanging the worker. |
| `MAX_RESUMES_PER_APPLICANT` | `10` | Module constant in `backend/app/config.py`, **not** a `Settings` field: maximum active resumes in the multi-resume library; additional library-only uploads answer **400** until an older resume is deleted. |
| `MAX_MARKSHEETS_PER_UPLOAD` | `5` | Module constant in `backend/app/config.py`, **not** a `Settings` field: maximum number of marksheet files accepted in a single upload request. Requests exceeding the cap are rejected with **400** before any file is read or stored. |
| `MAX_EXPORT_FILE_BYTES` / `MAX_EXPORT_ARCHIVE_BYTES` | `15 MiB` / `50 MiB` | Module constants in `backend/app/config.py`, **not** `Settings` fields: per-file and total binary budgets for the on-demand account ZIP export. Oversized files are skipped with a manifest entry instead of exhausting the single instance. |
| `EXPORT_SPOOL_THRESHOLD_BYTES` / `EXPORT_STORAGE_READ_WORKERS` | `5 MiB` / `4` | Module constants in `backend/app/config.py`, **not** `Settings` fields: archives above 5 MiB spill the ZIP to a temporary spool file, and at most four stored objects are fetched concurrently to bound memory. Unexpected storage read failures surface as `read_error`, not `not_found`. |
| `YOUTUBE_DATA_API_KEY` | `(empty)` | `[degrades]` Video lookup for learning paths. Missing or quota-exhausted → discovery is skipped; the roadmap still generates from the chat provider but carries no video links. |
| `LEETCODE_GRAPHQL_URL` | `https://leetcode.com/graphql` | Public GraphQL endpoint used **only** by the offline `python -m scripts.refresh_leetcode_catalog` job. No key or sign-in; `searchKeyword` is deliberately not used because it requires a session. |
| `LEETCODE_REQUEST_TIMEOUT` | `30.0` seconds | Per-request timeout for the catalog refresh. Only affects the offline script, never a request path. |
| `LEETCODE_USER_AGENT` | `CareerSync-demo catalog refresh (offline script)` | User-Agent sent by the catalog refresh; override only if LeetCode rejects the default. |
| `LEETCODE_CATALOG_TTL_DAYS` | `7` | Advisory staleness warning in the refresh script; the app itself always reads the local catalog and never checks freshness. |
| `GOOGLE_API_KEY` | unset | `[degrades]` Custom Search key used by the skill-taxonomy builder. Populated from `GOOGLE_SEARCH_API_KEY` when empty. Without it, the background "unrecognised skill" expansion logs and skips enrichment. |
| `GOOGLE_SEARCH_ENGINE_ID` | unset | `[degrades]` Custom Search engine id. Populated from `GOOGLE_CSE_ID` when empty. |

Variables read outside `Settings` (no pydantic field, no default):

| Variable | Read by | Effect |
|---|---|---|
| `GCP_PROJECT` | `backend/docker-entrypoint.py` | Set → read the nine required secrets from Secret Manager before exec; unset → exec as-is. The required list is **exactly** the nine names `deploy/cloudrun/deploy.sh` mounts with `--set-secrets` (no `PG_PASSWORD`, no `ADMIN_EMAIL`). Cloud Run does **not** set it: `--set-secrets` already injects the values, so a VM-only boot path is the only user. On this image the SDK is absent, so setting it aborts boot with `google-cloud-secret-manager is not installed`. |
| `DEMO_DB_PATH` | `backend/docker-entrypoint.py` | Source file copied to `SQLITE_PATH` when the target does not exist. Image default `/app/demo.db`. |
| `LITESTREAM_REPLICA_URL` | `backend/docker-entrypoint.py` | Non-empty (with `DB_BACKEND=sqlite`) → restore the newest snapshot before boot and run the app under `litestream replicate` using `backend/litestream.yml`. Empty → no replication. |
| `SEED_ROWS` | `backend/scripts/seed_demo_db.py` | Row budget per copied table when rebuilding `backend/data/demo.db`, default `20`. Offline seeding only; the running app never reads it. |
| `RUN_LIVE_SEARCH` | `backend/tests/test_google_search.py` | `1` enables the opt-in live Google Custom Search integration probe. Without it (the default) that one test skips, so the normal suite makes no billed network call. Test-only, not a `Settings` field. |
| `PORT` | `backend/Dockerfile` `CMD`, `backend/app/main.py` `__main__`, healthcheck | Port uvicorn binds. Cloud Run supplies it (`--port 8080`); compose sets `8000`. |
| `RENDER` | `backend/app/config.py`, `backend/app/auth.py`, `backend/app/routers/deps.py` | Any value counts as production: no dotenv override, and `SECRET_KEY` must be strong. Not set on the demo. |
| `GOOGLE_SEARCH_API_KEY`, `GOOGLE_CSE_ID` | `backend/app/config.py` | Legacy aliases for `GOOGLE_API_KEY` / `GOOGLE_SEARCH_ENGINE_ID`. Not `Settings` fields; only used to fill them. |

---

## Frontend (build time)

The SPA takes its API origin at **build** time; nothing about it can change at container
start.

| Variable | Default | Effect / why you'd change it |
|---|---|---|
| `VITE_API_URL` | `http://localhost:8000` (via `frontend/vite.config.mjs`) | `[required]` API origin baked into the bundle. `frontend/vite.config.mjs` turns it into the API origin, with `VITE_API_BASE_URL` taking precedence when present and the localhost default otherwise, and defines both names; `frontend/src/shared/api/api.js` reads them in the same order (`''` = same origin). `frontend/Dockerfile` accepts it as a build arg, `docker-compose.local.yml` and `deploy/cloudrun/deploy.sh` pass it. |
| `VITE_API_BASE_URL` | unset | Same value, higher precedence. Not passed as a Docker build arg in this repo, so it only matters for local `npm run build`/`npm run dev`. |
| `__API_ORIGIN__` (nginx placeholder) | none | Not an env var: `frontend/nginx.conf` puts the literal `__API_ORIGIN__` in the CSP `connect-src`, and `frontend/Dockerfile` substitutes the `VITE_API_URL` build arg into it. Left unsubstituted, browsers ignore the invalid source and CSP falls back to `'self' https:` — which blocks a plain-HTTP API origin. |

`frontend/vite.config.mjs` also derives the dev proxy from the same value: `/api`, `/upload`
and `/parse` are proxied to it on port 3000.

---

## Minimal local `.env`

Enough to boot the backend from a venv with seeded data and working logins. The file belongs
at the repository root; `backend/app/config.py` finds it there (the container has none).
`.env.example` ships this profile: `cp .env.example .env` already selects
`DB_BACKEND=sqlite` with `SQLITE_PATH=./data/local.db`, so only the secrets need filling in.

```dotenv
# backend/, venv: uvicorn app.main:app --reload --port 8000
DB_BACKEND=sqlite
# Relative to the working directory (backend/ when uvicorn runs there).
# Copy backend/data/demo.db to ./data/local.db for seeded rows
# (17 users / 20 jobs / 5 applicants); a fresh path starts empty.
SQLITE_PATH=./data/local.db
APP_ENV=development
# 32+ chars. Without it, a new signing key every boot logs everyone out.
SECRET_KEY=replace-with-32-plus-random-characters

# Optional: chat/explanation features
OPENCODE_API_KEY=
# Optional: verification and password-reset email
GMAIL_USER=
GMAIL_APP_PASSWORD=
```

Notes:

- A key left out of `.env` — or commented out — takes the `config.py` default. Writing
  `KEY=` is not the same thing: pydantic reads `""` as the value, rejects it for a numeric
  field, and for a string field *replaces* the default with nothing (an empty `CORS_ORIGINS`
  allows no browser origin; an empty `EMBEDDING_MODEL` writes blank `job_embeddings` labels
  — applicant rows keep the `document` / `_skills` variant key). `.env.example`
  therefore comments out every key whose default is non-empty, with the default beside it,
  instead of shipping a blank line.
- `STORAGE_BACKEND` and `FILE_STORAGE_PATH` can stay empty: `local` plus
  `<repo>/data/raw_files` is the default, and that directory exists.
- On Linux/macOS `SQLITE_PATH=/tmp/careersync.db` matches the container. On Windows an
  absolute `/tmp/...` resolves against the current drive, so prefer a repo-relative path.
- `docker-compose.local.yml` needs the same file to exist because of its `env_file: .env`
  entry; it supplies `DB_BACKEND`, `SQLITE_PATH`, `STORAGE_BACKEND`, `FILE_STORAGE_PATH`,
  `RATE_LIMIT_DB_BACKED`, `CORS_ORIGINS`, `FRONTEND_URL` and
  `BACKEND_URL` itself, so only secrets have to be filled in.

---

## What breaks without X

| Omitted / wrong | What you see | Where |
|---|---|---|
| `DB_BACKEND=sqlite` | Import fails: `Missing PostgreSQL configuration: PG_HOST, PG_USER, PG_DB` (no fields) or `ModuleNotFoundError: psycopg2` (fields set) | `backend/app/config.py`, `backend/app/db/helpers.py` |
| `SECRET_KEY` under 32 chars, production | Startup aborts with `Critical environment variables missing or invalid`; revision never becomes ready | `backend/app/routers/deps.py`, `backend/app/auth.py` |
| `SECRET_KEY` under 32 chars, development | Boots with a per-boot key; every restart invalidates all sessions; one warning line | `backend/app/auth.py` |
| `OPENCODE_API_KEY` | Chat/explanation raise; live interviewer/copilot/debrief calls fail cleanly (SSE error frame / retryable debrief); explanations become `offline_fallback`; endpoints without a fallback return 5xx | `backend/app/core/llm_router.py`, `backend/app/live_interview/turns.py`, `backend/app/live_interview/debrief.py`, `backend/app/recommendation/explainer.py` |
| `GMAIL_USER` / `GMAIL_APP_PASSWORD` | No verification, reset or account-deletion cancellation mail; codes/tokens are generated and stored but never delivered; API still answers success | `backend/app/email_verification.py` |
| Web origin missing from `CORS_ORIGINS` | Browser blocks every `/api` call (preflight rejected); `curl` and server-side calls still work | `backend/app/main.py` |
| `BACKEND_URL` wrong or with a trailing slash | Google returns `redirect_uri_mismatch` (`//api/auth/google/callback`) | `backend/app/routers/auth/oauth.py` |
| `FRONTEND_URL` wrong | OAuth redirects and emailed account-deletion cancellation links land on the wrong host | `backend/app/email_verification.py`, `backend/app/routers/auth/oauth.py` |
| `STORAGE_BACKEND=gcs` with a bad bucket or missing IAM | `/health/deep` → 503 `storage`; uploads 5xx | `backend/app/core/storage.py`, `backend/app/main.py` |
| `SQLITE_PATH` in a directory that does not exist | Boot crash from SQLAlchemy: `unable to open database file` | `backend/app/db/helpers.py` |
| `ASYNC_PARSE_ENABLED=true` on Cloud Run | Parse row stays `processing`; no recommendations appear | `backend/app/tasks/dispatch.py`, `backend/app/embedding_tasks.py` |
| A `.txt` resume over `MAX_TEXT_RESUME_CHARS` (30,000) | `POST /api/upload/resume` answers **400** and stores nothing; `POST /parse/{applicant_id}` answers **413** for an oversized file already on disk; no parse task is queued | `backend/app/routers/resume.py`, `backend/app/tasks/dispatch.py` |
| A PDF resume or marksheet over `MAX_PDF_PAGES` (20) | Upload, LinkedIn import and re-parse answer **413** before storage or extraction; the fallback `pdftotext` leg is bounded by `PDFTOTEXT_TIMEOUT_SECONDS` (10 s) | `backend/app/routers/resume.py`, `backend/app/resume/ingest.py` |
| `GCP_PROJECT` set on this image | Container exits with `GCP_PROJECT is set but google-cloud-secret-manager is not installed` | `backend/docker-entrypoint.py` |
| Even with everything else correct | Writes still vanish when the instance recycles: the SQLite file is per-instance under `/tmp` | `backend/docker-entrypoint.py`, `deploy/cloudrun/deploy.sh` |

---

## Removed settings

Eleven settings that used to be documented here were **deleted** because nothing read them:
`API_HOST`, `API_PORT`, `MAX_PARSE_TOKENS`, `LLM_CONFIDENCE_THRESHOLD`,
`CGPA_MISMATCH_THRESHOLD`, `MAX_SUMMARY_SENTENCES`, `MAX_UNKNOWN_SKILLS`,
`LONG_DOC_WORD_THRESHOLD`, `SEMANTIC_MATCHING_ENABLED`, `SKILL_SEMANTIC_THRESHOLD` and
`SEMANTIC_SIMILARITY_THRESHOLD`.

They were advertised as tuning knobs — one of them (`SEMANTIC_MATCHING_ENABLED`) was even
pushed into the deployed Cloud Run environment on every release — but changing any of them
changed nothing. `SEMANTIC_MATCHING_ENABLED=False` in particular did not disable semantic
scoring: embeddings enable themselves from ONNX runtime availability.
`SEMANTIC_SIMILARITY_THRESHOLD` was read only by a retired manual CLI probe that has since
been deleted, so the value never travels through the environment either.

The live values now live where they are actually read: `CONFIDENCE_WEIGHTS` in
`backend/app/config.py`, and `RULE_AUTO_ACCEPT_THRESHOLD` / `RULE_REVIEW_THRESHOLD` in
`backend/app/resume/rule_parser.py`. Tunables belong in `config.py` as module constants, not in
`.env`, unless something reads them.

Related: [troubleshooting.md](troubleshooting.md) for the symptom-first version, and
[../README.md](../README.md) for the documentation index.
