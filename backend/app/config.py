import os
from pathlib import Path
from urllib.parse import quote_plus

from dotenv import load_dotenv
from pydantic import field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

# OS environment variables always win over the local .env file. On Cloud Run
# (K_SERVICE) and Render the image never ships a .env, so this block is local-dev
# only; there it fills in keys the shell has not already set. `override=False`
# prevents a stale .env from shadowing an explicitly exported variable — the
# reason a migration or test could otherwise write to the wrong SQLite file.
_env_file = Path(__file__).resolve().parents[2] / ".env"
if not (os.environ.get("RENDER") or os.environ.get("K_SERVICE")):
    load_dotenv(dotenv_path=_env_file, override=False)


def get_repo_root() -> Path:
    """Get the repository root directory (project root)."""
    return Path(__file__).resolve().parents[2]


def resolve_storage_path(path: str | Path) -> Path:
    """Resolve storage path relative to repo root if relative; absolute paths resolve cleanly."""
    p = Path(path)
    if p.is_absolute():
        return p.resolve()
    return (get_repo_root() / p).resolve()


class Settings(BaseSettings):
    # Pydantic-settings: only read from OS environment, never from .env files.
    # This ensures Render's injected env vars always win over any baked-in .env.
    model_config = SettingsConfigDict(env_file=None, extra="ignore")

    @field_validator(
        "GOOGLE_CLIENT_ID",
        "GOOGLE_CLIENT_SECRET",
        "OPENCODE_API_KEY",
        "GROQ_API_KEY",
        "GOOGLE_API_KEY",
        "GOOGLE_SEARCH_API_KEY",
        "SECRET_KEY",
        "ADMIN_PASSWORD",
        "GMAIL_APP_PASSWORD",
        "YOUTUBE_DATA_API_KEY",
        "PG_PASSWORD",
        "STRIPE_SECRET_KEY",
        "STRIPE_WEBHOOK_SECRET",
        "STRIPE_PRO_PRICE_ID",
        mode="before",
        check_fields=False,  # the demo fork does not define every credential
    )
    @classmethod
    def _strip_credential_whitespace(cls, value):
        """Trim paste artefacts from credentials.

        Secrets created from a Windows clipboard routinely carry a trailing
        CR/LF, and Google then rejects the OAuth token exchange with
        "invalid_client: The provided client secret is invalid." — a message
        that points at the key rather than at the stray character.
        """
        return value.strip() if isinstance(value, str) else value

    # Prefer separate fields; fallback to PG_DSN if fully provided
    PG_HOST: str | None = None
    PG_PORT: int | None = None
    PG_USER: str | None = None
    PG_PASSWORD: str | None = None
    PG_DB: str | None = None
    # PostgreSQL DSN (optional if PG_* fields are provided)
    PG_DSN: str | None = None
    # Support for standard DATABASE_URL (Render/Supabase style)
    DATABASE_URL: str | None = None
    FILE_STORAGE_PATH: str = "./data/raw_files"

    # Storage Integration (local, gcs)
    STORAGE_BACKEND: str = "local"  # "local" or "gcs"

    # GCP Storage Integration
    GCS_BUCKET_NAME: str = "careersync-demo-uploads"
    GCS_PROJECT_ID: str | None = None

    # Capability-based model selection (model-agnostic)
    # Callers ask for a capability ("chat", "explanation", "stt"); the provider
    # adapter registry in core/llm_router.py resolves these slots to concrete
    # providers/models. Swapping models requires only env changes, no code edits.
    # An empty *_NAME means "use the provider default" (GROQ_STT_MODEL,
    # OPENCODE_CHAT_MODEL below), so
    # existing deployments behave exactly as before until the slots are set.
    # Cutover defaults (Oct 2026): ALL chat/explanation workloads route to
    # opencode (DeepSeek). There is NO fallback: each capability resolves to a
    # single provider and a failure raises (callers own their recovery:
    # interview question bank, evaluator error path, learning-path template,
    # RAG error return, offline explanation).
    # STT stays on Groq Whisper (MODEL_STT_* untouched).
    # ============================================================================
    MODEL_CHAT_PRIMARY_PROVIDER: str = "opencode"
    MODEL_CHAT_PRIMARY_NAME: str = "deepseek-v4.1-flash"
    # Explanation order defaults to opencode too (was gemini -> groq).
    MODEL_EXPLAIN_PRIMARY_PROVIDER: str = "opencode"
    MODEL_EXPLAIN_PRIMARY_NAME: str = "deepseek-v4.1-flash"
    MODEL_STT_PROVIDER: str = "groq"
    MODEL_STT_NAME: str = ""

    # Hard ceiling on outbound LLM calls per process per day (0 = unlimited).
    # Exceeding it raises LLMCallBudgetExceeded instead of silently spending:
    # a runaway loop or a long dev session can no longer drain the account.
    LLM_MAX_CALLS_PER_DAY: int = 0

    # Live-interview code runner (Phase 2 seam; empty = execution disabled,
    # POST /execute answers 503 and the UI hides Run). Read by
    # app/live_interview/runner_client.py and the execute route's
    # execution_enabled flag. The token is the local/docker shared secret;
    # the Cloud Run phase replaces it with an OIDC ID token.
    RUNNER_URL: str = ""
    RUNNER_TOKEN: str = ""
    RUNNER_TIMEOUT_SECONDS: float = 30.0

    # ============================================================================
    # OPENCODE PROVIDER (OpenAI-compatible, e.g. OpenCode Zen)
    # Registered in core/llm_router.py as the `opencode` adapter. Selectable via
    # the MODEL_* slots above with zero code changes, e.g.
    # MODEL_CHAT_PRIMARY_PROVIDER=opencode.
    # ============================================================================
    OPENCODE_API_BASE_URL: str = "https://opencode.ai/zen/v1"
    OPENCODE_API_KEY: str = ""
    OPENCODE_CHAT_MODEL: str = "deepseek-v4.1-flash"
    # The OpenCode Go gateway models are reasoning models: with long prompts
    # they can spend the whole max_tokens budget on reasoning_content and
    # return empty content (the adapter now rejects that explicitly). The
    # adapter sends "reasoning_effort": "none" whenever this is true. It
    # defaults to True so local dev, tests and the Cloud Run deploy behave
    # identically; setting it to false is the explicit opt-in that re-enables
    # reasoning on the gateway.
    OPENCODE_DISABLE_REASONING: bool = True

    # Removed (Oct 2026 cutover): GEMINI_* keys, legacy Groq chat-model keys,
    # GROQ_TTS_*, NVIDIA_NIM_*, OPENROUTER_*, GOOGLE_EMBEDDING_ENABLED,
    # EMBEDDING_TIMEOUT_SECONDS (dead Google embedding path + unused providers).
    GROQ_STT_MODEL: str = "whisper-large-v3"
    EMBEDDING_MODEL: str = "all-MiniLM-L6-v2"

    # Deleted in P1-17 (no reader anywhere, verified with grep + getattr/os.environ):
    # API_HOST / API_PORT (uvicorn is configured by the container command),
    # MAX_PARSE_TOKENS (parsing is offline and rule-based), and the parsing
    # thresholds LLM_CONFIDENCE_THRESHOLD, CGPA_MISMATCH_THRESHOLD,
    # MAX_SUMMARY_SENTENCES, MAX_UNKNOWN_SKILLS, LONG_DOC_WORD_THRESHOLD.
    # Parse confidence actually comes from CONFIDENCE_WEIGHTS below plus the live
    # bars RULE_AUTO_ACCEPT_THRESHOLD / RULE_REVIEW_THRESHOLD in resume/rule_parser.py.

    # JWT Authentication (must come from environment in production)
    SECRET_KEY: str = ""
    JWT_ALGORITHM: str = "HS256"
    ACCESS_TOKEN_EXPIRE_MINUTES: int = 1440  # 24 hours

    # Admin seeding from environment (plaintext in env, hashed at seeding, never logged)
    ADMIN_EMAIL: str = ""
    ADMIN_PASSWORD: str = ""

    # Runtime environment: "development" | "production".
    # In production a strong SECRET_KEY (>= 32 chars) is REQUIRED at startup.
    APP_ENV: str = "development"
    # Explicit opt-in for self-service demo plan switching (/api/credits/upgrade, /downgrade).
    # Disabled by default; production deployments must opt in deliberately (the Cloud Run
    # demo config does, with repeat top-ups capped to one per weekly refill window).
    ALLOW_DEMO_PLAN_SWITCHING: bool = False

    # Stripe Billing (Checkout for Practice Pro subscriptions & credit packs, Customer Portal, Webhooks).
    # Leave unset for local/demo deployments without live payment processing.
    STRIPE_SECRET_KEY: str = ""
    STRIPE_WEBHOOK_SECRET: str = ""
    STRIPE_PRO_PRICE_ID: str = ""
    # JSON mapping or list defining one-time credit packs, e.g.:
    # '{"pack_50": {"price_id": "price_123", "credits": 50, "label": "50 Credits", "price_display": "$5"}}'
    STRIPE_CREDIT_PACKS: str = ""

    # Skill taxonomy JSON file paths
    # Default: kept inside the resume sub-package with the parser; the curator
    # that writes them lives in app/tasks/skill_taxonomy.py.
    SKILL_TAXONOMY_PATH: str = str(
        Path(__file__).resolve().parent / "resume" / "skill_taxonomy.json"
    )
    SKILL_TAXONOMY_METADATA_PATH: str = str(
        Path(__file__).resolve().parent / "resume" / "skill_taxonomy_metadata.json"
    )

    # ============================================================================
    # SKILL NORMALIZATION THRESHOLD
    # Configurable via .env so it can be tuned without code changes.
    # ============================================================================
    # rapidfuzz WRatio threshold (0-100 scale) for resume skill normalization.
    SKILL_FUZZY_THRESHOLD: float = 82.0

    # ============================================================================
    # EMBEDDING CACHE
    # Offline MiniLM embeddings are enabled automatically from ONNX runtime +
    # model availability in core/minilm_onnx.py. Legacy semantic skill-matching
    # env toggles (SEMANTIC_MATCHING_ENABLED, SKILL_SEMANTIC_THRESHOLD,
    # SEMANTIC_SIMILARITY_THRESHOLD) have been removed.
    # ============================================================================
    EMBEDDING_CACHE_MAX_ITEMS: int = 2000  # In-memory embedding cache cap

    # Google Search API for skill taxonomy builder
    GOOGLE_API_KEY: str | None = None
    GOOGLE_SEARCH_ENGINE_ID: str | None = None
    GOOGLE_CLIENT_ID: str = ""
    GOOGLE_CLIENT_SECRET: str = ""
    BACKEND_URL: str = "http://localhost:8000"

    # Gmail SMTP for email verification
    GMAIL_USER: str | None = None
    GMAIL_APP_PASSWORD: str | None = None
    FRONTEND_URL: str = "http://localhost:5173"

    # Groq API for RAG Q&A system
    GROQ_API_KEY: str | None = None

    # YouTube Data API v3 (for Learning Path resource discovery) — single key.
    YOUTUBE_DATA_API_KEY: str = ""

    # LeetCode catalog refresh (OFFLINE script only — the learning-path request path
    # only reads app/learning/leetcode_catalog.json and never calls the network).
    # The public problemsetQuestionListV2 field needs no key, so none of these is a
    # secret. The endpoint is read by app/core/leetcode_client.py; TTL is advisory
    # (the refresh script warns about a stale file) and is not enforced at runtime.
    LEETCODE_GRAPHQL_URL: str = "https://leetcode.com/graphql"
    LEETCODE_REQUEST_TIMEOUT: float = 30.0
    LEETCODE_USER_AGENT: str = "CareerSync-demo catalog refresh (offline script)"
    LEETCODE_CATALOG_TTL_DAYS: int = 7

    # CORS Origins - configurable for cloud deployments
    # In development: localhost:3000 and localhost:5173
    # In production: add your frontend domain, Cloud Run domain, etc.
    # Format: comma-separated list
    CORS_ORIGINS: str = "http://localhost:3000,http://localhost:5173"

    # Rate limiting
    RATE_LIMIT_DB_BACKED: bool = True
    # Comma-separated IP addresses or CIDRs of trusted reverse proxies whose
    # X-Forwarded-For header may be read. Empty by default so direct peers
    # cannot spoof X-Forwarded-For. Automatically trusted on Cloud Run when
    # K_SERVICE is set.
    TRUSTED_PROXY_CIDRS: str = ""
    # Number of rightmost X-Forwarded-For entries appended by *our own*
    # proxies (entries to strip before reading the client address). Cloud
    # Run's front end appends the client IP itself as the rightmost entry, so
    # for this profile the count is 0: the rightmost entry is the client, and
    # any client-supplied prefix to its left is never selected. Raise it only
    # behind an additional append-proxy (e.g. nginx adding its own entry).
    TRUSTED_PROXY_HOPS: int = 0
    # Maximum number of keys retained in the in-process HTTP rate-limit cache
    # before oldest entries are evicted.
    RATE_LIMIT_MAX_KEYS: int = 10_000

    # Database connection pool (Cloud Run: 5 instances × up to ~5 connections max)
    PG_POOL_SIZE: int = 3
    PG_MAX_OVERFLOW: int = 4
    PG_POOL_TIMEOUT: int = 10
    PG_POOL_RECYCLE: int = 300

    # --- Database backend (postgres | sqlite) ---
    # sqlite is the demo profile: one file, no network, single instance.
    DB_BACKEND: str = "postgres"
    SQLITE_PATH: str = "/app/data/careersync.db"

    # Email verification codes (blank = code defaults: 6 digits / 30 minutes).
    VERIFICATION_CODE_LENGTH: int = 6
    VERIFICATION_CODE_TTL_MINUTES: int = 30
    # Primary email-change verification codes expire after 15 minutes.
    EMAIL_CHANGE_CODE_TTL_MINUTES: int = 15
    # Password-reset codes are higher-risk (6 digits, account takeover): shorter
    # validity than email-verification codes.
    PASSWORD_RESET_CODE_TTL_MINUTES: int = 10
    # Self-service account deletion is deactivated immediately and permanently
    # purged after this grace window; the user can cancel via the emailed link.
    ACCOUNT_DELETION_GRACE_DAYS: int = 7

    # ============================================================================
    # RECOMMENDATIONS
    # Former live-weight dicts (SEMANTIC_MATCHING_CONFIG,
    # JOB_RECOMMENDATION_WEIGHTS, legacy RECOMMENDATION_WEIGHTS) had zero code
    # readers — live scoring in recommendation/aggregator.py uses inline
    # literals — and were deleted in the constants.py merge. Only
    # MAX_RECOMMENDATIONS is read from the environment.
    # ============================================================================
    MAX_RECOMMENDATIONS: int = 10  # Maximum recommendations to return

    # External ATS ingestion: store only India-eligible postings by default so the
    # demo database stays lean; fetched counts still include the whole board.
    STORE_NON_INDIA_JOBS: bool = False

    # Async parsing pipeline
    ASYNC_PARSE_ENABLED: bool = True


