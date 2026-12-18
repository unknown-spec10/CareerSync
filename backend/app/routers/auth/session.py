# pyright: reportGeneralTypeIssues=false, reportOptionalMemberAccess=false, reportAttributeAccessIssue=false
"""Session + profile auth routes (paths/methods/guards unchanged).

Part of the former ``routers/auth.py`` monolith, split for separation of
concerns. Aggregated with the sibling routers by :mod:`app.routers.auth`.
"""

import asyncio
import logging
import re
import secrets
from pathlib import Path

from fastapi import (
    APIRouter,
    Body,
    Depends,
    File,
    HTTPException,
    Request,
    UploadFile,
    status,
)
from fastapi.responses import StreamingResponse
from fastapi.security import OAuth2PasswordRequestForm
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ...account_lifecycle import (
    build_account_deletion_cancel_url,
    build_user_data_export_archive,
    cancel_scheduled_deletion,
    count_employer_owned_jobs,
    purge_due_scheduled_deletions,
    schedule_account_deletion,
)
from ...api_deps import get_db
from ...auth import (
    create_access_token,
    get_current_user,
    get_password_hash,
    has_password,
    verify_password,
)
from ...config import settings
from ...db import User
from ...db.helpers import latest_applicant_for_user
from ...schemas import (
    AccountDeleteRequest,
    AccountDeletionCancelRequest,
    Token,
    UserRegister,
    UserRegisterResponse,
    UserResponse,
)
from ...utils import sanitize_filename, sanitize_text, validate_email
from ..deps import (
    _clear_code_attempts,
    _code_attempts_exceeded,
    _record_failed_code_attempt,
    get_user_or_404,
    rate_limit,
)

logger = logging.getLogger(__name__)


_CONTROL_CHARS = re.compile(r"[\x00-\x08\x0B-\x0C\x0E-\x1F\x7F]")
_SCRIPT_TAG = re.compile(r"<\s*/?\s*script\b", re.IGNORECASE)


def clean_profile_text(value: str | None, max_length: int) -> str:
    """Normalise a profile field for storage *without* HTML-escaping it.

    ``sanitize_text`` calls ``html.escape`` on write. The SPA renders these
    values as React text nodes, which escape again on read, so a name typed as
    ``<img src=x onerror=...>`` reached the screen as ``&lt;img ...&gt;``.
    Escape at the render boundary only. Keep the structural checks here:
    length, control characters, and a literal script tag (which has no place
    in a name, phone number or city) is refused before any write.
    """
    if not isinstance(value, str):
        return ""
    text = _CONTROL_CHARS.sub("", value)[:max_length]
    if _SCRIPT_TAG.search(text):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Script tags are not allowed in profile fields",
        )
    return text.strip()


def _looks_like_image(content: bytes, file_ext: str) -> bool:
    """Magic-bytes check for avatar uploads (dependency-free).

    Rejects mislabeled executables/polyglots that pass the extension check.
    """
    head = bytes(content[:12])
    if file_ext in (".jpg", ".jpeg"):
        return head[:2] == b"\xff\xd8"
    if file_ext == ".png":
        return head[:8] == b"\x89PNG\r\n\x1a\n"
    if file_ext == ".gif":
        return head[:6] in (b"GIF87a", b"GIF89a")
    if file_ext == ".webp":
        return head[:4] == b"RIFF" and head[8:12] == b"WEBP"
    return False


# Login refusals live in one shared module so OAuth answers the same vocabulary.
from typing import Annotated

from ...core.time import utcnow
from .refusals import (  # noqa: E402  (grouped with the router construction below)
    CodedRefusalRoute,
    refuse_login,
)

router = APIRouter(route_class=CodedRefusalRoute)


# ============================================================
# AUTHENTICATION ENDPOINTS
# ============================================================


