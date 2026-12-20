# pyright: reportGeneralTypeIssues=false, reportOptionalMemberAccess=false, reportAttributeAccessIssue=false


"""Shared FastAPI dependencies and helpers (split out of the former monolithic app module)."""

import asyncio
import datetime as dt
import ipaddress
import logging
import os
import threading
from collections import OrderedDict
from functools import lru_cache
from time import time
from typing import Any

from fastapi import HTTPException, Request, UploadFile, status
from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from ..config import IS_SUPABASE, MAX_FILE_SIZE_MB, resolve_storage_path, settings
from ..core.time import utcnow
from ..db import Applicant, JobApplication

logger = logging.getLogger(__name__)


# Background tasks are run natively using FastAPI BackgroundTasks.


rate_limiting_storage: OrderedDict[str, tuple[list[float], float]] = OrderedDict()
_rate_limit_lock = threading.Lock()
_earliest_expiry: float = float("inf")

_MAX_XFF_HEADER_LEN = 4096
_MAX_IP_STR_LEN = 45  # max length of an IPv4-mapped IPv6 address

# Failed verification/reset-code attempt tracking.
# BACKED BY THE security_attempts TABLE (migration 0007) so lockouts hold
# across multiple workers/processes — unlike rate_limiting_storage above,
# which remains per-process and is only a soft DoS guard.
MAX_CODE_ATTEMPTS = 5  # failed tries before the code is invalidated
CODE_ATTEMPT_WINDOW_SECONDS = 900  # 15 minutes
EMAIL_THROTTLE_WINDOW_SECONDS = 3600  # the per-address email cap is hourly


def _prune_attempts(
    db: Session, key: str, window_seconds: int = CODE_ATTEMPT_WINDOW_SECONDS
) -> None:
    """Delete expired attempt rows for this key."""
    from ..db import SecurityAttempt

    cutoff = utcnow() - dt.timedelta(seconds=window_seconds)
    db.execute(
        delete(SecurityAttempt)
        .where(
            SecurityAttempt.attempt_key == key,
            SecurityAttempt.created_at < cutoff,
        )
        .execution_options(synchronize_session=False)
    )


def _count_attempts(
    db: Session, key: str, window_seconds: int = CODE_ATTEMPT_WINDOW_SECONDS
) -> int:
    from ..db import SecurityAttempt

    cutoff = utcnow() - dt.timedelta(seconds=window_seconds)
    return (
        db.scalar(
            select(func.count())
            .select_from(SecurityAttempt)
            .where(
                SecurityAttempt.attempt_key == key,
                SecurityAttempt.created_at >= cutoff,
            )
        )
        or 0
    )


def _record_failed_code_attempt(
    db: Session, key: str, window_seconds: int = CODE_ATTEMPT_WINDOW_SECONDS
) -> int:
    """Record a failed code attempt; returns the number of recent failures."""
    from ..db import SecurityAttempt

    _prune_attempts(db, key, window_seconds)
    db.add(SecurityAttempt(attempt_key=key))
    db.commit()
    return _count_attempts(db, key, window_seconds)


def _clear_code_attempts(db: Session, key: str) -> None:
    from ..db import SecurityAttempt

    db.execute(
        delete(SecurityAttempt)
        .where(SecurityAttempt.attempt_key == key)
        .execution_options(synchronize_session=False)
    )
    db.commit()


def _code_attempts_exceeded(db: Session, key: str) -> bool:
    return _count_attempts(db, key) >= MAX_CODE_ATTEMPTS


def _email_throttle_count(
    db: Session, key: str, window_seconds: int = EMAIL_THROTTLE_WINDOW_SECONDS
) -> int:
    """Recent throttle-counter value for email-send caps (forgot/resend).

    The cap is per address per hour, so it uses its own window rather than the
    15-minute code-attempt window.
    """
    return _count_attempts(db, key, window_seconds)


def _mask(val: str | None, keep: int = 4) -> str:
    if not val:
        return "<unset>"
    try:
        s = str(val)
        if len(s) <= keep:
            return "*" * len(s)
        return ("*" * (len(s) - keep)) + s[-keep:]
    except Exception:
        return "<hidden>"


def is_production_env() -> bool:
    """True when running in production (APP_ENV=production, Render, or Cloud Run)."""
    from ..auth import _is_production

    return _is_production() or os.environ.get("K_SERVICE") is not None


def is_demo_plan_switching_enabled() -> bool:
    """True only when self-service demo plan switching is explicitly opted in.

    Production deployments default to disabled; the committed Cloud Run demo
    config opts in explicitly so the Upgrade page remains testable while its
    anti-refill logic prevents repeat top-ups.
    """
    return bool(getattr(settings, "ALLOW_DEMO_PLAN_SWITCHING", False))


