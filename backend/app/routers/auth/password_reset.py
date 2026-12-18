"""Password-management auth routes (paths/methods/guards unchanged).

Part of the former ``routers/auth.py`` monolith, split for separation of
concerns. Aggregated with the sibling routers by :mod:`app.routers.auth`.
"""

import datetime as dt
import logging
import secrets
from typing import Annotated

from fastapi import APIRouter, Body, Depends, HTTPException, Request, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from ...api_deps import get_db
from ...auth import get_current_user, get_password_hash, has_password, verify_password
from ...config import settings
from ...core.time import utcnow
from ...db import User
from ..deps import (
    EMAIL_THROTTLE_WINDOW_SECONDS,
    _clear_code_attempts,
    _client_ip,
    _code_attempts_exceeded,
    _email_throttle_count,
    _record_failed_code_attempt,
    get_user_or_404,
    rate_limit,
)

logger = logging.getLogger(__name__)

router = APIRouter()


@router.patch("/api/auth/change-password")
def change_password(
    request: Request,
    new_password: Annotated[str, Body()],
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(get_current_user)],
    current_password: Annotated[str | None, Body()] = None,
):
    """Change or set user password.

    Password accounts verify the current password under the same DB-backed
    lockout as the code flows (five wrong guesses in 15 minutes answer 429,
    and a successful change clears the counter). OAuth-only accounts with no
    password yet can set their first password without a current password.
    """

    try:
        rate_limit(request, max_requests=10, window=300)
    except HTTPException:
        raise

    user = get_user_or_404(db, current_user.id)
    attempt_key = f"change-password:{user.id}"

    if has_password(user):
        if _code_attempts_exceeded(db, attempt_key):
            raise HTTPException(
                status_code=429, detail="Too many incorrect attempts. Try again later."
            )

        # Verify current password. A wrong current password is a form-level
        # credential check, not an authentication failure: 400 keeps it out of
        # the frontend's global 401 handler (which would end the session).
        password_hash = getattr(user, "password_hash", "")
        if not current_password or not verify_password(current_password, password_hash):
            _record_failed_code_attempt(db, attempt_key)
            raise HTTPException(status_code=400, detail="Current password is incorrect")

    # The reset flow's minimum applies here too.
    if len(new_password) < 8:
        raise HTTPException(status_code=400, detail="Password must be at least 8 characters")

    # Update password while preserving any linked OAuth login_subject.
    new_hash = get_password_hash(new_password)
    setattr(user, "password_hash", new_hash)
    # Provider-created accounts hold no password; setting one makes the account
    # signable-in both ways from now on.
    setattr(user, "login_method", "password")
    # Revoke all existing JWTs for this account (tokens issued before now die).
    setattr(user, "password_changed_at", utcnow())
    db.commit()
    _clear_code_attempts(db, attempt_key)

    return {"status": "success", "message": "Password changed successfully"}


@router.post("/api/auth/forgot-password")
def forgot_password(
    request: Request,
    email: Annotated[str, Body(embed=True)],
    db: Annotated[Session, Depends(get_db)],
):
    """Request password reset - sends reset code to email.

    Rate-limited per IP and per email to prevent SMTP abuse and code stuffing.
    Responses are uniform regardless of account existence (anti-enumeration).
    """

    from ...db import User
    from ...email_verification import generate_verification_code, send_password_reset_code_email

    try:
        rate_limit(request, max_requests=5, window=300)
    except HTTPException:
        raise

    generic_response = {"message": "If the email exists, a password reset code has been sent"}

    # One normalised spelling per address for both the lookup and the counter.
    email = email.strip().lower()

    # Per-email throttle: max 3 reset codes per hour. Return the same uniform
    # 200 response when capped so callers cannot distinguish registered from
    # unknown addresses by probing the 4th request (CWE-204).
    email_key = f"forgot:{email}"
    if _email_throttle_count(db, email_key) >= 3:
        logger.warning("Password reset email throttled for %s (hourly cap reached)", email)
        return generic_response

    try:
        user = db.scalars(select(User).where(User.email == email)).first()
        if not user:
            # Don't reveal if email exists (security best practice). No counter
            # is burned either: a third party must not be able to spend an
            # address's 3-per-hour budget without any mail actually going out.
            return generic_response

        # Generate 6-digit reset code (short validity: 10 min by default).
        reset_code = generate_verification_code(length=6, digits_only=True)
        reset_ttl = settings.PASSWORD_RESET_CODE_TTL_MINUTES or 10
        reset_expires = utcnow() + dt.timedelta(minutes=reset_ttl)

        # users.password_reset_token is UNIQUE: two accounts drawing the same
        # 6-digit code in the same hour would otherwise collide. Store a
        # composite like verification does; reset compares the prefix only.
        reset_secret = f"{reset_code}-{secrets.token_hex(3)}"
        setattr(user, "password_reset_token", reset_secret)
        setattr(user, "password_reset_expires", reset_expires)
        db.commit()

        # Send email with reset code
        email_sent = send_password_reset_code_email(
            to_email=email,
            code=reset_code,
            user_name=getattr(user, "name", "User"),
            ttl_minutes=reset_ttl,
        )

        if not email_sent:
            logger.warning("Password reset code generated but email failed for %s", email)
            # Still return success to not reveal if email exists
        else:
            logger.info("Password reset code sent to %s", email)
            # Count only sends that happened, and never clear the counter on
            # success: the 3-codes-per-hour cap cannot be looped by mailbox owners.
            _record_failed_code_attempt(db, email_key, window_seconds=EMAIL_THROTTLE_WINDOW_SECONDS)

        return generic_response
    except Exception as exc:
        # The exception text can carry the reset code or hash parameters.
        logger.error("Password reset request failed: %s", type(exc).__name__)
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to process password reset request",
        )


