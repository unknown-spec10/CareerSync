# pyright: reportGeneralTypeIssues=false, reportOptionalMemberAccess=false, reportAttributeAccessIssue=false
"""Career Guidance AI API - thin composition root.

All route handlers live in :mod:`app.routers.*`; this module only
creates the FastAPI application, wires middleware/CORS, runs startup/shutdown
events and registers routers. Shared helpers are re-exported from
:mod:`app.routers.deps` for backward compatibility.
"""

import logging
import os
import time
import uuid
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware

from .api_deps import get_db as get_db
from .auth import (
    get_current_user as get_current_user,
)
from .auth import (
    get_current_user_optional as get_current_user_optional,
)
from .config import settings
from .core.logging_config import (
    configure_logging,
    request_id_ctx,
    user_id_ctx,
)
from .learning.router import interview_learning_router
from .learning.router import router as learning_path_router
from .live_interview.router import router as live_interview_router
from .routers.admin import router as admin_router
from .routers.applications import router as applications_router
from .routers.auth import router as auth_router
from .routers.credits import router as credits_router
from .routers.deps import (
    _clear_code_attempts as _clear_code_attempts,
)
from .routers.deps import (
    _mask as _mask,
)
from .routers.deps import (
    _record_failed_code_attempt as _record_failed_code_attempt,
)
from .routers.deps import (
    validate_env,
)
from .routers.jobs import router as jobs_router
from .routers.media import router as media_router
from .routers.misc import router as misc_router
from .routers.profile import router as profile_router
from .routers.recommendations import router as recommendations_router
from .routers.resume import router as resume_router

configure_logging()
logger = logging.getLogger(__name__)


def _ci_skip_db_validation() -> bool:
    """True when the test stub is active; the in-memory schema has no Alembic row."""
    return os.environ.get("CI_SKIP_DB_VALIDATION", "").lower() in ("1", "true", "yes")


@asynccontextmanager
async def lifespan(_app: FastAPI):
    """Verify the schema and seed the small, idempotent startup state."""
    try:
        # Validate environment variables first
        validate_env()
        logger.info("Database backend: %s (%s)", settings.DB_BACKEND, settings.SQLITE_PATH)

        # The container entrypoint restores the demo file and runs the Alembic
        # bootstrap before uvicorn starts. Startup only verifies the head: DDL here
        # would race a second revision on Postgres and is unnecessary on a
        # per-instance SQLite file. Tests use a private in-memory schema instead.
        if _ci_skip_db_validation():
            logger.info("CI_SKIP_DB_VALIDATION set: skipping schema-head verification")
        else:
            from .db.helpers import verify_schema_at_head

            revision = verify_schema_at_head()
            logger.info("Database schema at Alembic head %s", revision)

        # Admin seeding from env (idempotent; no-op unless both set; never logs values).
        try:
            from .admin_seed import seed_admin_from_env

            seed_admin_from_env()
        except Exception as e:
            logger.warning(f"Admin seeding skipped: {e}")

        # Job expiry sweep: transition approved jobs whose expires_at has
        # passed out of the active set (public listings also filter by date,
        # so this is a consistency measure, not a correctness dependency).
        try:
            from .background_tasks import cleanup_expired_jobs_async

            expired_count = cleanup_expired_jobs_async()
            if expired_count:
                logger.info(f"✓ Startup job-expiry sweep marked {expired_count} job(s) as expired")
        except Exception as e:
            logger.warning(f"Startup job-expiry sweep failed: {e}")

        # Learning-path retention sweep: hard-delete soft-deleted paths once
        # their 30-day trash window has elapsed. Reads no longer do this.
        # The normaliser runs first: rows written before soft delete moved onto
        # columns still carry the bookkeeping inside skill_gaps, and the purge needs
        # a `deleted_at` column value to compute the window.
        try:
            from .background_tasks import (
                normalize_learning_path_bookkeeping,
                purge_expired_learning_paths_async,
            )

            normalized_count = normalize_learning_path_bookkeeping()
            if normalized_count:
                logger.info(
                    "✓ Startup learning-path sweep normalised %d path(s)",
                    normalized_count,
                )
            purged_count = purge_expired_learning_paths_async()
            if purged_count:
                logger.info(f"✓ Startup learning-path sweep purged {purged_count} path(s)")
        except Exception as e:
            logger.warning(f"Startup learning-path sweep failed: {e}")

        # Scheduled account-deletion sweep: permanently purge accounts whose
        # grace period has elapsed. Logins no longer run this synchronously;
        # periodic sweeps also run via POST /api/admin/users/purge-deleted or
        # backend/scripts/purge_deleted_accounts.py.
        try:
            from .background_tasks import purge_due_scheduled_deletions_async

            purged_accounts = purge_due_scheduled_deletions_async()
            if purged_accounts:
                logger.info(
                    "✓ Startup scheduled-deletion sweep purged %d account(s)",
                    purged_accounts,
                )
        except Exception as e:
            logger.warning(f"Startup scheduled-deletion sweep failed: {e}")

        # LLM budget retention: keep a week of daily rows for diagnosis; the
        # current day is the only one the limiter reads.
        try:
            from .core.llm_budget import prune_llm_budget

            pruned_budget_rows = prune_llm_budget()
            if pruned_budget_rows:
                logger.info(
                    "✓ Startup LLM-budget sweep pruned %d row(s)",
                    pruned_budget_rows,
                )
        except Exception as e:
            logger.warning(f"Startup LLM-budget sweep failed: {e}")

    except Exception as e:
        logger.error(f"Startup failed: {e}")
        raise

    yield

    try:
        from .live_interview.runner_client import close_runner_client

        close_runner_client()
    except Exception:
        logger.warning("close_runner_client() during shutdown failed", exc_info=True)

    try:
        from .core.llm_router import llm_router

        await llm_router.aclose()
    except Exception:
        logger.warning("llm_router.aclose() during shutdown failed", exc_info=True)

    try:
        # Close pooled connections; Litestream owns the final WAL flush. Never run
        # a manual checkpoint or VACUUM here (it would race the replicator). The
        # CI engine is a shared in-memory StaticPool fixture — disposing it would
        # throw away the schema for the next test in the same process.
        if not _ci_skip_db_validation():
            from .db import engine

            engine.dispose()
    except Exception:
        logger.warning("engine.dispose() during shutdown failed", exc_info=True)
    logger.info("Application shutdown completed")