def validate_env():
    """Validate critical environment variables on startup and print a clear summary."""
    errors: list[str] = []
    warnings: list[str] = []

    # Raw env values (so we can show what app actually sees)
    env = os.environ

    # Critical: Database configuration
    pg_dsn = settings.PG_DSN
    pg_host = settings.PG_HOST
    pg_user = settings.PG_USER
    pg_db = settings.PG_DB

    # This profile runs a single SQLite file, so there is nothing to require from the
    # discrete PG_* settings — they exist only for the seeding script, which reads the
    # source database, and for porting to a Postgres target.
    if settings.DB_BACKEND.lower() != "sqlite":
        if not pg_host and not pg_dsn:
            errors.append("PG_HOST is missing (or provide PG_DSN)")
        if not pg_user and not pg_dsn:
            errors.append("PG_USER is missing (or provide PG_DSN)")
        if not pg_db and not pg_dsn:
            errors.append("PG_DB is missing (or provide PG_DSN)")

    # Critical: JWT Secret Key
    # A strong secret is mandatory in ANY production environment (APP_ENV=production
    # or a managed PaaS such as Render/AWS). Local development may run with a weak
    # key but receives a loud warning.
    secret = settings.SECRET_KEY or ""
    is_production = is_production_env()
    if len(secret) < 32:
        if is_production:
            errors.append(
                "SECRET_KEY is missing or shorter than 32 characters "
                "(required because APP_ENV=production or a production platform was detected)"
            )
        else:
            warnings.append("SECRET_KEY should be at least 32 characters long")

    # Production-only misconfigurations that look healthy on /health but break
    # the first real request. The demo profile keeps SQLite; it does not keep a
    # local upload directory or post-response work when running on Cloud Run.
    if is_production:
        cors = [
            origin.strip() for origin in (settings.CORS_ORIGINS or "").split(",") if origin.strip()
        ]
        if "*" in cors:
            errors.append("CORS_ORIGINS must not contain '*' in production")
        if os.environ.get("K_SERVICE"):
            if (settings.STORAGE_BACKEND or "local").lower() == "local":
                errors.append(
                    "STORAGE_BACKEND=local on Cloud Run: uploads land on the "
                    "instance's ephemeral disk. Set STORAGE_BACKEND=gcs."
                )
            if settings.ASYNC_PARSE_ENABLED:
                errors.append(
                    "ASYNC_PARSE_ENABLED must be false on Cloud Run: CPU is "
                    "throttled once the response is sent, so queued parsing "
                    "never finishes. Parse inline or via POST /parse."
                )

    # Chat provider (opencode/DeepSeek serves all chat/explanation workloads).
    # Warn if no chat credentials are configured, since LLM features will
    # raise a configuration error at call time instead of serving.
    if not settings.OPENCODE_API_KEY:
        warnings.append("OPENCODE_API_KEY not set - chat features will raise (no credentials)")

    # Important: Email configuration (warn if missing)
    if not settings.GMAIL_USER or not settings.GMAIL_APP_PASSWORD:
        warnings.append("GMAIL_USER or GMAIL_APP_PASSWORD not set - email verification disabled")

    # Always print a masked summary for quick diagnosis
    if settings.DB_BACKEND.lower() == "sqlite":
        env_mode = "SQLite demo (single instance)"
    elif IS_SUPABASE:
        env_mode = "Supabase (cloud)"
    elif pg_host:
        env_mode = "Local PostgreSQL"
    else:
        env_mode = "PostgreSQL (custom DSN)"

    summary_lines = [
        f"Environment:     {env_mode}",
        f"PG_DSN:          {'<set>' if pg_dsn else '<unset>'}",
        f"PG_HOST:         {_mask(env.get('PG_HOST'))}",
        f"PG_PORT:         {_mask(env.get('PG_PORT'))}",
        f"PG_USER:         {_mask(env.get('PG_USER'))}",
        f"PG_DB:           {_mask(env.get('PG_DB'))}",
        f"SECRET_KEY:      length={len(secret) if secret else 0} {_mask(secret)}",
        f"OPENCODE_API_KEY:  {'<set>' if env.get('OPENCODE_API_KEY') else '<unset>'}",
        f"GMAIL_USER:      {_mask(env.get('GMAIL_USER'))}",
    ]
    logger.info("Environment summary (masked):\n" + "\n".join(["  • " + s for s in summary_lines]))

    # Log results
    if errors:
        error_msg = "\n".join([f"  ❌ {err}" for err in errors])
        logger.error(f"Environment validation failed with {len(errors)} error(s):\n{error_msg}")
        raise RuntimeError(f"Critical environment variables missing or invalid:\n{error_msg}")

    if warnings:
        warning_msg = "\n".join([f"  ⚠️  {warn}" for warn in warnings])
        logger.warning(f"Environment warnings:\n{warning_msg}")

    logger.info("✓ Environment validation passed")