# ── AI Input Limits ───────────────────────────────────────────────
AI_INPUT_CONFIG = {
    # Max characters sent to any LLM for resume structuring
    # ~3000 chars ≈ 750 tokens ≈ roughly 1.5 pages — enough for all key info
    "resume_max_chars": 3000,
    # Max characters for job matching / recommendation prompts
    # Job descriptions are shorter, 1500 chars is plenty
    "recommendation_max_chars": 1500,
    # Max characters for interview evaluation
    "interview_answer_max_chars": 1000,
    # If resume exceeds limit, take first N chars (top of resume)
    # and last N chars (summary/skills usually at bottom too)
    "resume_truncation_strategy": "top_and_tail",  # or "top_only"
}

# ============================================================================
# NON-ENV APPLICATION CONSTANTS (moved from constants.py — single source of
# truth lives here now; constants.py is deleted, import from this module).
# These are tuned code sets, NOT environment-driven: they are intentionally
# plain module constants rather than Settings fields, so .env/compose
# changes cannot silently alter scoring, state machines, or credit costs.
# The only env-tunable thresholds are the Settings fields declared above
# (SKILL_FUZZY_THRESHOLD, EMBEDDING_CACHE_MAX_ITEMS). P1-17 deleted the five
# that were previously described here as "env-tunable" — LLM_CONFIDENCE_THRESHOLD, CGPA_MISMATCH_THRESHOLD,
# MAX_UNKNOWN_SKILLS, MAX_SUMMARY_SENTENCES and LONG_DOC_WORD_THRESHOLD — because
# none of them had a reader: parse confidence uses CONFIDENCE_WEIGHTS below and
# the live bars RULE_AUTO_ACCEPT_THRESHOLD / RULE_REVIEW_THRESHOLD in
# resume/rule_parser.py.
# Deleted earlier as dead/duplicate (zero code readers, verified by grep):
#   SEMANTIC_MATCHING_CONFIG / JOB_RECOMMENDATION_WEIGHTS /
#   RECOMMENDATION_WEIGHTS (zero readers; live scoring in
#   recommendation/aggregator.py uses inline literals).
# Also deleted with zero readers (H12; `scripts/code_health.py` now reports these):
#   SECTION_RETRY_THRESHOLD / MAX_RESUME_TEXT_WORDS / DEFAULT_PAGE_SIZE /
#   MAX_PAGE_SIZE / QUESTION_TYPES / INTERVIEW_CATEGORIES / DIFFICULTY_LEVELS /
#   PROFICIENCY_MAPPING / INTERVIEW_SCORE_MULTIPLIERS / ALLOWED_MIME_TYPES /
#   DEFAULT_BATCH_SIZE. The upload gate is ALLOWED_EXTENSIONS below, checked in
#   routers/resume.py; live interview tuning is INTERVIEW_CONFIG_V2.
# ============================================================================

