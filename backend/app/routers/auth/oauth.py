"""Google OAuth auth routes (paths/methods/guards unchanged).

Part of the former ``routers/auth.py`` monolith, split for separation of
concerns. Aggregated with the sibling routers by :mod:`app.routers.auth`.
"""

import asyncio
import hashlib
import hmac
import logging
import secrets
import time
from typing import Annotated

from fastapi import APIRouter, Body, Depends, HTTPException, Query, Request, status
from fastapi.responses import JSONResponse, RedirectResponse
from sqlalchemy import select
from sqlalchemy.orm import Session

from ...api_deps import get_db
from ...auth import create_access_token, get_current_user, has_password
from ...config import settings
from ...core.time import utcnow
from ...db import User
from ..deps import get_user_or_404, rate_limit
from .refusals import CodedRefusalRoute, refuse_login

logger = logging.getLogger(__name__)

router = APIRouter(route_class=CodedRefusalRoute)

# OAuth state + exchange-code TTLs (10 minutes each).
OAUTH_STATE_TTL_SECONDS = 600
OAUTH_EXCHANGE_TTL_SECONDS = 600

# State is bound to the browser that started the flow: the nonce half of the
# signed state must equal this HttpOnly cookie at the callback. Scoped to the
# Google routes so it is not sent with any other API request.
OAUTH_STATE_COOKIE = "careersync_oauth_state"
OAUTH_STATE_COOKIE_PATH = "/api/auth/google"

# A second HttpOnly cookie binds the single-use exchange code to the browser
# that started the flow. The code travels in ?exchange= (history, logs, Referer),
# so on its own it is a bearer credential: requiring this cookie at the redeem
# POST stops a third party who only saw the URL from signing in as the victim.
OAUTH_EXCHANGE_COOKIE = "careersync_oauth_exchange"


def _exchange_cookie_security() -> dict:
    """Attributes for the cookie that binds the URL-borne exchange code.

    The redeem POST goes web origin → API origin. A `Lax` cookie is withheld on
    cross-site POSTs, so the deployed HTTPS flow needs `SameSite=None; Secure`;
    local HTTP runs stay `Lax` (localhost is same-site and `None` needs Secure).
    """
    secure = settings.BACKEND_URL.startswith("https://")
    return {"samesite": "none" if secure else "lax", "secure": secure}


OAUTH_STATE_REFUSAL = "Invalid or expired login request. Please try signing in again."
OAUTH_CALLBACK_FAILURE = "Authentication error. Please try signing in again."

# Single-use OAuth exchange codes: {code: (user_id, expires_at_epoch, cookie_binding)}.
# In-memory like the existing per-process rate limiter; entries are short-lived
# (10 min) and single-use (popped on redeem), bounding replay exposure.
_OAUTH_EXCHANGE_CODES: dict[str, tuple[int, float, str]] = {}


def _oauth_hmac_key() -> bytes:
    """HMAC key for OAuth state/exchange signing (fails closed, never "")."""
    from ...auth import _active_secret_key

    return _active_secret_key().encode("utf-8")


def sign_oauth_state(role: str, nonce: str | None = None) -> str:
    """Mint a timestamped HMAC-signed OAuth state token for `role`.

    Format: ``role:unix_ts:nonce:hex_hmac``. The role is server-derived on
    verify — a client cannot assert or escalate it. The caller supplies the
    nonce when it must match a value it also stores in a browser cookie.
    """
    if role not in ("student", "employer"):
        role = "student"
    nonce = nonce or secrets.token_hex(16)
    body = f"{role}:{int(time.time())}:{nonce}"
    sig = hmac.new(_oauth_hmac_key(), body.encode("utf-8"), hashlib.sha256).hexdigest()
    return f"{body}:{sig}"


def _parse_oauth_state(state: str) -> tuple[str, str]:
    """Verify a signed state token; return ``(role, nonce)`` or raise ValueError."""
    parts = (state or "").split(":")
    if len(parts) != 4:
        raise ValueError("malformed state")
    role, ts_raw, nonce, sig = parts
    if role not in ("student", "employer"):
        raise ValueError("invalid role")
    try:
        ts = int(ts_raw)
    except ValueError:
        raise ValueError("invalid timestamp")
    body = f"{role}:{ts_raw}:{nonce}"
    expected = hmac.new(_oauth_hmac_key(), body.encode("utf-8"), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected, sig):
        raise ValueError("bad signature")
    if abs(time.time() - ts) > OAUTH_STATE_TTL_SECONDS:
        raise ValueError("expired state")
    return role, nonce


