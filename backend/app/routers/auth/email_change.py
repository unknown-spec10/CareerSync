"""Verified primary email change auth routes.

Allows authenticated password accounts to migrate their primary account email
via a 6-digit verification code sent to the new inbox, while keeping the
existing email active until confirmation succeeds. OAuth-only accounts are
rejected: typing the address shown by /me is not re-authentication.
"""

import logging
import secrets
from hmac import compare_digest
from typing import Annotated

from fastapi import APIRouter, Body, Depends, HTTPException, Request, status
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ...api_deps import get_db
from ...auth import get_current_user, has_password, verify_password
from ...config import settings
from ...core.time import utcnow
from ...schemas import EmailChangeConfirmRequest, EmailChangeRequest
from ...utils import validate_email
from ..deps import (
    EMAIL_THROTTLE_WINDOW_SECONDS,
    MAX_CODE_ATTEMPTS,
    _clear_code_attempts,
    _code_attempts_exceeded,
    _email_throttle_count,
    _record_failed_code_attempt,
    get_user_or_404,
    rate_limit,
)

logger = logging.getLogger(__name__)

router = APIRouter()

_HOURLY_EMAIL_CHANGE_SEND_LIMIT = 3
_GENERIC_EMAIL_UNAVAILABLE_DETAIL = (
    "Unable to use that email address. Please try a different email."
)
_UNIFORM_EMAIL_CHANGE_SENT_MESSAGE = (
    "If the email address is eligible, a verification code has been sent."
)
_GENERIC_INVALID_CODE_DETAIL = "Invalid or expired verification code"
_LOCKOUT_DETAIL = "Too many incorrect attempts. Request a new verification code."


def _email_change_ttl_minutes() -> int:
    return max(1, int(settings.EMAIL_CHANGE_CODE_TTL_MINUTES or 15))


def _email_change_pending_response(pending_email: str, ttl: int) -> dict[str, object]:
    return {
        "status": "success",
        "message": _UNIFORM_EMAIL_CHANGE_SENT_MESSAGE,
        "pending_email": pending_email,
        "expires_in_minutes": ttl,
    }


_OAUTH_ONLY_EMAIL_CHANGE_DETAIL = (
    "Email change is not available for accounts that sign in with Google."
)


def _require_password_account(user) -> None:
    if not has_password(user):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=_OAUTH_ONLY_EMAIL_CHANGE_DETAIL,
        )


def _clear_pending_email_fields(user) -> None:
    user.pending_email = None
    user.pending_email_token = None
    user.pending_email_created_at = None