# ── Parse pipeline: confidence weights (redesign v2.0) ──────────────────────
# Weighted average of per-section heuristic scores.
# Weights reflect importance to downstream recommendation quality.
CONFIDENCE_WEIGHTS = {
    "contact": 0.10,
    "education": 0.35,  # Highest: CGPA feeds recommendation scoring directly
    "experience": 0.25,
    "skills": 0.20,
    "projects": 0.05,
    "extras": 0.05,
}

# ── Parse status: state machine outcomes ────────────────────────────────────
# The live acceptance bars are RULE_AUTO_ACCEPT_THRESHOLD / RULE_REVIEW_THRESHOLD in
# resume/rule_parser.py (0.75 / 0.50). The PARSE_*_THRESHOLD copies that used to live here
# had no readers and were deleted, so nobody tunes a value that changes nothing.
# These four values are the whole status vocabulary: rule_parser writes three of them, and
# embedding_tasks writes PARSE_STATUS_PROCESSING before it starts.
PARSE_STATUS_PROCESSING = "processing"  # Background task running
PARSE_STATUS_ACCEPTED = "accepted"  # rule_parser auto-accept (≥ 0.75)
PARSE_STATUS_PENDING_REVIEW = "pending_review"  # Needs review (0.50–0.74)
PARSE_STATUS_FAILED = "failed"  # Extraction failed

