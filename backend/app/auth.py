"""Authentication and authorization utilities."""

import asyncio
import inspect
import logging
import os
import secrets
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Annotated, Any

import bcrypt
import jwt
from fastapi import Depends, HTTPException, Request, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer, OAuth2PasswordBearer
from jwt import PyJWTError
from sqlalchemy import select
from sqlalchemy.orm import Session

from .api_deps import get_db
from .config import settings
from .core.logging_config import user_id_ctx
from .core.time import utcnow

if TYPE_CHECKING:  # the ORM package is imported lazily below (it builds the engine)
    from .db import User

logger = logging.getLogger(__name__)

# Stored in password_hash for accounts whose only credential is a third-party
# provider. bcrypt can never produce this string, so no password can match it;
# a password reset replaces it with a real hash and flips login_method back to
# "password".
OAUTH_PASSWORD_SENTINEL = "!oauth-no-password"

# Shown whenever an account tries to sign in with a method it was not created
# with. Deliberately says nothing about which method the account uses.
LOGIN_METHOD_MISMATCH_MESSAGE = (
    "This email is already registered with a different sign-in method. "
    "Please sign in the way you first created your account."
)


def has_password(user) -> bool:
    """True when the account can authenticate with a password."""
    value = getattr(user, "password_hash", "") or ""
    return bool(value) and value != OAUTH_PASSWORD_SENTINEL


# OAuth2 scheme
oauth2_scheme = OAuth2PasswordBearer(tokenUrl="api/auth/login")
# HTTP Bearer scheme with auto_error=False to allow optional tokens
_optional_bearer = HTTPBearer(auto_error=False)


async def _resolve_optional_user(
    request: Request,
    creds: HTTPAuthorizationCredentials | None,
    db: Session,
    allow_purpose: str | None = None,
):
    """Resolve an optional Bearer identity using the request's own session.

    ``allow_purpose`` is the only way a purpose-scoped token can be accepted;
    by default even a correctly signed preview token is anonymous. Missing,
    unreadable or revoked credentials keep the historical ``None`` result, but
    a database/programming failure is logged and re-raised: "no credentials"
    and "the credential store is broken" are not the same answer.
    """
    from .db import User

    if creds is None:
        return None

    try:
        payload = decode_access_token(creds.credentials)
        purpose = payload.get("purpose")
        if purpose is not None and purpose != allow_purpose:
            return None
        user_id_raw = payload.get("sub")
        if user_id_raw is None:
            return None
        user_id = int(user_id_raw)
    except HTTPException:
        return None  # decode_access_token's 401: malformed/expired credential
    except (TypeError, ValueError):
        return None  # unusable ``sub`` is just a bad credential

    # Deliberately separated from the credential checks: a failed lookup is
    # logged and re-raised, not silently reported as an anonymous caller.
    def _lookup_optional_user():
        u = db.scalars(select(User).where(User.id == user_id)).first()
        rev = _token_is_revoked(payload, u) if u is not None else False
        return u, rev

    try:
        user, revoked = await asyncio.to_thread(_lookup_optional_user)
    except Exception as exc:
        logger.error("Optional auth user lookup failed: %s", type(exc).__name__)
        raise
    if user is None or not getattr(user, "is_active", True):
        return None
    if revoked:
        return None
    user_id_ctx.set(str(user.id))
    request.state.user_id = str(user.id)
    return user


async def get_current_user_optional(
    request: Request,
    creds: Annotated[HTTPAuthorizationCredentials | None, Depends(_optional_bearer)],
    db: Annotated[Session, Depends(get_db)],
    allow_purpose: str | None = None,
):
    """Optional user: ``None`` for anonymous or unusable Bearer credentials."""
    return await _resolve_optional_user(request, creds, db, allow_purpose)


# FastAPI must not see ``allow_purpose``: as a query parameter it would let any
# caller opt a preview token into every route that uses this dependency. Keep
# the Python signature (direct callers may pass it) but pin the signature FastAPI
# introspects to the three injectable parameters only.
get_current_user_optional.__signature__ = inspect.Signature(  # type: ignore[attr-defined]
    [
        param
        for param in inspect.signature(get_current_user_optional).parameters.values()
        if param.name != "allow_purpose"
    ]
)


