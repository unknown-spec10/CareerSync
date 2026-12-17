"""Email-verification auth routes (paths/methods/guards unchanged).

Part of the former ``routers/auth.py`` monolith, split for separation of
concerns. Aggregated with the sibling routers by :mod:`app.routers.auth`.
"""

import logging
import secrets
from typing import Annotated

from fastapi import APIRouter, Body, Depends, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.orm import Session

from ...api_deps import get_db
from ...auth import create_access_token
from ...config import settings
from ...core.time import utcnow
from ...schemas import VerifyCodeRequest
from ..deps import (
    EMAIL_THROTTLE_WINDOW_SECONDS,
    _clear_code_attempts,
    _code_attempts_exceeded,
    _email_throttle_count,
    _record_failed_code_attempt,
    rate_limit,
)

logger = logging.getLogger(__name__)

router = APIRouter()


@router.post("/api/auth/verify-email")
def verify_email_disabled(token: Annotated[str, Body(embed=True)]):
    """Link-based verification disabled in this deployment."""
    raise HTTPException(
        status_code=410, detail="Link-based verification is disabled; use /api/auth/verify-code"
    )


@router.post("/api/auth/verify-code")
def verify_code(
    request: Request, payload: VerifyCodeRequest, db: Annotated[Session, Depends(get_db)]
):
    """Verify user email using a short code sent via email.

    Brute-force protection: max 5 failed attempts per email per 15-minute
    window; exceeding the limit invalidates the stored code (a resend is
    required). Responses are uniform to avoid account enumeration.
    """
    from ...db import User
    from ...email_verification import is_code_expired

    try:
        rate_limit(request, max_requests=10, window=60)
    except HTTPException:
        raise

    generic_error = HTTPException(status_code=400, detail="Invalid or expired verification code")

    # One normalised spelling per address for both the lookup and the counter.
    email = payload.email.strip().lower()
    verify_key = f"verify:{email}"

    user = db.scalars(select(User).where(User.email == email)).first()

    if _code_attempts_exceeded(db, verify_key):
        # Lockout window reached — invalidate the code for unverified users so
        # a fresh resend is required. Never mutate already-verified accounts.
        if (
            user is not None
            and not user.is_verified  # type: ignore
            and (
                getattr(user, "verification_token", None) is not None
                or getattr(user, "verification_token_created_at", None) is not None
            )
        ):
            user.verification_token = None  # type: ignore
            user.verification_token_created_at = None  # type: ignore
            db.commit()
        raise HTTPException(
            status_code=429, detail="Too many incorrect attempts. Request a new verification code."
        )

    if not user:
        _record_failed_code_attempt(db, verify_key)
        raise generic_error

    # A verified address answers the same generic 400 as an unknown one: a 200
    # here was an account-existence oracle.
    if user.is_verified:  # type: ignore
        _record_failed_code_attempt(db, verify_key)
        raise generic_error

    # Compare against stored verification_token (repurposed to store code)
    stored = getattr(user, "verification_token", None)
    created_at = getattr(user, "verification_token_created_at", None)
    if not stored or not created_at:
        _record_failed_code_attempt(db, verify_key)
        raise generic_error

    # Stored token is in format CODE-randomsuffix; compare only the CODE part
    # with a constant-time comparison (no early-exit oracle).
    from hmac import compare_digest

    stored_code = str(stored).split("-", 1)[0]
    if not compare_digest(stored_code.strip(), str(payload.code).strip()):
        _record_failed_code_attempt(db, verify_key)
        raise generic_error

    if is_code_expired(created_at, settings.VERIFICATION_CODE_TTL_MINUTES or 30):
        _record_failed_code_attempt(db, verify_key)
        raise generic_error

    _clear_code_attempts(db, verify_key)
    user.is_verified = True  # type: ignore
    user.verification_token = None  # type: ignore
    user.verification_token_created_at = None  # type: ignore
    db.commit()

    logger.info(f"Email verified via code for user: {user.email}")
    response: dict = {
        "status": "success",
        "message": "Email verified successfully",
    }
    if getattr(user, "is_active", True):
        access_token = create_access_token(data={"sub": str(user.id), "role": user.role})
        response.update(
            {
                "access_token": access_token,
                "token_type": "bearer",
                "user": {
                    "id": user.id,
                    "email": user.email,
                    "name": user.name,
                    "role": user.role,
                    "is_verified": user.is_verified,
                },
            }
        )
    return response


@router.post("/api/auth/resend-verification")
def resend_verification_email(
    request: Request,
    email: Annotated[str, Body(embed=True)],
    db: Annotated[Session, Depends(get_db)],
):
    """Resend verification email.

    Rate-limited (per IP and per email) to prevent SMTP abuse. Responses are
    uniform for unknown emails and already-verified accounts so this endpoint
    cannot be used to enumerate registered users.
    """
    from ...db import User
    from ...email_verification import (
        generate_verification_code,
        send_verification_code_email,
    )

    try:
        rate_limit(request, max_requests=5, window=300)
    except HTTPException:
        raise

    generic_response = {
        "status": "success",
        "message": "If the email exists and is unverified, a new code has been sent",
    }

    email = email.strip().lower()

    # Per-email throttle: max 3 resends per hour. Return the same uniform 200
    # response when capped so callers cannot distinguish unverified from
    # unknown/verified addresses by probing the 4th request (CWE-204).
    email_key = f"resend:{email}"
    if _email_throttle_count(db, email_key) >= 3:
        logger.warning("Verification resend email throttled for %s (hourly cap reached)", email)
        return generic_response
    user = db.scalars(select(User).where(User.email == email)).first()
    if not user or getattr(user, "is_verified", False):
        # Uniform response — no account-existence oracle, and no counter burned
        # for an address that cannot receive a code.
        return generic_response

    # Generate new token/code depending on mode
    base_code = generate_verification_code(settings.VERIFICATION_CODE_LENGTH or 6, digits_only=True)
    user.verification_token = f"{base_code}-{secrets.token_hex(3)}"  # type: ignore
    user.verification_token_created_at = utcnow()  # type: ignore
    db.commit()

    # Send email
    user_name = getattr(user, "name", None) or "User"
    email_sent = send_verification_code_email(to_email=email, code=base_code, user_name=user_name)

    if not email_sent:
        logger.warning("Verification email send failed for %s", email)
        # Uniform response even on failure (do not leak account state), and no
        # send means no cap consumption.
        return generic_response

    # Only a real delivery spends the hourly cap; the counter is deliberately
    # never cleared on success so the 3-resends-per-hour cap cannot be looped.
    _record_failed_code_attempt(db, email_key, window_seconds=EMAIL_THROTTLE_WINDOW_SECONDS)
    return generic_response