def verify_oauth_state(state: str) -> str:
    """Verify a signed OAuth state token; returns the role or raises ValueError."""
    return _parse_oauth_state(state)[0]


def sign_oauth_link_state(user_id: int, nonce: str | None = None) -> str:
    """Mint a timestamped HMAC-signed state token for linking Google to ``user_id``.

    Format: ``link:user_id:unix_ts:nonce:hex_hmac``.
    """
    nonce = nonce or secrets.token_hex(16)
    body = f"link:{int(user_id)}:{int(time.time())}:{nonce}"
    sig = hmac.new(_oauth_hmac_key(), body.encode("utf-8"), hashlib.sha256).hexdigest()
    return f"{body}:{sig}"


def _parse_oauth_link_state(state: str) -> tuple[int, str]:
    """Verify a signed link state token; return ``(user_id, nonce)`` or raise ValueError."""
    parts = (state or "").split(":")
    if len(parts) != 5 or parts[0] != "link":
        raise ValueError("malformed link state")
    _, user_id_raw, ts_raw, nonce, sig = parts
    try:
        user_id = int(user_id_raw)
        ts = int(ts_raw)
    except ValueError:
        raise ValueError("invalid link state payload")
    body = f"link:{user_id_raw}:{ts_raw}:{nonce}"
    expected = hmac.new(_oauth_hmac_key(), body.encode("utf-8"), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected, sig):
        raise ValueError("bad signature")
    if abs(time.time() - ts) > OAUTH_STATE_TTL_SECONDS:
        raise ValueError("expired state")
    return user_id, nonce


def _oauth_state_refusal() -> JSONResponse:
    """400 with generic prose, clearing the state cookie so it cannot be replayed."""
    response = JSONResponse(
        status_code=status.HTTP_400_BAD_REQUEST,
        content={"detail": OAUTH_STATE_REFUSAL, "code": "oauth_invalid_state"},
    )
    response.delete_cookie(OAUTH_STATE_COOKIE, path=OAUTH_STATE_COOKIE_PATH)
    return response


def _callback_redirect(url: str, *, exchange_binding: str | None = None) -> RedirectResponse:
    """Redirect from the callback, consuming the state cookie.

    When the callback had to mint a fresh exchange binding (the login cookie was
    lost mid-flow), plant it on this redirect so the redeem POST can still prove
    the flow started in this browser.
    """
    response = RedirectResponse(url=url)
    response.delete_cookie(OAUTH_STATE_COOKIE, path=OAUTH_STATE_COOKIE_PATH)
    if exchange_binding:
        response.set_cookie(
            key=OAUTH_EXCHANGE_COOKIE,
            value=exchange_binding,
            max_age=OAUTH_EXCHANGE_TTL_SECONDS,
            path=OAUTH_STATE_COOKIE_PATH,
            httponly=True,
            **_exchange_cookie_security(),
        )
    return response


def _mint_oauth_exchange(user_id: int, binding: str) -> str:
    """Mint a single-use opaque exchange code (10-min TTL) bound to a cookie."""
    now = time.time()
    # Opportunistic prune of expired entries so the dict cannot grow unbounded.
    for code, (_uid, exp, _binding) in list(_OAUTH_EXCHANGE_CODES.items()):
        if exp < now:
            _OAUTH_EXCHANGE_CODES.pop(code, None)
    code = secrets.token_urlsafe(32)
    _OAUTH_EXCHANGE_CODES[code] = (user_id, now + OAUTH_EXCHANGE_TTL_SECONDS, binding)
    return code