# ── File type router: detection heuristics ──────────────────────────────────
ROUTER_THRESHOLDS = {
    "min_chars_per_page": 200,  # Below this → Type C (scanned)
    "whitespace_ratio_limit": 0.40,  # Above this → Type B (designed/columnar)
}

# ── Interview configuration ─────────────────────────────────────────────────
# The v1 assessment config block (MCQ counts, passing score, micro-session length)
# was deleted with the other pricing for features this build does not have. Live
# interview tuning is INTERVIEW_CONFIG_V2 below; usage limits are INTERVIEW_LIMITS.

# Interview System v2 — configuration (provider-agnostic; models come from
# MODEL_CHAT_* slots resolved by core/llm_router.py)
INTERVIEW_CONFIG_V2 = {
    "RESERVE_POOL_SIZE": 3,  # Extra questions generated for adaptive difficulty
    "ADAPTIVE_CHECK_EVERY": 3,  # Check running score every N answered questions
    "ADAPTIVE_HIGH_THRESHOLD": 80,  # Swap in harder (reserve) question if score >= this %
    "ADAPTIVE_LOW_THRESHOLD": 40,  # Show hint if answer score below this % (0.0-100 scale)
    "WEAK_SKILL_THRESHOLD": 0.60,  # Skills with avg score below this go into study plan
    "POLLING_MAX_WAIT_SECONDS": 30,  # Frontend max polling window
    "SESSION_ACTIVE_HOURS": 24,  # Hours before an active session is considered stale
    # --- Scalability guards (audit 4.1-4.2; no behavior change under normal load) ---
    "MAX_CONCURRENT_EVALS": 8,  # Cap on concurrent background run_evaluation tasks
    "EVAL_BACKOFF_BASE_SECONDS": 1.0,  # Base for exp backoff+jitter on Groq 429/timeout
    "EVAL_BACKOFF_MAX_SECONDS": 8.0,  # Cap for a single backoff sleep (inside 3-retry budget)
    "SSE_STREAM_TIMEOUT_SECONDS": 120,  # Max lifetime of one hint/feedback/skill-gap stream
    "SSE_HEARTBEAT_INTERVAL_SECONDS": 15,  # Idle interval after which a `: ping` comment is sent
    "SSE_PRODUCER_STOP_SECONDS": 1.0,  # Max wait for a stream producer thread to stop on disconnect
    "YOUTUBE_CACHE_TTL_DAYS": 7,  # TTL for cached search_youtube results
    # A quota-exhausted key must not be retried on every request. The negative
    # entry is short-lived: YouTube quota resets at midnight Pacific, but an
    # hour is enough to stop a request storm without hiding a recovered key.
    "YOUTUBE_NEGATIVE_CACHE_TTL_MINUTES": 60,
}