app = FastAPI(
    title="Career Guidance AI API",
    description="AI-powered resume parsing and career recommendation system",
    version="1.0.0",
    lifespan=lifespan,
)

# Parse allowed origins from config (comma-separated string)
allow_origins_str = settings.CORS_ORIGINS
allow_origins = [origin.strip() for origin in allow_origins_str.split(",") if origin.strip()]

# Log CORS configuration on startup
logger.info(f"CORS Origins configured: {allow_origins}")

# Register GZipMiddleware before CORSMiddleware so it runs inside CORS:
# preflight OPTIONS requests bypass compression and CORSMiddleware appends
# Origin to Vary: Accept-Encoding. Starlette's DEFAULT_EXCLUDED_CONTENT_TYPES
# excludes text/event-stream (SSE) and compressed image formats.
app.add_middleware(GZipMiddleware, minimum_size=500, compresslevel=6)

app.add_middleware(
    CORSMiddleware,
    allow_origins=allow_origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def add_cache_control_header(request: Request, call_next):
    # Propagate the caller's correlation id or mint one. Cloud Run's request log
    # can then be joined to the application's own log lines. The user id is set
    # later by get_current_user; "-" is the unauthenticated value.
    request_id = request.headers.get("X-Request-ID") or uuid.uuid4().hex
    request_token = request_id_ctx.set(request_id)
    user_token = user_id_ctx.set("-")
    response = None
    started = time.perf_counter()
    try:
        response = await call_next(request)
    finally:
        # The route ran in a child task; read the identity from the shared scope
        # state rather than relying on a contextvar set downstream.
        user_id_ctx.set(str(getattr(request.state, "user_id", "-")))
        logger.info(
            "request",
            extra={
                "method": request.method,
                "path": request.url.path,
                "status": getattr(response, "status_code", 500),
                "duration_ms": round((time.perf_counter() - started) * 1000, 1),
            },
        )
        if response is not None:
            response.headers["X-Request-ID"] = request_id
            path = request.url.path
            # /api/media/ serves images: it sets its own Cache-Control, and blanket
            # no-store would force a refetch of every avatar on every render.
            if not path.startswith("/api/media/") and (
                path.startswith("/api/") or path.startswith("/parse/") or path.startswith("/upload")
            ):
                response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
                response.headers["Pragma"] = "no-cache"
                response.headers["Expires"] = "0"
        request_id_ctx.reset(request_token)
        user_id_ctx.reset(user_token)
    return response


# Live (Cadence-engine) interview: /api/live-interview/* plus the legacy
# /api/interview/{ai-guru,transcribe} aliases. The written-flow router was
# retired at the Phase 5 cutover; the learning-path trigger still mounts
# on /api/interview via app.learning.router below.
app.include_router(live_interview_router)
app.include_router(interview_learning_router)
app.include_router(learning_path_router)
app.include_router(auth_router)
app.include_router(profile_router)
app.include_router(resume_router)
app.include_router(jobs_router)
app.include_router(applications_router)
app.include_router(recommendations_router)
app.include_router(credits_router)
app.include_router(misc_router)
app.include_router(media_router)
app.include_router(admin_router)


@app.get("/")
def root_endpoint():
    return {"status": "online", "message": "Welcome to the Career Guidance AI API", "docs": "/docs"}


@app.get("/health")
@app.get("/api/health")
def health_check():
    return {"status": "ok"}


# ---------------------------------------------------------------------------
# Deep health probe
#
# /health stays a static OK so platform probes never flap. /health/deep checks
# the things that actually break silently: the database round trip and the file
# storage backend (a gcsfuse mount that failed to attach looks perfectly healthy
# on /health while every upload lands on the container's ephemeral disk).
# Results are cached so an uptime check every minute cannot turn into load.
# ---------------------------------------------------------------------------

_DEEP_HEALTH_TTL_SECONDS = 30
# Cloud Run's /tmp is memory-backed; a nearly-full filesystem turns the next
# upload or migration into a 500 that /health alone would not reveal.
_MIN_FREE_DISK_MB = 100
_deep_health_cache = {"at": 0.0, "payload": None, "status": 200}


def _probe_database() -> tuple[bool, str]:
    try:
        from sqlalchemy import text

        from .db import SessionLocal

        with SessionLocal() as session:
            session.execute(text("SELECT 1"))
        return True, "ok"
    except Exception as exc:  # noqa: BLE001
        logger.error("Deep health database probe failed: %s", exc)
        return False, "unavailable"


def _probe_storage() -> tuple[bool, str]:
    try:
        from .core.storage import get_storage_client

        ok, _ = get_storage_client().healthcheck()
        return (True, "ok") if ok else (False, "unavailable")
    except Exception as exc:  # noqa: BLE001
        logger.error("Deep health storage probe failed: %s", exc)
        return False, "unavailable"


def _probe_sqlite_runtime() -> tuple[bool, str]:
    """WAL mode and free space, the two SQLite failures /health cannot see."""
    if settings.DB_BACKEND.lower() != "sqlite":
        return True, "ok"
    if _ci_skip_db_validation():
        return True, "ok"
    try:
        import shutil
        from pathlib import Path

        from sqlalchemy import text

        from .db import SessionLocal

        with SessionLocal() as session:
            mode = session.execute(text("PRAGMA journal_mode")).scalar()
        db_dir = Path(settings.SQLITE_PATH).resolve().parent
        free_mb = shutil.disk_usage(db_dir).free // (1024 * 1024)
        if str(mode).lower() != "wal":
            logger.warning(
                "Deep health SQLite probe failed: journal_mode=%r (expected wal) under %s",
                mode,
                db_dir,
            )
            return False, "unavailable"
        if free_mb < _MIN_FREE_DISK_MB:
            logger.warning(
                "Deep health SQLite probe failed: only %d MiB free under %s (minimum %d MiB)",
                free_mb,
                db_dir,
                _MIN_FREE_DISK_MB,
            )
            return False, "unavailable"
        return True, "ok"
    except Exception as exc:  # noqa: BLE001
        logger.error("Deep health SQLite probe failed: %s", exc)
        return False, "unavailable"


def _probe_schema() -> tuple[bool, str]:
    """Confirm the database is stamped at the revision this code expects."""
    if _ci_skip_db_validation():
        return True, "ok"
    try:
        from .db.helpers import current_schema_revision
        from .db.schema_version import SCHEMA_HEAD

        current = current_schema_revision()
        if current is None:
            logger.warning(
                "Deep health schema probe failed: alembic_version missing (expected %s)",
                SCHEMA_HEAD,
            )
            return False, "unavailable"
        if current != SCHEMA_HEAD:
            logger.warning(
                "Deep health schema probe failed: revision %s (expected %s)",
                current,
                SCHEMA_HEAD,
            )
            return False, "unavailable"
        return True, "ok"
    except Exception as exc:  # noqa: BLE001
        logger.error("Deep health schema probe failed: %s", exc)
        return False, "unavailable"


@app.get("/health/deep")
@app.get("/api/health/deep")
def health_deep():
    import time

    from fastapi.responses import JSONResponse

    now = time.monotonic()
    if _deep_health_cache["payload"] and now - _deep_health_cache["at"] < _DEEP_HEALTH_TTL_SECONDS:
        return JSONResponse(_deep_health_cache["payload"], status_code=_deep_health_cache["status"])

    db_ok, _ = _probe_database()
    storage_ok, _ = _probe_storage()
    schema_ok, _ = _probe_schema()
    sqlite_ok, _ = _probe_sqlite_runtime()
    healthy = db_ok and storage_ok and schema_ok and sqlite_ok
    payload = {
        "status": "ok" if healthy else "degraded",
        "checks": {
            "database": {"ok": db_ok, "detail": "ok" if db_ok else "unavailable"},
            "storage": {"ok": storage_ok, "detail": "ok" if storage_ok else "unavailable"},
            "schema": {"ok": schema_ok, "detail": "ok" if schema_ok else "unavailable"},
            "sqlite": {"ok": sqlite_ok, "detail": "ok" if sqlite_ok else "unavailable"},
        },
    }
    status_code = 200 if healthy else 503
    _deep_health_cache.update(at=now, payload=payload, status=status_code)
    return JSONResponse(payload, status_code=status_code)


# Local development entrypoint (reads host/port from .env via settings)
# ============================================================
if __name__ == "__main__":
    import uvicorn

    # Cloud Run: bind to 0.0.0.0, read PORT from env; no reload for production
    port = int(os.getenv("PORT", 8000))
    uvicorn.run(
        "app.main:app",
        host="0.0.0.0",
        port=port,
        reload=False,
        access_log=False,
    )