def _redeem_oauth_exchange(code: str, binding: str) -> int:
    """Consume a code whose browser binding matches; return ``user_id``.

    A missing or mismatched binding is refused without consuming the code, so a
    stolen URL cannot be redeemed and cannot be used to burn the real one.
    """
    entry = _OAUTH_EXCHANGE_CODES.get(code or "")
    if entry is None:
        raise ValueError("invalid exchange code")
    user_id, exp, expected = entry
    if not binding or not hmac.compare_digest(binding, expected):
        raise ValueError("exchange cookie mismatch")
    if time.time() > exp:
        _OAUTH_EXCHANGE_CODES.pop(code, None)
        raise ValueError("expired exchange code")
    _OAUTH_EXCHANGE_CODES.pop(code, None)
    return user_id


def _login_error_url(code: str, message: str) -> str:
    """Build the frontend error redirect with a stable code beside the prose.

    The client branches on ``code``; ``error`` stays for humans and for any cached link.
    """
    import urllib.parse

    return (
        f"{settings.FRONTEND_URL}/login?error={urllib.parse.quote(message)}"
        f"&code={urllib.parse.quote(code)}"
    )


def _link_error_url(message: str) -> str:
    """Build the profile security redirect for a failed Google account link."""
    import urllib.parse

    return (
        f"{settings.FRONTEND_URL}/student/profile"
        f"?google_link_error={urllib.parse.quote(message)}#security"
    )


def _link_google_subject(db: Session, *, user_id: int, subject: str) -> tuple[bool, str]:
    """Attach a verified Google subject to an existing active user."""
    from ...db import User

    user = db.scalar(select(User).where(User.id == user_id))
    if user is None or not getattr(user, "is_active", True):
        return False, "Account is no longer available. Please sign in again."

    existing = db.scalar(select(User).where(User.login_subject == subject, User.id != user.id))
    if existing is not None:
        return False, "This Google account is already linked to another account."

    if user.login_subject != subject:
        user.login_subject = subject
        db.add(user)
        db.commit()
        db.refresh(user)
    logger.info("Linked Google account for user_id=%s", user.id)
    return True, ""


@router.get("/api/auth/google/login")
def google_login(
    role: Annotated[str, Query(pattern="^(student|employer)$")] = "student",
):
    """
    Redirects the user to Google's OAuth2 authorization URL.
    """
    import urllib.parse

    # Check if Google Client ID is configured
    if not settings.GOOGLE_CLIENT_ID or not settings.GOOGLE_CLIENT_SECRET:
        raise HTTPException(
            status_code=status.HTTP_501_NOT_IMPLEMENTED,
            detail="Google OAuth is not configured on this server.",
        )

    # State parameter preserves the user's role choice with HMAC-signed,
    # timestamped CSRF protection (10-min expiry). The role is derived
    # server-side on callback — never client-asserted. The nonce is also set
    # as an HttpOnly cookie so the callback can prove the flow started in this
    # browser, which a bare state in the URL cannot.
    nonce = secrets.token_hex(16)
    state_payload = sign_oauth_state(role, nonce)

    # Construct google redirect callback URL
    redirect_uri = f"{settings.BACKEND_URL}/api/auth/google/callback"

    # Google OAuth2 Authorization URL
    google_auth_url = "https://accounts.google.com/o/oauth2/v2/auth"
    params = {
        "client_id": settings.GOOGLE_CLIENT_ID,
        "redirect_uri": redirect_uri,
        "response_type": "code",
        "scope": "openid email profile",
        "state": state_payload,
        "access_type": "online",
        "prompt": "consent",
    }

    auth_uri = f"{google_auth_url}?{urllib.parse.urlencode(params)}"

    response = RedirectResponse(url=auth_uri)
    response.set_cookie(
        key=OAUTH_STATE_COOKIE,
        value=nonce,
        max_age=OAUTH_STATE_TTL_SECONDS,
        path=OAUTH_STATE_COOKIE_PATH,
        httponly=True,
        samesite="lax",
        secure=settings.BACKEND_URL.startswith("https://"),
    )
    # The exchange code returned to /login is only half a credential. This
    # second cookie, issued at the same time and never placed in a URL, is the
    # other half: /exchange refuses a code without the matching browser cookie.
    response.set_cookie(
        key=OAUTH_EXCHANGE_COOKIE,
        value=secrets.token_urlsafe(32),
        max_age=OAUTH_EXCHANGE_TTL_SECONDS,
        path=OAUTH_STATE_COOKIE_PATH,
        httponly=True,
        **_exchange_cookie_security(),
    )
    return response