# Live (Cadence-engine) interview tuning. Session/turn pacing lives here;
# the per-day start cap reuses INTERVIEW_LIMITS below (SESSION_START_*).
LIVE_INTERVIEW_CONFIG = {
    "DEFAULT_DURATION_SEC": 2700,  # 45-minute live session
    "TURN_MIN_INTERVAL_SECONDS": 2,  # min gap between interviewer turns (barge-in safe)
    "COPILOT_MIN_INTERVAL_SECONDS": 2,  # min gap between copilot calls
    "MAX_TURNS_PER_SESSION": 200,  # hard cap on transcript turns per session
    "MAX_COPILOT_CALLS_PER_SESSION": 50,  # hard cap on copilot calls per session
    "MAX_COPILOT_LOG_ENTRIES": 50,  # hard cap on notepad.copilot_log entries per session
    "MAX_EVENTS_PER_SESSION": 500,  # hard cap on telemetry/event rows per session
    "EVENTS_RATE_LIMIT_MAX_REQUESTS": 20,  # max /events batches per user per window
    "EVENTS_RATE_LIMIT_WINDOW_SECONDS": 60,
    "MAX_EXECUTES_PER_SESSION": 60,  # hard cap on /execute runs per session
    "EXECUTE_MIN_INTERVAL_SECONDS": 2,  # min gap between /execute runs
    "EXECUTE_RATE_LIMIT_MAX_REQUESTS": 15,  # max /execute calls per user per window
    "EXECUTE_RATE_LIMIT_WINDOW_SECONDS": 60,
    "MAX_DEBRIEF_RETRIES_PER_SESSION": 3,  # cumulative cap on /retry-eval per session
    "RETRY_EVAL_RATE_LIMIT_MAX_REQUESTS": 5,  # max /retry-eval calls per user per window
    "RETRY_EVAL_RATE_LIMIT_WINDOW_SECONDS": 60,
    "DEBRIEF_MAX_TOKENS": 4000,  # reasoning headroom + full rubric JSON
    "DEBRIEF_TIMEOUT_SECONDS": 120,  # one grading call inside a GET /debrief poll
    "SSE_STREAM_TIMEOUT_SECONDS": 120,  # max lifetime of one turn/copilot stream
    "SSE_HEARTBEAT_INTERVAL_SECONDS": 15,
    "SSE_PRODUCER_STOP_SECONDS": 1.0,  # bounded wait for the stream producer after abort
    "AI_GURU_REFRESH_MIN_INTERVAL_SECONDS": 30,  # min gap between manual AI Guru refreshes
    "AI_GURU_REFRESH_MAX_HOURLY": 6,  # max manual AI Guru refreshes per hour per user
    "AI_GURU_COACH_MIN_INTERVAL_SECONDS": 2,  # min gap between AI Guru coach questions
    "AI_GURU_COACH_MAX_HOURLY": 30,  # max AI Guru coach questions per hour per user
}

