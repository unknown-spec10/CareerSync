# pyright: reportGeneralTypeIssues=false, reportOptionalMemberAccess=false, reportAttributeAccessIssue=false
"""Career Guidance AI API - thin composition root.

All route handlers live in :mod:`app.routers.*`; this module only
creates the FastAPI application, wires middleware/CORS, runs startup/shutdown
events and registers routers. Shared helpers are re-exported from
:mod:`app.routers.deps` for backward compatibility.
"""
from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
import logging
import os

from .api_deps import get_db
from .config import settings
from .auth import (
    get_current_user, get_current_user_optional,
)
from .routers.deps import (
    _mask,
    validate_env,
    _record_failed_code_attempt,
    _clear_code_attempts,
)
from .interview.router import router as interview_router_v2
from .learning.router import interview_learning_router, router as learning_path_router
from .routers.auth import router as auth_router
from .routers.profile import router as profile_router
from .routers.resume import router as resume_router
from .routers.jobs import router as jobs_router
from .routers.applications import router as applications_router
from .routers.recommendations import router as recommendations_router
from .routers.credits import router as credits_router
from .routers.misc import router as misc_router
from .routers.media import router as media_router
from .routers.admin import router as admin_router

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)


app = FastAPI(
    title="Career Guidance AI API",
    description="AI-powered resume parsing and career recommendation system",
    version="1.0.0"
)

# Parse allowed origins from config (comma-separated string)
allow_origins_str = settings.CORS_ORIGINS
allow_origins = [origin.strip() for origin in allow_origins_str.split(",") if origin.strip()]

# Log CORS configuration on startup
logger.info(f"CORS Origins configured: {allow_origins}")

app.add_middleware(
    CORSMiddleware,
    allow_origins=allow_origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def add_cache_control_header(request: Request, call_next):
    response = await call_next(request)
    path = request.url.path
    # /api/media/ serves images: it sets its own Cache-Control, and blanket
    # no-store would force a refetch of every avatar on every render.
    if path.startswith("/api/media/"):
        return response
    if path.startswith("/api/") or path.startswith("/parse/") or path.startswith("/upload"):
        response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
        response.headers["Pragma"] = "no-cache"
        response.headers["Expires"] = "0"
    return response

# Register interview system v2 router (/api/interview/*)
app.include_router(interview_router_v2)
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
    return {
        "status": "online",
        "message": "Welcome to the Career Guidance AI API",
        "docs": "/docs"
    }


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
_deep_health_cache = {"at": 0.0, "payload": None, "status": 200}


def _probe_database() -> tuple[bool, str]:
    try:
        from sqlalchemy import text

        from .db import SessionLocal

        with SessionLocal() as session:
            session.execute(text("SELECT 1"))
        return True, "ok"
    except Exception as exc:  # noqa: BLE001
        return False, f"database: {exc}"


def _probe_storage() -> tuple[bool, str]:
    try:
        from .core.storage import get_storage_client

        return get_storage_client().healthcheck()
    except Exception as exc:  # noqa: BLE001
        return False, f"storage: {exc}"


@app.get("/health/deep")
@app.get("/api/health/deep")
def health_deep():
    import time
    from fastapi.responses import JSONResponse

    now = time.monotonic()
    if _deep_health_cache["payload"] and now - _deep_health_cache["at"] < _DEEP_HEALTH_TTL_SECONDS:
        return JSONResponse(_deep_health_cache["payload"], status_code=_deep_health_cache["status"])

    db_ok, db_detail = _probe_database()
    storage_ok, storage_detail = _probe_storage()
    payload = {
        "status": "ok" if (db_ok and storage_ok) else "degraded",
        "checks": {
            "database": {"ok": db_ok, "detail": db_detail},
            "storage": {"ok": storage_ok, "detail": storage_detail},
        },
    }
    status_code = 200 if (db_ok and storage_ok) else 503
    _deep_health_cache.update(at=now, payload=payload, status=status_code)
    return JSONResponse(payload, status_code=status_code)



@app.on_event("startup")
async def startup_event():
    """Bring the database up and seed the small, idempotent startup state."""
    try:
        # Validate environment variables first
        validate_env()
        logger.info("Database backend: %s (%s)", settings.DB_BACKEND, settings.SQLITE_PATH)

        # Demo profile: one SQLite file, restored by docker-entrypoint.py at boot.
        # There is no database server to provision and no migration chain, so the
        # schema comes straight from the models. Postgres dialects are still
        # supported by the model layer, but nothing in this profile opens one.
        from .db import init_db

        init_db()
        logger.info("SQLite demo database ready at %s", settings.SQLITE_PATH)

        # Additive schema repairs that create_all() cannot perform: columns added after the
        # demo snapshot was baked, and the uploads index that used to be globally unique.
        from .db.helpers import ensure_schema_shims

        ensure_schema_shims()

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

    except Exception as e:
        logger.error(f"Database initialization failed: {e}")
        raise


@app.on_event("shutdown")
async def shutdown_event():
    """Graceful shutdown - cleanup"""
    logger.info("Application shutdown completed")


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
        reload=False
    )