@router.post("/api/auth/register", response_model=UserRegisterResponse)
def register(user_data: UserRegister, request: Request, db: Annotated[Session, Depends(get_db)]):
    """Register a new user and send verification email"""

    from ...db import User

    # Registration creates an account and sends mail: throttle per IP so a
    # single visitor cannot fill the table or the SMTP queue.
    try:
        rate_limit(request, max_requests=5, window=300)
    except HTTPException:
        raise
    from ...email_verification import (
        generate_verification_code,
        send_verification_code_email,
    )

    # Validate and sanitize email
    if not validate_email(user_data.email):
        raise HTTPException(status_code=400, detail="Invalid email format")

    # Store the name raw; the SPA escapes it when rendering. Only the HTML
    # email body below needs an escaped copy.
    name = clean_profile_text(user_data.name, max_length=200)
    email = user_data.email.strip().lower()

    # Public password registration is student-only. Any non-student role is
    # rejected here; OAuth role assignment stays on its HMAC-signed path.
    if user_data.role.value != "student":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Public registration is limited to student accounts",
        )

    # Check if email already exists
    try:
        existing_user = db.scalars(select(User).where(User.email == email)).first()
        if existing_user:
            raise HTTPException(status_code=400, detail="Email already registered")
    except HTTPException:
        raise
    except Exception as exc:
        logger.error("Database error during registration: %s", type(exc).__name__)
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Registration failed. Please try again.",
        )

    # Always generate a verification CODE (link flow disabled)
    base_code = generate_verification_code(settings.VERIFICATION_CODE_LENGTH or 6, digits_only=True)
    # Store a composite token to satisfy DB uniqueness (CODE-randomsuffix)
    verification_secret = f"{base_code}-{secrets.token_hex(3)}"

    # Create user
    try:
        hashed_password = get_password_hash(user_data.password)
        new_user = User(
            email=email,
            password_hash=hashed_password,
            name=name,
            role=user_data.role.value,
            phone=clean_profile_text(user_data.phone, max_length=20) or None,
            is_active=True,
            is_verified=False,
            verification_token=verification_secret,
            verification_token_created_at=utcnow(),
        )
        db.add(new_user)
        db.commit()
        db.refresh(new_user)
    except Exception as exc:
        # bcrypt failures interpolate hash parameters; never log that text here.
        logger.error("Failed to create user: %s", type(exc).__name__)
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to create user account",
        )

    # Send verification email (non-blocking - don't fail registration if email fails).
    # The message is HTML, so escape the raw stored name for this one boundary.
    email_sent = False
    try:
        email_sent = bool(
            send_verification_code_email(
                to_email=user_data.email,
                code=base_code,
                user_name=sanitize_text(name, max_length=200),
            )
        )
        if not email_sent:
            logger.warning(f"Failed to send verification email to {user_data.email}")
    except Exception as exc:
        logger.error("Error sending verification email: %s", type(exc).__name__)

    db.commit()

    logger.info(f"New user registered: {new_user.email} as {new_user.role}")
    response = UserRegisterResponse.model_validate(new_user)
    response.verification_email_sent = email_sent
    return response