@router.post("/api/auth/email-change/request")
def request_email_change(
    request: Request,
    payload: Annotated[EmailChangeRequest, Body()],
    db: Annotated[Session, Depends(get_db)],
    current_user=Depends(get_current_user),
):
    """Start a verified primary email change by sending a 6-digit code to the new address.

    Requires the current account password, enforces per-user and per-email
    hourly send limits, and sends a security notice to the current email.
    OAuth-only accounts cannot use this self-service flow.
    """
    from ...db import User
    from ...email_verification import (
        generate_verification_code,
        send_email_change_code_email,
        send_email_change_notice_email,
    )

    rate_limit(request, max_requests=10, window=300, key=f"email-change-req:user:{current_user.id}")

    user = get_user_or_404(db, current_user.id)
    _require_password_account(user)
    current_email = (user.email or "").strip().lower()
    new_email = payload.new_email.strip().lower()

    if not validate_email(new_email):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid email format",
        )

    if new_email == current_email:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="New email must be different from your current email",
        )

    auth_attempt_key = f"email-change-auth:{user.id}"
    if _code_attempts_exceeded(db, auth_attempt_key):
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Too many failed verification attempts. Try again later.",
        )

    if not payload.current_password or not verify_password(
        payload.current_password, getattr(user, "password_hash", "")
    ):
        _record_failed_code_attempt(db, auth_attempt_key)
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Current password is incorrect",
        )

    _clear_code_attempts(db, auth_attempt_key)

    user_throttle_key = f"email-change-send:user:{user.id}"
    email_throttle_key = f"email-change-send:email:{new_email}"
    if (
        _email_throttle_count(db, user_throttle_key) >= _HOURLY_EMAIL_CHANGE_SEND_LIMIT
        or _email_throttle_count(db, email_throttle_key) >= _HOURLY_EMAIL_CHANGE_SEND_LIMIT
    ):
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Too many email change requests. Please try again later.",
        )

    ttl = _email_change_ttl_minutes()
    existing = db.scalars(select(User).where(User.email == new_email, User.id != user.id)).first()
    if existing is not None:
        # Store an inert pending_email with no confirmation token so /api/auth/me
        # and subsequent resend/confirm calls cannot distinguish collisions (CWE-204),
        # while counting the attempt against the user's hourly cap.
        user.pending_email = new_email
        user.pending_email_token = None
        user.pending_email_created_at = None
        db.commit()
        _clear_code_attempts(db, f"email-change-confirm:{user.id}")
        _record_failed_code_attempt(
            db, user_throttle_key, window_seconds=EMAIL_THROTTLE_WINDOW_SECONDS
        )
        logger.info("Email change requested for user %s", user.id)
        return _email_change_pending_response(new_email, ttl)

    code = generate_verification_code(length=6, digits_only=True)
    user.pending_email = new_email
    user.pending_email_token = f"{code}-{secrets.token_hex(3)}"
    user.pending_email_created_at = utcnow()
    db.commit()

    # A new code starts a fresh 5-attempt confirmation window.
    _clear_code_attempts(db, f"email-change-confirm:{user.id}")

    user_name = getattr(user, "name", None) or "User"
    code_sent = bool(
        send_email_change_code_email(
            to_email=new_email,
            code=code,
            user_name=user_name,
            ttl_minutes=ttl,
        )
    )
    send_email_change_notice_email(
        to_email=current_email,
        new_email=new_email,
        user_name=user_name,
    )

    if code_sent:
        _record_failed_code_attempt(
            db, user_throttle_key, window_seconds=EMAIL_THROTTLE_WINDOW_SECONDS
        )
        _record_failed_code_attempt(
            db, email_throttle_key, window_seconds=EMAIL_THROTTLE_WINDOW_SECONDS
        )

    logger.info("Email change requested for user %s", user.id)
    return _email_change_pending_response(new_email, ttl)


@router.post("/api/auth/email-change/resend")
def resend_email_change_code(
    request: Request,
    db: Annotated[Session, Depends(get_db)],
    current_user=Depends(get_current_user),
):
    """Resend a fresh 6-digit verification code to the user's pending email."""
    from ...db import User
    from ...email_verification import generate_verification_code, send_email_change_code_email

    rate_limit(
        request, max_requests=10, window=300, key=f"email-change-resend:user:{current_user.id}"
    )

    user = get_user_or_404(db, current_user.id)
    _require_password_account(user)
    pending_email = (getattr(user, "pending_email", None) or "").strip().lower()
    if not pending_email:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="No pending email change request",
        )

    user_throttle_key = f"email-change-send:user:{user.id}"
    email_throttle_key = f"email-change-send:email:{pending_email}"
    if (
        _email_throttle_count(db, user_throttle_key) >= _HOURLY_EMAIL_CHANGE_SEND_LIMIT
        or _email_throttle_count(db, email_throttle_key) >= _HOURLY_EMAIL_CHANGE_SEND_LIMIT
    ):
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Too many email change requests. Please try again later.",
        )

    ttl = _email_change_ttl_minutes()
    existing = db.scalars(
        select(User).where(User.email == pending_email, User.id != user.id)
    ).first()
    if existing is not None:
        user.pending_email_token = None
        user.pending_email_created_at = None
        db.commit()
        _clear_code_attempts(db, f"email-change-confirm:{user.id}")
        _record_failed_code_attempt(
            db, user_throttle_key, window_seconds=EMAIL_THROTTLE_WINDOW_SECONDS
        )
        logger.info("Email change verification code resent for user %s", user.id)
        return _email_change_pending_response(pending_email, ttl)

    code = generate_verification_code(length=6, digits_only=True)
    user.pending_email_token = f"{code}-{secrets.token_hex(3)}"
    user.pending_email_created_at = utcnow()
    db.commit()

    _clear_code_attempts(db, f"email-change-confirm:{user.id}")

    user_name = getattr(user, "name", None) or "User"
    code_sent = bool(
        send_email_change_code_email(
            to_email=pending_email,
            code=code,
            user_name=user_name,
            ttl_minutes=ttl,
        )
    )

    if code_sent:
        _record_failed_code_attempt(
            db, user_throttle_key, window_seconds=EMAIL_THROTTLE_WINDOW_SECONDS
        )
        _record_failed_code_attempt(
            db, email_throttle_key, window_seconds=EMAIL_THROTTLE_WINDOW_SECONDS
        )

    logger.info("Email change verification code resent for user %s", user.id)
    return _email_change_pending_response(pending_email, ttl)