class LoginMethodMismatch(Exception):
    """The address belongs to an account that signs in a different way."""


def _resolve_oauth_user(db, *, email, subject, name, role, provider):
    """Find or create the account behind a verified third-party identity.

    An account is only usable through the method it was created with. If the
    address already belongs to a password account — or to another provider
    identity — the login is refused and the caller asks the user to sign in
    the way they originally did, instead of silently linking the accounts.

    Matching order: provider subject first (stable across an email change at
    the provider), then the email address.
    """
    from ...auth import OAUTH_PASSWORD_SENTINEL, has_password
    from ...db import Employer, User

    user = None
    if subject:
        user = db.scalars(select(User).where(User.login_subject == subject)).first()
    if user is None:
        user = db.scalars(select(User).where(User.email == email)).first()

    if user is None:
        user = User(
            email=email,
            password_hash=OAUTH_PASSWORD_SENTINEL,
            name=name,
            role=role,
            is_active=True,
            is_verified=True,
            verification_token=None,
            verification_token_created_at=utcnow(),
            login_method=provider,
            login_subject=subject,
        )
        db.add(user)
        db.commit()
        db.refresh(user)

        if role == "employer":
            db.add(Employer(user_id=user.id, company_name=name, is_verified=False))
            db.commit()

        logger.info("Registered new %s OAuth user: %s with role: %s", provider, email, role)
        return user

    linked_here = bool(subject) and user.login_subject == subject
    if has_password(user) and not linked_here:
        logger.info("%s sign-in refused for %s: account uses a password", provider, email)
        raise LoginMethodMismatch(provider)
    if user.login_subject and subject and user.login_subject != subject:
        logger.info("%s sign-in refused for %s: linked to another identity", provider, email)
        raise LoginMethodMismatch(provider)

    changed = False
    if subject and not user.login_subject:
        user.login_subject = subject
        changed = True
    if not getattr(user, "is_verified", False):
        user.is_verified = True
        changed = True
    if changed:
        db.add(user)
        db.commit()
        db.refresh(user)

    logger.info("Logged in existing %s OAuth user: %s", provider, email)
    return user