# Rate limiting & cost safeguards for mock interview system
INTERVIEW_LIMITS = {
    "SESSION_START_WINDOW_SECONDS": 300,  # 5 minutes
    "SESSION_START_MAX_DAILY": 3,  # 3 sessions per day
    "ANSWER_SUBMIT_WINDOW_SECONDS": 10,  # 10 seconds
    "ANSWER_SUBMIT_MAX_DAILY": 30,  # 30 answer evaluations per day
}

# ── Credit-based quota system ───────────────────────────────────────────────
CREDIT_CONFIG = {
    # Credit costs. Only the features that actually exist are priced here: a full
    # mock interview (charged as the requested question count, with this as the
    # default), learning-path generation, and the recommendation refresh bypass.
    "FULL_MOCK_INTERVIEW_COST": 10,  # 1 full interview = 10 credits
    "LIVE_INTERVIEW_COST": 10,  # 1 live (Cadence-engine) session = 10 credits, flat
    "LEARNING_PATH_GENERATION_COST": 10,  # 1 learning path generation = 10 credits
    "RECOMMENDATION_REFRESH_COST": 5,  # Refreshing recommendations within cooldown = 5 credits
    "COVER_LETTER_GENERATION_COST": 2,  # 1 AI cover letter draft = 2 credits
    "RECOMMENDATION_REFRESH_COOLDOWN_HOURS": 24,  # Cooldown between free refreshes
    # Credit limits
    "DEFAULT_WEEKLY_CREDITS": 60,  # 60 credits per week
    "MAX_DAILY_CREDITS_USAGE": 20,  # Daily cap for every account; <= 0 disables it
    "CREDITS_REFILL_DAYS": 7,  # Refill every 7 days from last refill
    # Session limits
    "MAX_FULL_INTERVIEWS_PER_WEEK": 4,  # 4 full interviews per week
    # Token budgets (for optimization)
    "FULL_MOCK_TOKEN_BUDGET": 5000,  # Target 5k tokens per full interview
}