@router.post("/api/auth/login", response_model=Token)
def login(
    request: Request,
    form_data: Annotated[OAuth2PasswordRequestForm, Depends()],
    db: Annotated[Session, Depends(get_db)],
):
    """Login and receive access token"""
    rate_limit(request, max_requests=10, window=60)

    from ...db import User

    # Opportunistic sweep for accounts whose deletion grace period elapsed.
    # Cloud Run throttles post-response CPU, so purges run inside requests
    # (or the admin purge endpoint / offline script), never a background task.
    purge_due_scheduled_deletions(db)

    # Registration and OAuth both store a normalised email; normalise here too
    # or a user who types "Deep@Gmail.com" gets a 401 for an account that exists.
    email = (form_data.username or "").strip().lower()
    login_key = f"login:{email}"

    # Five failed credentials in the 15-minute window lock the address out.
    # Checked before the lookup so a locked unknown address answers uniformly.
    if _code_attempts_exceeded(db, login_key):
        refuse_login("login_locked", "Too many failed login attempts. Try again later.")

    # Find user
    user = db.scalars(select(User).where(User.email == email)).first()
    if not user:
        _record_failed_code_attempt(db, login_key)
        refuse_login("invalid_credentials", "Incorrect email or password")

    # Provider-created accounts hold no password. Ask the user to use the
    # method they signed up with — the message never names that method.
    from ...auth import LOGIN_METHOD_MISMATCH_MESSAGE, has_password

    if not has_password(user):
        _record_failed_code_attempt(db, login_key)
        refuse_login("login_method_mismatch", LOGIN_METHOD_MISMATCH_MESSAGE)

    # Verify password
    password_hash = getattr(user, "password_hash", "")
    if not verify_password(form_data.password, password_hash):
        _record_failed_code_attempt(db, login_key)
        refuse_login("invalid_credentials", "Incorrect email or password")

    is_active = getattr(user, "is_active", True)
    if not is_active:
        refuse_login("account_deactivated", "Account is deactivated")

    # Require email verification before issuing tokens
    if not getattr(user, "is_verified", False):
        refuse_login(
            "email_not_verified",
            "Email not verified. Enter your verification code or request a new one on the verification page.",
        )

    # A successful login clears the address's failed-attempt counter.
    _clear_code_attempts(db, login_key)

    # Create access token (sub must be string for JWT)
    access_token = create_access_token(data={"sub": str(user.id), "role": user.role})

    return {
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


@router.get("/api/auth/me", response_model=UserResponse)
def get_current_user_info(current_user: Annotated[User, Depends(get_current_user)]):
    """Get current user information"""
    logger.info(
        f"get_current_user_info called for user: {current_user.email} (id: {current_user.id})"
    )
    logger.info(f"current_user.profile_picture_url in DB: {current_user.profile_picture_url}")
    user_response = UserResponse.model_validate(current_user)
    user_response.login_method = getattr(current_user, "login_method", None) or "password"
    user_response.has_password = has_password(current_user)
    user_response.google_linked = bool(getattr(current_user, "login_subject", None))
    if user_response.profile_picture_url:
        # Serve through the API: the bucket stays private (it also holds resumes)
        # and the URL stays valid no matter where the object physically lives.
        from ..media import avatar_public_url

        user_response.profile_picture_url = avatar_public_url(current_user.id)
    logger.info(f"user_response.profile_picture_url returned: {user_response.profile_picture_url}")
    return user_response


@router.patch("/api/auth/profile")
def update_profile(
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(get_current_user)],
    name: Annotated[str | None, Body(embed=True)] = None,
    phone: Annotated[str | None, Body(embed=True)] = None,
    location: Annotated[str | None, Body(embed=True)] = None,
):
    """Update user profile (name, phone, location).

    Phone is stored on the user row. Location is stored on the linked
    applicant row (``location_city``); fields left out of the request body
    are left unchanged so older ``{"name": ...}`` clients keep working.
    """

    user = get_user_or_404(db, current_user.id)

    if name is not None:
        setattr(user, "name", clean_profile_text(name, max_length=200))
    if phone is not None:
        setattr(user, "phone", clean_profile_text(phone, max_length=20) or None)

    if location is not None:
        applicant = latest_applicant_for_user(db, current_user.id)
        if applicant is not None:
            setattr(applicant, "location_city", clean_profile_text(location, max_length=100))

    db.commit()

    return {"status": "success", "message": "Profile updated successfully"}


@router.patch("/api/auth/deactivate")
def deactivate_account(
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(get_current_user)],
):
    """Deactivate currently authenticated user account."""

    user = get_user_or_404(db, current_user.id)

    if not getattr(user, "is_active", True):
        return {"status": "success", "message": "Account already deactivated"}

    setattr(user, "is_active", False)
    db.commit()

    return {"status": "success", "message": "Account deactivated successfully"}