async def get_current_user_allow_preview(
    request: Request,
    creds: Annotated[HTTPAuthorizationCredentials | None, Depends(_optional_bearer)],
    db: Annotated[Session, Depends(get_db)],
):
    """Optional user for the preview route, which also accepts preview tokens."""
    return await _resolve_optional_user(request, creds, db, "resume_preview")


# JWT settings from config/env.
# NOTE: SECRET_KEY is resolved lazily via _active_secret_key() (never the
# import-time value below) so tests may override settings.SECRET_KEY and so a
# missing/weak key can never silently sign with "".
SECRET_KEY = settings.SECRET_KEY
ALGORITHM = settings.JWT_ALGORITHM
ACCESS_TOKEN_EXPIRE_MINUTES = settings.ACCESS_TOKEN_EXPIRE_MINUTES

# Ephemeral per-boot JWT key for non-production when no strong SECRET_KEY is
# configured. Held only in memory; invalidated on restart (fail-safe default).
_EPHEMERAL_SECRET_KEY: str | None = None
_EPHEMERAL_WARNED = False


def _is_production() -> bool:
    """True when running on a production platform (Render) or APP_ENV=production."""
    return (
        os.environ.get("RENDER") is not None
        or str(getattr(settings, "APP_ENV", "development")).lower() == "production"
    )


def _active_secret_key() -> str:
    """Resolve the JWT signing key in effect right now.

    - Strong configured key (>= 32 chars) → used as-is (tests override via env).
    - Production + missing/weak key → raise (refuse to start/serve).
    - Non-prod + missing/weak key → one ephemeral random key per boot with a
      loud warning (tokens die on restart; never silently sign with "").
    """
    global _EPHEMERAL_SECRET_KEY, _EPHEMERAL_WARNED
    configured = settings.SECRET_KEY or ""
    if len(configured) >= 32:
        return configured
    if _is_production():
        raise RuntimeError(
            "SECRET_KEY is missing or shorter than 32 characters "
            "(required because APP_ENV=production or a production platform "
            "was detected). Refusing to sign tokens."
        )
    if _EPHEMERAL_SECRET_KEY is None:
        _EPHEMERAL_SECRET_KEY = secrets.token_urlsafe(48)
    if not _EPHEMERAL_WARNED:
        _EPHEMERAL_WARNED = True
        logger.warning(
            "SECURITY: SECRET_KEY is missing or weaker than 32 chars — using an "
            "EPHEMERAL per-boot JWT key. All sessions will be invalidated on "
            "restart. Set a strong SECRET_KEY (>= 32 chars) for stable logins."
        )
    return _EPHEMERAL_SECRET_KEY


def _encode_password(password: str) -> bytes:
    """Encode a password as UTF-8 and truncate to bcrypt's 72-byte limit.

    bcrypt >= 4.0 raises ValueError for inputs longer than 72 bytes; slicing
    the UTF-8 bytes preserves the exact behavior of legacy bcrypt 3.x/passlib
    so existing password hashes continue to verify identically.
    """
    return password.encode("utf-8")[:72]


def verify_password(plain_password: str, hashed_password: str) -> bool:
    """Verify a password against a hash.

    Provider-created accounts carry OAUTH_PASSWORD_SENTINEL instead of a hash,
    so no password can match until the user sets one via reset. A malformed
    hash is treated as "no password", never as a valid login.
    """
    if not hashed_password or hashed_password == OAUTH_PASSWORD_SENTINEL:
        return False
    try:
        return bcrypt.checkpw(
            _encode_password(plain_password),
            hashed_password.encode("utf-8"),
        )
    except (ValueError, TypeError, AttributeError):
        return False


def get_password_hash(password: str) -> str:
    """Hash a password using bcrypt ($2b$, 12 rounds)."""
    return bcrypt.hashpw(
        _encode_password(password),
        bcrypt.gensalt(rounds=12),
    ).decode("utf-8")


def create_access_token(data: dict, expires_delta: timedelta | None = None) -> str:
    """Create a JWT access token (embeds issued-at for revocation checks)."""
    to_encode = data.copy()
    now = utcnow().replace(tzinfo=UTC)
    to_encode.setdefault("iat", now)
    if expires_delta:
        expire = now + expires_delta
    else:
        expire = now + timedelta(minutes=settings.ACCESS_TOKEN_EXPIRE_MINUTES)
    to_encode.update({"exp": expire})
    encoded_jwt = jwt.encode(to_encode, _active_secret_key(), algorithm=ALGORITHM)
    return encoded_jwt