# ── File upload limits ──────────────────────────────────────────────────────
MAX_FILE_SIZE_MB = 10
# Cap how many marksheet attachments a single upload request can include so a
# caller cannot fan out unbounded storage writes in one request.
MAX_MARKSHEETS_PER_UPLOAD = 5
# Per-student active resume library limit (archived resumes referenced by past
# job applications do not count against this cap).
MAX_RESUMES_PER_APPLICANT = 10
# A DOCX is a ZIP; the compressed upload cap alone does not bound what the XML
# reader expands. 20 MB of uncompressed parts is far above a real resume and
# small enough that a zip bomb cannot exhaust the 2 GiB Cloud Run instance.
MAX_DOCX_UNCOMPRESSED_BYTES = 20 * 1024 * 1024
# A .txt is read whole by the offline parser (ingest → segment → fuzzy skill
# matching). The 10 MB byte cap alone let a 4 MB text file reach the parser and
# monopolise the single instance for minutes. 30,000 characters is roughly
# 8–10 pages of resume — far above every seeded and golden fixture — and is
# checked before storage at the upload gate and before a parse is dispatched.
MAX_TEXT_RESUME_CHARS = 30_000
# 300 DPI OCR is memory-hungry. Cap the pages a single parse renders; the
# remainder keeps the upload and is visible in the parse flags.
MAX_OCR_PAGES = 5
# Cap PDF page count before storage and during ingestion so a small compressed
# PDF with hundreds of pages cannot exhaust worker CPU or memory.
MAX_PDF_PAGES = 20
# Bound external pdftotext fallback execution time so a crafted PDF cannot hang
# a worker thread indefinitely.
PDFTOTEXT_TIMEOUT_SECONDS = 10
# On-demand ZIP data export guardrails: per-object/archive byte budgets bound
# single-instance memory, and EXPORT_STORAGE_READ_WORKERS caps how many stored
# binary objects are fetched concurrently when building an archive.
MAX_EXPORT_FILE_BYTES = 15 * 1024 * 1024  # 15 MiB per stored binary file
MAX_EXPORT_ARCHIVE_BYTES = 50 * 1024 * 1024  # 50 MiB total binary budget
EXPORT_SPOOL_THRESHOLD_BYTES = 5 * 1024 * 1024  # spill ZIP to disk above 5 MiB
EXPORT_STORAGE_READ_WORKERS = 4  # cap concurrent storage reads to bound memory
# Only formats the ingest layer actually handles: text/table PDFs, DOCX, and plain text.
# `.doc` was advertised but had no ingest branch (it fell through to a binary text read), and
# the OCR-capable image formats are deliberately not offered until the OCR stack ships with
# the image, so an upload can never be accepted and then silently produce nothing.
ALLOWED_EXTENSIONS = {".pdf", ".docx", ".txt"}

# ── API response messages ───────────────────────────────────────────────────
API_MESSAGES = {
    "APPLICANT_NOT_FOUND": "Applicant not found",
    "NO_PARSED_DATA": "No parsed resume data found. Please parse resume first.",
    "INVALID_FILE_TYPE": "Invalid file type. Supported: PDF, DOCX, TXT",
    "INVALID_FILE_CONTENT": "Invalid file content for the given file type",
    "JOB_NOT_FOUND": "Job not found",
    "UPLOAD_SUCCESS": "File uploaded successfully",
    "PARSE_SUCCESS": "Resume parsed successfully",
}

settings = Settings()

# Resolve FILE_STORAGE_PATH relative to repo root if relative
try:
    settings.FILE_STORAGE_PATH = str(resolve_storage_path(settings.FILE_STORAGE_PATH))
except Exception:
    pass

# Naming fallbacks for backward compatibility with older/alternative env names
if not settings.GOOGLE_API_KEY and os.environ.get("GOOGLE_SEARCH_API_KEY"):
    settings.GOOGLE_API_KEY = os.environ.get("GOOGLE_SEARCH_API_KEY")