@lru_cache(maxsize=32)
def _parse_trusted_proxy_networks(
    raw: str,
) -> tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, ...]:
    """Parse comma-separated IP/CIDR strings into network objects."""
    networks: list[ipaddress.IPv4Network | ipaddress.IPv6Network] = []
    for item in (raw or "").split(","):
        entry = item.strip()
        if not entry:
            continue
        try:
            networks.append(ipaddress.ip_network(entry, strict=False))
        except ValueError:
            logger.warning("Ignoring invalid TRUSTED_PROXY_CIDRS entry: %r", entry)
    return tuple(networks)


def _is_trusted_proxy(peer_host: str | None) -> bool:
    """Return True only when X-Forwarded-For from ``peer_host`` should be trusted."""
    if os.environ.get("K_SERVICE"):
        return True
    if not peer_host:
        return False
    networks = _parse_trusted_proxy_networks(settings.TRUSTED_PROXY_CIDRS)
    if not networks:
        return False
    try:
        peer_ip = ipaddress.ip_address(peer_host)
    except ValueError:
        return False
    return any(peer_ip in net for net in networks)


def _client_ip(request: Request) -> str:
    """The rightmost untrusted X-Forwarded-For address, or the socket peer.

    ``X-Forwarded-For`` is only consulted when the immediate socket peer is
    trusted — either running on Cloud Run (``K_SERVICE`` set) or matching
    ``TRUSTED_PROXY_CIDRS``. Direct peers cannot spoof forwarding headers.

    When trusted, only entries added by our own proxies are stripped from the
    right: with the default ``TRUSTED_PROXY_HOPS=0`` (Cloud Run's front end
    appends the client IP itself as the rightmost entry) the rightmost entry
    wins and a spoofed prefix is never selected. Candidate values are validated
    with :func:`ipaddress.ip_address` before acceptance.
    """
    peer = request.client.host if request.client and request.client.host else "unknown"
    if not _is_trusted_proxy(peer):
        return peer

    forwarded = request.headers.get("x-forwarded-for") or ""
    if not forwarded or len(forwarded) > _MAX_XFF_HEADER_LEN:
        return peer

    parts = [part.strip() for part in forwarded.split(",") if part.strip()]
    if not parts:
        return peer

    try:
        hops = max(0, int(settings.TRUSTED_PROXY_HOPS))
    except (TypeError, ValueError):
        hops = 0

    if hops == 0:
        candidate = parts[-1]
    else:
        index = len(parts) - hops - 1
        candidate = parts[index] if index >= 0 else parts[0]

    if len(candidate) > _MAX_IP_STR_LEN:
        return peer
    try:
        return str(ipaddress.ip_address(candidate))
    except ValueError:
        return peer


def rate_limit(
    request: Request,
    max_requests: int = 5,
    window: int | float = 60,
    *,
    key: str | None = None,
    bucket: str | None = None,
) -> bool:
    """Per-identity, per-bucket soft throttle.

    Authenticated callers pass ``key=f"user:{id}"``; the unauthenticated auth
    routes fall back to the client IP. ``bucket`` overrides the default endpoint
    path for parameterized routes (so e.g. per-session paths share one per-user
    quota). It is in-process by design: one Cloud Run instance is a correctness
    constraint for this SQLite profile.
    """
    global _earliest_expiry

    identity = key or _client_ip(request)
    endpoint = bucket or request.url.path
    storage_key = f"{identity}:{endpoint}"

    try:
        max_keys = max(1, int(settings.RATE_LIMIT_MAX_KEYS))
    except (TypeError, ValueError):
        max_keys = 10_000

    current_time = time()
    with _rate_limit_lock:
        if not rate_limiting_storage:
            _earliest_expiry = float("inf")
        elif current_time >= _earliest_expiry:
            expired_keys = [
                k for k, (_, exp) in rate_limiting_storage.items() if exp <= current_time
            ]
            for k in expired_keys:
                del rate_limiting_storage[k]
            _earliest_expiry = min(
                (exp for _, exp in rate_limiting_storage.values()),
                default=float("inf"),
            )

        # Clean old requests outside the window
        entry = rate_limiting_storage.get(storage_key)
        recent = (
            [req_time for req_time in entry[0] if current_time - req_time < window] if entry else []
        )

        # Check if limit exceeded
        if len(recent) >= max_requests:
            if recent:
                expires_at = recent[-1] + window
                rate_limiting_storage[storage_key] = (recent, expires_at)
                rate_limiting_storage.move_to_end(storage_key)
                _earliest_expiry = min(_earliest_expiry, expires_at)
            elif storage_key in rate_limiting_storage:
                del rate_limiting_storage[storage_key]
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail=f"Rate limit exceeded. Max {max_requests} requests per {window} seconds.",
            )

        # Add current request
        recent.append(current_time)
        expires_at = current_time + window
        rate_limiting_storage[storage_key] = (recent, expires_at)
        rate_limiting_storage.move_to_end(storage_key)
        _earliest_expiry = min(_earliest_expiry, expires_at)

        while len(rate_limiting_storage) > max_keys:
            rate_limiting_storage.popitem(last=False)
    return True