@router.post("/api/auth/email-change/confirm")
def confirm_email_change(
    request: Request,
    payload: Annotated[EmailChangeConfirmRequest, Body()],
    db: Annotated[Session, Depends(get_db)],
    current_user=Depends(get_current_user),
):
    """Confirm a pending primary email change with the 6-digit verification code.

    Uses constant-time comparison, enforces 15-minute expiry and a 5-attempt
    lockout window, updates ``User.email`` atomically, and revokes existing
    session tokens so the user signs in again with the updated email.
    """
    from ...db import User
    from ...email_verification import is_code_expired

    rate_limit(
        request, max_requests=10, window=60, key=f"email-change-confirm:user:{current_user.id}"
    )

    user = get_user_or_404(db, current_user.id)
    _require_password_account(user)
    attempt_key = f"email-change-confirm:{user.id}"

    if _code_attempts_exceeded(db, attempt_key):
        if user.pending_email_token is not None or user.pending_email_created_at is not None:
            user.pending_email_token = None
            user.pending_email_created_at = None
            db.commit()
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=_LOCKOUT_DETAIL,
        )

    pending_email = (getattr(user, "pending_email", None) or "").strip().lower()
    stored_token = getattr(user, "pending_email_token", None)
    created_at = getattr(user, "pending_email_created_at", None)

    def _fail_code_attempt() -> None:
        attempts = _record_failed_code_attempt(db, attempt_key)
        if attempts >= MAX_CODE_ATTEMPTS:
            user.pending_email_token = None
            user.pending_email_created_at = None
            db.commit()
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail=_LOCKOUT_DETAIL,
            )
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=_GENERIC_INVALID_CODE_DETAIL,
        )

    if not pending_email or not stored_token or not created_at:
        _fail_code_attempt()

    stored_code = str(stored_token).split("-", 1)[0]
    submitted_code = payload.code.strip()
    if not submitted_code.isascii() or not compare_digest(
        stored_code.encode("utf-8"), submitted_code.encode("utf-8")
    ):
        _fail_code_attempt()

    if is_code_expired(created_at, _email_change_ttl_minutes()):
        _fail_code_attempt()

    existing = db.scalars(
        select(User).where(User.email == pending_email, User.id != user.id)
    ).first()
    if existing is not None:
        _clear_pending_email_fields(user)
        db.commit()
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=_GENERIC_EMAIL_UNAVAILABLE_DETAIL,
        )

    try:
        user.email = pending_email
        user.is_verified = True
        _clear_pending_email_fields(user)
        # Revoke all existing JWTs so the user signs back in with the new email.
        user.password_changed_at = utcnow()
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=_GENERIC_EMAIL_UNAVAILABLE_DETAIL,
        )

    _clear_code_attempts(db, attempt_key)
    logger.info("Primary email updated for user %s", user.id)
    return {
        "status": "success",
        "message": "Email address updated. Please sign in again with your new email.",
        "email": pending_email,
    }


@router.delete("/api/auth/email-change")
def cancel_email_change(
    request: Request,
    db: Annotated[Session, Depends(get_db)],
    current_user=Depends(get_current_user),
):
    """Cancel an in-progress email change request and keep the current email active."""
    rate_limit(
        request, max_requests=10, window=300, key=f"email-change-cancel:user:{current_user.id}"
    )

    user = get_user_or_404(db, current_user.id)
    _clear_pending_email_fields(user)
    db.commit()
    _clear_code_attempts(db, f"email-change-confirm:{user.id}")

    logger.info("Pending email change cancelled for user %s", user.id)
    return {
        "status": "success",
        "message": "Pending email change request cancelled.",
    }