@router.get("/api/auth/google/callback")
async def google_callback(
    request: Request,
    code: Annotated[str, Query()],
    db: Annotated[Session, Depends(get_db)],
    state: Annotated[str | None, Query()] = None,
):
    """
    Callback URI where Google redirects the user.
    """
    import httpx

    # The callback only proceeds for a state that is signed, unexpired, and
    # bound to this browser by the nonce cookie set at /google/login or
    # /google/link/start. A missing, unknown or mismatched state is refused
    # before any token exchange — otherwise an attacker who obtained a state
    # could mint a login exchange code or link their Google account (CSRF).
    cookie_nonce = request.cookies.get(OAUTH_STATE_COOKIE)
    if not state or not cookie_nonce:
        logger.warning("Rejecting Google OAuth callback without a state or state cookie")
        return _oauth_state_refusal()

    link_user_id: int | None = None
    role = "student"
    try:
        if state.startswith("link:"):
            link_user_id, state_nonce = _parse_oauth_link_state(state)
        else:
            role, state_nonce = _parse_oauth_state(state)
    except ValueError as exc:
        logger.warning("Rejecting Google OAuth callback with invalid state: %s", exc)
        return _oauth_state_refusal()
    if not hmac.compare_digest(state_nonce.encode("utf-8"), cookie_nonce.encode("utf-8")):
        logger.warning("Rejecting Google OAuth callback with state/cookie mismatch")
        return _oauth_state_refusal()

    is_link_flow = link_user_id is not None

    def _error_redirect(code: str, message: str) -> RedirectResponse:
        if is_link_flow:
            return _callback_redirect(_link_error_url(message))
        return _callback_redirect(_login_error_url(code, message))

    # Check if Google Client ID is configured
    if not settings.GOOGLE_CLIENT_ID or not settings.GOOGLE_CLIENT_SECRET:
        return _error_redirect(
            "oauth_not_configured", "Google OAuth is not configured on this server."
        )

    # Redirect URI must match the one sent in login request exactly
    redirect_uri = f"{settings.BACKEND_URL}/api/auth/google/callback"

    token_url = "https://oauth2.googleapis.com/token"
    token_data = {
        "code": code,
        "client_id": settings.GOOGLE_CLIENT_ID,
        "client_secret": settings.GOOGLE_CLIENT_SECRET,
        "redirect_uri": redirect_uri,
        "grant_type": "authorization_code",
    }

    try:
        async with httpx.AsyncClient() as client:
            # Exchange authorization code for tokens
            token_response = await client.post(token_url, data=token_data, timeout=10.0)
            if token_response.status_code != 200:
                # Provider bodies can contain tokens; log only the status code.
                logger.error(
                    "Google OAuth token exchange failed (status %s)",
                    token_response.status_code,
                )
                return _error_redirect(
                    "oauth_exchange_failed", "Failed to retrieve access token from Google."
                )

            tokens = token_response.json()
            access_token = tokens.get("access_token")

            # Fetch user details from Google userinfo API
            userinfo_url = "https://www.googleapis.com/oauth2/v3/userinfo"
            headers = {"Authorization": f"Bearer {access_token}"}
            userinfo_response = await client.get(userinfo_url, headers=headers, timeout=10.0)
            if userinfo_response.status_code != 200:
                logger.error(
                    "Google Userinfo API failed (status %s)",
                    userinfo_response.status_code,
                )
                return _error_redirect(
                    "oauth_userinfo_failed", "Failed to fetch user details from Google."
                )

            user_info = userinfo_response.json()

            if is_link_flow:
                subject = user_info.get("sub")
                if not subject:
                    return _callback_redirect(
                        _link_error_url("Could not verify your Google account identity.")
                    )
                linked, error_msg = await asyncio.to_thread(
                    _link_google_subject,
                    db,
                    user_id=link_user_id,
                    subject=subject,
                )
                if not linked:
                    return _callback_redirect(_link_error_url(error_msg))
                return _callback_redirect(
                    f"{settings.FRONTEND_URL}/student/profile?google_linked=1#security"
                )

            email = user_info.get("email")
            # Check the required claim before deriving the display name from it:
            # email.split() on None raised here and turned this refusal into a 500.
            if not email:
                return _error_redirect("oauth_no_email", "Google account email is required.")

            if user_info.get("email_verified") is not True:
                logger.warning("Rejecting Google OAuth callback: email is not verified by provider")
                error_url = _login_error_url(
                    "oauth_email_unverified",
                    "Your Google account email must be verified to sign in.",
                )
                return _callback_redirect(error_url)

            name = user_info.get("name") or user_info.get("given_name") or email.split("@")[0]

            email = email.lower().strip()

            # Identity resolution lives in one helper so every provider
            # (google today, github/apple later) follows the same rules.
            try:
                user = await asyncio.to_thread(
                    _resolve_oauth_user,
                    db,
                    email=email,
                    subject=user_info.get("sub"),
                    name=name,
                    role=role,
                    provider="google",
                )
            except LoginMethodMismatch:
                from ...auth import LOGIN_METHOD_MISMATCH_MESSAGE

                return _error_redirect("login_method_mismatch", LOGIN_METHOD_MISMATCH_MESSAGE)

            # No long-lived JWT is ever placed in the URL. Instead, mint a
            # short-lived (10-min) single-use exchange code, bound to the
            # browser's HttpOnly cookie; the SPA redeems it via POST
            # /api/auth/google/exchange (token returned in the body).
            binding = request.cookies.get(OAUTH_EXCHANGE_COOKIE)
            if not binding:
                binding = secrets.token_urlsafe(32)
            exchange_code = _mint_oauth_exchange(user.id, binding)
            redirect_url = f"{settings.FRONTEND_URL}/login?exchange={exchange_code}"
            return _callback_redirect(redirect_url, exchange_binding=binding)

    except Exception as exc:
        # Never put provider/exception text in a URL or a log line: both are
        # observable by the browser and by anyone holding the redirect link.
        logger.error("Google OAuth callback processing failed: %s", type(exc).__name__)
        return _error_redirect("oauth_callback_failed", OAUTH_CALLBACK_FAILURE)