if not settings.GOOGLE_SEARCH_ENGINE_ID and os.environ.get("GOOGLE_CSE_ID"):
    settings.GOOGLE_SEARCH_ENGINE_ID = os.environ.get("GOOGLE_CSE_ID")

# If DATABASE_URL is set, prioritize it to populate PG_DSN
if settings.DATABASE_URL:
    settings.PG_DSN = settings.DATABASE_URL

# Normalize postgres:// or postgresql:// to postgresql+psycopg2:// in PG_DSN
if settings.PG_DSN:
    if settings.PG_DSN.startswith("postgres://"):
        settings.PG_DSN = settings.PG_DSN.replace("postgres://", "postgresql+psycopg2://", 1)
    elif settings.PG_DSN.startswith("postgresql://"):
        settings.PG_DSN = settings.PG_DSN.replace("postgresql://", "postgresql+psycopg2://", 1)

# ============================================================================
# Environment auto-detection
# Supabase hosts always contain "supabase.co" in PG_HOST or PG_DSN.
# This controls:
#   1. Whether SSL is added to the DSN
#   2. Whether startup skips CREATE DATABASE (Supabase manages the DB)
# ============================================================================
_pg_host = settings.PG_HOST or ""
_pg_dsn = settings.PG_DSN or ""
IS_SUPABASE: bool = (
    "supabase.co" in _pg_host
    or "supabase.com" in _pg_host
    or "supabase.co" in _pg_dsn
    or "supabase.com" in _pg_dsn
)

# ============================================================================
# CI_SKIP_DB_VALIDATION: when set to 'true', skip all DB connection checks.
# This allows unit tests to import the package without a live database.
# NEVER set this in production — the app will fail to start with no DB.
# ============================================================================
_skip_db_validation: bool = os.environ.get("CI_SKIP_DB_VALIDATION", "").lower() in (
    "1",
    "true",
    "yes",
)

# ============================================================================
# Database backend selection.
#   postgres (default): PG_DSN / PG_* variables, managed Supabase or Cloud SQL.
#   sqlite:             a single file DB baked into the image. Demo profile only —
#                       one writer, no concurrent instances, ephemeral writes.
# ============================================================================
if settings.DB_BACKEND.lower() == "sqlite":
    # The demo keeps everything in one file: zero network round trips, which is
    # what makes the dashboards fast. The file is baked into the image and
    # copied to a writable path at boot (see docker-entrypoint.py).
    settings.PG_DSN = f"sqlite:///{settings.SQLITE_PATH}"
    IS_SUPABASE = False
elif not _skip_db_validation:
    # Postgres profile — validate and build the DSN from parts.
    if settings.PG_DSN and settings.PG_DSN.startswith("sqlite"):
        raise RuntimeError(
            "SQLite DSN set without DB_BACKEND=sqlite. Set DB_BACKEND=sqlite to use it."
        )

    if not settings.PG_DSN:
        missing_fields = []
        if not settings.PG_HOST:
            missing_fields.append("PG_HOST")
        if not settings.PG_USER:
            missing_fields.append("PG_USER")
        if not settings.PG_DB:
            missing_fields.append("PG_DB")

        if missing_fields:
            missing = ", ".join(missing_fields)
            raise RuntimeError(
                f"Missing PostgreSQL configuration: {missing}. "
                "Set PG_DSN or provide PG_HOST, PG_USER, and PG_DB."
            )

        host = settings.PG_HOST
        port = settings.PG_PORT or 5432
        user = settings.PG_USER
        pwd_raw = settings.PG_PASSWORD or ""
        pwd = quote_plus(pwd_raw)
        dbname = settings.PG_DB

        if IS_SUPABASE:
            # Supabase session pooler requires SSL + gssencmode=disable
            # gssencmode=disable prevents Kerberos negotiation which Supabase pooler rejects
            settings.PG_DSN = (
                f"postgresql+psycopg2://{user}:{pwd}@{host}:{port}/{dbname}"
                f"?sslmode=require&gssencmode=disable"
            )
        else:
            settings.PG_DSN = f"postgresql+psycopg2://{user}:{pwd}@{host}:{port}/{dbname}"
    else:
        # If an explicit PG_DSN was provided, still detect Supabase from it
        IS_SUPABASE = "supabase.co" in settings.PG_DSN or "supabase.com" in settings.PG_DSN