def _token_is_revoked(payload: dict, user) -> bool:
    """True when the token predates the user's most recent password change.

    - Tokens carrying an `iat` are revoked iff issued before the change.
    - Legacy tokens WITHOUT an `iat` cannot prove they postdate the change,
      so they fail closed (revoked) once any credential change exists.
    - A malformed `iat` also fails closed.
    """
    changed_at = getattr(user, "password_changed_at", None)
    if changed_at is None:
        return False
    iat = payload.get("iat")
    if iat is None:
        return True  # legacy token predates revocation support
    try:
        # iat is a Unix epoch — compare in UTC against the naive-UTC column.
        # Truncating changed_at to whole seconds + `<=` closes the sub-second
        # window (a token issued in the same wall-second as the change is
        # revoked; the client simply logs in again).
        issued = datetime.fromtimestamp(int(iat), tz=UTC).replace(tzinfo=None)
    except (TypeError, ValueError, OSError):
        return True  # malformed iat on a password-changed account → fail closed
    return issued <= changed_at.replace(microsecond=0)


def decode_access_token(token: str) -> dict:
    """Decode a JWT access token"""
    try:
        payload = jwt.decode(token, _active_secret_key(), algorithms=[ALGORITHM])
        return payload
    except PyJWTError:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Could not validate credentials",
            headers={"WWW-Authenticate": "Bearer"},
        )


def _active_user(db: Session, token: str, allow_purpose: str | None = None) -> "User":
    """Resolve a bearer token to an active, non-revoked user on ``db``.

    The 401/403 answers are the ones :func:`get_current_user` has always sent: an
    unreadable token or an unknown ``sub`` is 401, a deactivated account is 403, and
    a token predating the last password change is 401. Purpose-scoped tokens (the
    5-minute resume-preview grant exposed in a URL) are refused here unless the
    caller explicitly opts into that purpose.
    """
    from .db import User

    payload = decode_access_token(token)
    purpose = payload.get("purpose")
    if purpose is not None and purpose != allow_purpose:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid authentication credentials",
        )
    user_id_raw = payload.get("sub")
    if user_id_raw is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid authentication credentials",
        )

    user_id = int(user_id_raw)
    user = db.scalars(select(User).where(User.id == user_id)).first()
    if user is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="User not found",
        )
    if not getattr(user, "is_active", True):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Account is deactivated",
        )
    if _token_is_revoked(payload, user):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Session expired due to a password change. Please log in again.",
        )
    return user


async def get_current_user(
    request: Request,
    token: Annotated[str, Depends(oauth2_scheme)],
    db: Annotated[Session, Depends(get_db)],
):
    """Get the current authenticated user.

    Revocation: tokens issued before the account's most recent password
    change/reset are rejected, so a stolen token dies with the credential.

    The lookup runs on the request's ``Depends(get_db)`` session: one session and one
    ``SELECT users`` per authenticated request, not a second ``SessionLocal`` on top of
    the route's. The session is closed once the row is read — what this dependency
    always did to the session it owned — which keeps two properties:

    * the caller gets the same detached ``User`` with every column loaded (routes that
      mutate the row still re-read it with ``get_user_or_404(db, ...)``); and
    * a streaming route (hint/feedback/skill-gap take no ``db``) cannot pin the
      request's pooled connection for the life of the SSE response. A closed
      ``Session`` re-checks-out a connection on its next use, so a route's own
      queries are unaffected.
    """
    try:
        user = await asyncio.to_thread(_active_user, db, token)
        user_id_ctx.set(str(user.id))
        # BaseHTTPMiddleware's call_next runs the route in a child task, so a
        # contextvar set here is not visible to the middleware's finally block.
        # The scope's State object is shared; the access log reads this.
        request.state.user_id = str(user.id)
        return user
    finally:
        await asyncio.to_thread(db.close)


def require_role(*allowed_roles: str):
    """Decorator to require specific roles"""

    async def role_checker(current_user: Annotated[Any, Depends(get_current_user)]):
        if current_user.role not in allowed_roles:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=f"Access denied. Required roles: {', '.join(allowed_roles)}",
            )
        return current_user

    return role_checker