@router.get("/api/auth/export")
def export_account_data(
    request: Request,
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(get_current_user)],
):
    """Download a ZIP archive of the authenticated user's personal data and files."""
    rate_limit(request, max_requests=5, window=3600, key=f"export:user:{current_user.id}")

    user = get_user_or_404(db, current_user.id)
    archive_file, filename = build_user_data_export_archive(db, user)

    def _iter_chunks():
        try:
            while True:
                chunk = archive_file.read(64 * 1024)
                if not chunk:
                    break
                yield chunk
        finally:
            archive_file.close()

    return StreamingResponse(
        _iter_chunks(),
        media_type="application/zip",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.delete("/api/auth/account")
def delete_own_account(
    request: Request,
    payload: Annotated[AccountDeleteRequest, Body()],
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(get_current_user)],
):
    """Deactivate the account now and schedule permanent deletion after a grace period.

    Requires explicit re-authentication: current password for password accounts,
    or matching account email plus the confirmation phrase ``DELETE`` for OAuth
    accounts. Admin accounts (400) and employers that still own job listings
    (409) are refused so privileged accounts and other applicants' data stay
    protected. A cancellation link is emailed to the account address; the
    cleanup is swept by :func:`purge_due_scheduled_deletions` once the grace
    period elapses.
    """
    rate_limit(request, max_requests=10, window=300, key=f"delete-account:user:{current_user.id}")

    user = get_user_or_404(db, current_user.id)

    if (user.role or "").lower() == "admin":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Admin accounts cannot be deleted via self-service.",
        )

    owned_jobs = count_employer_owned_jobs(db, user)
    if owned_jobs:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=(
                f"This account owns {owned_jobs} job listing(s). Deleting it would remove "
                "those listings and every applicant's application to them. Close or "
                "reassign your job listings first, or deactivate your account instead."
            ),
        )

    attempt_key = f"delete-account:{user.id}"
    if _code_attempts_exceeded(db, attempt_key):
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Too many failed confirmation attempts. Try again later.",
        )

    if has_password(user):
        if not payload.password or not verify_password(
            payload.password, getattr(user, "password_hash", "")
        ):
            _record_failed_code_attempt(db, attempt_key)
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Current password is incorrect",
            )
    else:
        typed_email = (payload.confirm_email or "").strip().lower()
        typed_phrase = (payload.confirmation_phrase or "").strip().upper()
        if typed_email != (user.email or "").strip().lower():
            _record_failed_code_attempt(db, attempt_key)
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Entered email does not match your account email",
            )
        if typed_phrase != "DELETE":
            _record_failed_code_attempt(db, attempt_key)
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail='Please type "DELETE" to confirm permanent account deletion',
            )

    user_id = user.id
    email = user.email
    try:
        raw_token, scheduled_for = schedule_account_deletion(db, user)
    except IntegrityError:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Account could not be scheduled for deletion because linked records remain.",
        )
    except Exception:
        db.rollback()
        raise

    _clear_code_attempts(db, attempt_key)

    cancel_url = build_account_deletion_cancel_url(raw_token)
    email_sent = False
    try:
        from ...email_verification import send_account_deletion_scheduled_email

        email_sent = bool(
            send_account_deletion_scheduled_email(
                to_email=email,
                user_name=user.name or "",
                cancel_url=cancel_url,
                scheduled_for=scheduled_for,
                grace_days=max(1, int(settings.ACCOUNT_DELETION_GRACE_DAYS or 7)),
            )
        )
    except Exception as exc:  # noqa: BLE001
        logger.error("Error sending account deletion email: %s", type(exc).__name__)

    logger.info(
        "User %s (%s) scheduled account deletion for %s", user_id, email, scheduled_for.isoformat()
    )
    return {
        "status": "success",
        "message": (
            "Your account has been deactivated and is scheduled for permanent deletion on "
            f"{scheduled_for.date().isoformat()}. Check your email for a link to cancel."
        ),
        "deletion_scheduled_for": scheduled_for.isoformat(),
        "cancellation_email_sent": email_sent,
    }


@router.post("/api/auth/account/deletion/cancel")
def cancel_account_deletion(
    request: Request,
    payload: Annotated[AccountDeletionCancelRequest, Body()],
    db: Annotated[Session, Depends(get_db)],
):
    """Cancel a pending account deletion using the emailed token and reactivate it."""
    rate_limit(request, max_requests=20, window=300, key="cancel-account-deletion")
    user = cancel_scheduled_deletion(db, payload.token)
    if user is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid or expired account deletion cancellation link.",
        )
    logger.info("User %s cancelled scheduled account deletion", user.id)
    return {
        "status": "success",
        "message": "Account deletion cancelled. You can sign in again.",
    }