def resolve_applicant(db: Session, applicant_id) -> Applicant | None:
    """Resolve an applicant identifier (integer DB id or external ``app_<uuid>`` string)."""
    try:
        if str(applicant_id).isdigit():
            found = db.scalars(select(Applicant).where(Applicant.id == int(applicant_id))).first()
            if found:
                return found
    except (TypeError, ValueError):
        pass
    return db.scalars(select(Applicant).where(Applicant.applicant_id == str(applicant_id))).first()


def authorize_applicant_access(db: Session, current_user, applicant, employer_scoped: bool = True):
    """Raise HTTPException unless current_user may access this applicant.

    Policy:
      - admin: any applicant.
      - student: only their own applicant profile.
      - employer: only applicants with at least one application to one of the
        employer's jobs (when employer_scoped=True).
    """
    role = getattr(current_user, "role", None)
    if role == "admin":
        return
    if role == "student":
        if getattr(applicant, "user_id", None) != current_user.id:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Access denied. You do not own this profile.",
            )
        return
    if employer_scoped and role == "employer":
        from ..db import Employer, Job, JobApplication

        employer = db.scalars(select(Employer).where(Employer.user_id == current_user.id)).first()
        if employer:
            linked = db.execute(
                select(JobApplication.id)
                .join(Job, JobApplication.job_id == Job.id)
                .where(
                    JobApplication.applicant_id == applicant.id,
                    Job.employer_id == employer.id,
                    JobApplication.status.notin_(("saved", "in_progress")),
                )
            ).first()
            if linked:
                return
    raise HTTPException(
        status_code=status.HTTP_403_FORBIDDEN,
        detail="Access denied. You do not have permission to view this applicant.",
    )


def _measure_upload_file_size(file: UploadFile) -> int:
    file.file.seek(0, 2)  # Seek to end
    size = file.file.tell()  # Get size in bytes
    file.file.seek(0)  # Reset to beginning
    return size


def _check_file_size(file_size: int, max_size_mb: int) -> bool:
    max_size_bytes = max_size_mb * 1024 * 1024
    if file_size > max_size_bytes:
        raise HTTPException(
            status_code=status.HTTP_413_CONTENT_TOO_LARGE,
            detail=f"File size exceeds maximum allowed size of {max_size_mb}MB",
        )
    return True


def validate_file_size_sync(file: UploadFile, max_size_mb: int = MAX_FILE_SIZE_MB) -> bool:
    """Validate uploaded file size synchronously (for sync FastAPI routes)."""
    file_size = _measure_upload_file_size(file)
    return _check_file_size(file_size, max_size_mb)


async def validate_file_size(file: UploadFile, max_size_mb: int = MAX_FILE_SIZE_MB):
    """Validate uploaded file size"""
    file_size = await asyncio.to_thread(_measure_upload_file_size, file)
    return _check_file_size(file_size, max_size_mb)


DATA_ROOT = resolve_storage_path(settings.FILE_STORAGE_PATH)


def get_user_or_404(db: Session, user_id: int):
    """Fetch a User by id or raise 404.

    Dedupe of five identical ``db.query(User).filter(User.id == ...)`` blocks
    previously repeated across ``routers/auth.py``.
    """
    from ..db import User

    user = db.scalars(select(User).where(User.id == user_id)).first()
    if not user:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="User not found")
    return user


def serialize_tracked_job_application(application: JobApplication) -> dict[str, Any]:
    """Serialize a tracked student JobApplication into the canonical eight-key payload."""
    return {
        "id": application.id,
        "application_id": application.id,
        "job_id": application.job_id,
        "status": application.status,
        "notes": application.notes,
        "clicked_at": application.clicked_at.isoformat() if application.clicked_at else None,
        "applied_at": application.applied_at.isoformat() if application.applied_at else None,
        "updated_at": application.updated_at.isoformat() if application.updated_at else None,
    }