@router.post("/api/auth/reset-password")
def reset_password(
    request: Request,
    code: Annotated[str, Body()],
    new_password: Annotated[str, Body()],
    email: Annotated[str, Body()],
    db: Annotated[Session, Depends(get_db)],
):
    """Reset password using reset code.

    The request must name the account: ``email`` is required and always derives
    the account key, so a code-only request cannot sidestep the per-account
    budget.

    Brute-force protection (layered):
    - max 5 failed attempts per IP per 15-minute window (unknown-code guessing);
    - max 5 failed attempts per ACCOUNT per 15-minute window, after which the
      stored code is invalidated and a fresh resend is required;
    - constant-time code comparison (no early-exit oracle).
    """
    from hmac import compare_digest

    from ...db import User

    try:
        rate_limit(request, max_requests=10, window=300)
    except HTTPException:
        raise

    email = email.strip().lower()
    client_ip = _client_ip(request)
    attempt_key = f"reset:{client_ip}"
    account_key = f"reset:account-email:{email}"

    try:
        supplied = str(code or "")
        user = db.scalars(select(User).where(User.email == email)).first()

        # Per-account brute-force gate (checked first): too many failed guesses
        # against THIS account invalidates the live code (a resend is required).
        if _code_attempts_exceeded(db, account_key):
            if user is not None and getattr(user, "password_reset_token", None):
                setattr(user, "password_reset_token", None)
                setattr(user, "password_reset_expires", None)
                db.commit()
            raise HTTPException(
                status_code=429, detail="Too many incorrect attempts. Request a new reset code."
            )

        if _code_attempts_exceeded(db, attempt_key):
            # Per-IP lockout. (The targeted account cannot be identified from an
            # arbitrary wrong code, so no DB invalidation here; the code still
            # expires on its own TTL.)
            raise HTTPException(
                status_code=429, detail="Too many incorrect attempts. Request a new reset code."
            )

        # Constant-time comparison against the stored code (dummy when no row
        # matched, keeping the no-match/mismatch paths timing-uniform and the
        # response uniform to avoid account enumeration).
        stored = str(getattr(user, "password_reset_token", None) or "") if user else ""
        # Stored values are ``code-<random>`` (or a legacy bare code); only the
        # prefix is the credential the user was mailed.
        stored_code = stored.split("-", 1)[0]
        if not stored_code or not compare_digest(stored_code, supplied):
            _record_failed_code_attempt(db, attempt_key)
            _record_failed_code_attempt(db, account_key)
            raise HTTPException(status_code=400, detail="Invalid or expired reset code")

        # Check code expiration (use getattr to avoid type checker issues)
        expires = getattr(user, "password_reset_expires", None)
        if expires is None or expires < utcnow():
            # Expired-code guesses count toward both the per-IP and the
            # per-account lockouts.
            _record_failed_code_attempt(db, attempt_key)
            _record_failed_code_attempt(db, account_key)
            raise HTTPException(status_code=400, detail="Reset code has expired")

        # Validate password strength
        if len(new_password) < 8:
            raise HTTPException(status_code=400, detail="Password must be at least 8 characters")

        # Update password (use setattr to avoid type checker issues)
        setattr(user, "password_hash", get_password_hash(new_password))
        # A provider-created account that resets its password becomes password-capable.
        setattr(user, "login_method", "password")
        setattr(user, "password_reset_token", None)
        setattr(user, "password_reset_expires", None)
        # Revoke all existing JWTs for this account (tokens issued before now die).
        setattr(user, "password_changed_at", utcnow())
        db.commit()
        _clear_code_attempts(db, attempt_key)
        _clear_code_attempts(db, account_key)

        logger.info(f"Password reset successful for user {user.email}")
        return {"message": "Password reset successful"}
    except HTTPException:
        raise
    except Exception as exc:
        # bcrypt/hash failures mention their parameters in str(exc); never log it.
        logger.error("Password reset failed: %s", type(exc).__name__)
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Failed to reset password"
        )