@router.post("/api/auth/google/exchange")
def google_exchange(
    request: Request,
    code: Annotated[str, Body(embed=True)],
    db: Annotated[Session, Depends(get_db)],
):
    """Redeem a single-use OAuth exchange code for a session JWT (POST body).

    The JWT is returned in the response body — never in a URL — closing the
    token-in-query leak. Codes expire after 10 minutes and are consumed on
    first use (replay returns 400). A code alone is not enough: the HttpOnly
    exchange cookie issued at /google/login must be present and match, so a
    third party who only saw ?exchange= in a URL cannot mint a session.
    """
    from ...db import User

    try:
        rate_limit(request, max_requests=10, window=60)
    except HTTPException:
        raise

    binding = request.cookies.get(OAUTH_EXCHANGE_COOKIE)
    if not binding:
        refuse_login(
            "oauth_exchange_failed", "Invalid or expired exchange code. Please sign in again."
        )

    try:
        user_id = _redeem_oauth_exchange(code, binding)
    except ValueError:
        refuse_login(
            "oauth_exchange_failed", "Invalid or expired exchange code. Please sign in again."
        )

    user = db.scalars(select(User).where(User.id == user_id)).first()
    if user is None or not getattr(user, "is_active", True):
        refuse_login(
            "oauth_account_unavailable",
            "Account is no longer available. Please sign in again.",
        )

    access_token = create_access_token(data={"sub": str(user.id), "role": user.role})
    response = JSONResponse(
        {
            "access_token": access_token,
            "token_type": "bearer",
            "user": {
                "id": user.id,
                "email": user.email,
                "name": user.name,
                "role": user.role,
            },
        }
    )
    # Rotate on use: the cookie half of the credential cannot be replayed with
    # another code from the same flow (and is gone from the browser immediately).
    security = _exchange_cookie_security()
    response.delete_cookie(
        OAUTH_EXCHANGE_COOKIE,
        path=OAUTH_STATE_COOKIE_PATH,
        secure=security["secure"],
        samesite=security["samesite"],
    )
    return response


@router.post("/api/auth/google/link/start")
def google_link_start(
    request: Request,
    current_user: Annotated[User, Depends(get_current_user)],
):
    """Start an authenticated Google account-linking OAuth flow.

    Mints an HMAC-signed link state bound to the browser via ``OAUTH_STATE_COOKIE``
    and returns the Google authorization URL so the SPA can redirect the user.
    """
    import urllib.parse

    rate_limit(request, max_requests=10, window=300)

    if not settings.GOOGLE_CLIENT_ID or not settings.GOOGLE_CLIENT_SECRET:
        raise HTTPException(
            status_code=status.HTTP_501_NOT_IMPLEMENTED,
            detail="Google OAuth is not configured on this server.",
        )

    nonce = secrets.token_hex(16)
    state_payload = sign_oauth_link_state(current_user.id, nonce)
    redirect_uri = f"{settings.BACKEND_URL}/api/auth/google/callback"

    params = {
        "client_id": settings.GOOGLE_CLIENT_ID,
        "redirect_uri": redirect_uri,
        "response_type": "code",
        "scope": "openid email profile",
        "state": state_payload,
        "access_type": "online",
        "prompt": "consent",
    }
    auth_uri = f"https://accounts.google.com/o/oauth2/v2/auth?{urllib.parse.urlencode(params)}"

    response = JSONResponse({"auth_url": auth_uri})
    response.set_cookie(
        key=OAUTH_STATE_COOKIE,
        value=nonce,
        max_age=OAUTH_STATE_TTL_SECONDS,
        path=OAUTH_STATE_COOKIE_PATH,
        httponly=True,
        **_exchange_cookie_security(),
    )
    return response


@router.delete("/api/auth/google/link")
def google_unlink(
    request: Request,
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(get_current_user)],
):
    """Unlink Google sign-in from the current account.

    Refuses with 400 when the account has no password set so the user cannot
    lock themselves out of their own account.
    """
    rate_limit(request, max_requests=10, window=300)

    user = get_user_or_404(db, current_user.id)
    if not has_password(user):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Set a password first before unlinking Google.",
        )

    if getattr(user, "login_subject", None) is not None:
        user.login_subject = None
    user.login_method = "password"
    db.commit()

    return {
        "status": "success",
        "message": "Google account unlinked.",
        "google_linked": False,
    }