@router.post("/api/auth/profile/picture")
async def upload_profile_picture(
    request: Request,
    file: Annotated[UploadFile, File()],
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(get_current_user)],
):
    """Upload a profile picture for the current user (GCS or Local)"""
    rate_limit(request, max_requests=5, window=300, key=f"user:{current_user.id}")

    from ...core.storage import get_storage_client
    from ..media import avatar_key, avatar_object_key, avatar_public_url

    # 1. Validate file extension
    file_ext = Path(file.filename).suffix.lower() if file.filename else ""
    if file_ext not in [".jpg", ".jpeg", ".png", ".webp", ".gif"]:
        raise HTTPException(
            status_code=400,
            detail="Invalid image format. Supported formats: JPG, JPEG, PNG, WEBP, GIF",
        )

    # 2. Validate file size (max 2MB) before reading bytes into memory
    max_size_bytes = 2 * 1024 * 1024

    def _measure_size() -> int:
        file.file.seek(0, 2)
        size = file.file.tell()
        file.file.seek(0)
        return size

    file_size = await asyncio.to_thread(_measure_size)
    if file_size > max_size_bytes:
        raise HTTPException(status_code=400, detail="File size exceeds maximum limit of 2MB")

    # 2b. Magic-bytes sniffing: extension alone is not trustworthy.
    header = await file.read(12)
    if not _looks_like_image(header, file_ext):
        raise HTTPException(
            status_code=400,
            detail="Invalid image format. Supported formats: JPG, JPEG, PNG, WEBP, GIF",
        )
    await file.seek(0)

    # 3. Create path/key
    res_name = sanitize_filename(file.filename or "avatar.png")
    new_avatar_key = avatar_key(current_user.id, res_name)

    # 4. Upload file
    storage_client = get_storage_client()

    def _persist_avatar():
        user = get_user_or_404(db, current_user.id)

        old_avatar = user.profile_picture_url
        old_key = avatar_object_key(old_avatar, current_user.id) if old_avatar else ""

        # Upload first, commit the new key second, delete the old object last.
        # Deleting first left the account with no avatar at all when the upload
        # then failed; a storage delete error after the commit is only a leak
        # of an unreferenced object, so it is a warning, not a failed request.
        storage_client.upload_fileobj(file.file, new_avatar_key, is_public=True)
        setattr(user, "profile_picture_url", new_avatar_key)
        db.commit()
        return user.id, old_key

    try:
        user_id, old_key = await asyncio.to_thread(_persist_avatar)
    except Exception as exc:
        logger.error("Failed to upload profile picture: %s", type(exc).__name__)
        raise HTTPException(status_code=500, detail="Failed to save profile picture")

    if old_key and old_key != new_avatar_key:
        try:
            await asyncio.to_thread(storage_client.delete_file, old_key)
        except Exception as del_exc:
            logger.warning(
                "Failed to delete old avatar object (%s): %s",
                old_key,
                type(del_exc).__name__,
            )

    # The row holds the object key, never an absolute bucket URL: the bucket,
    # the credentials or the serving path can change without breaking it.
    avatar_display_url = avatar_public_url(user_id)

    return {
        "status": "success",
        "profile_picture_url": avatar_display_url,
        "message": "Profile picture updated successfully",
    }


@router.delete("/api/auth/profile/picture")
def delete_profile_picture(
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(get_current_user)],
):
    """Delete the profile picture for the current user"""
    from ...core.storage import get_storage_client
    from ..media import avatar_object_key

    user = get_user_or_404(db, current_user.id)

    old_avatar = user.profile_picture_url
    if not old_avatar:
        return {"status": "success", "message": "No profile picture to delete"}

    storage_client = get_storage_client()
    old_key = avatar_object_key(old_avatar, current_user.id)

    if old_key:
        try:
            storage_client.delete_file(old_key)
        except Exception as exc:
            logger.warning(
                "Failed to delete avatar file %s from storage: %s",
                old_key,
                type(exc).__name__,
            )

    setattr(user, "profile_picture_url", None)
    db.commit()

    return {"status": "success", "message": "Profile picture deleted successfully"}
