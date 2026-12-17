"""Avatar delivery.

Avatars are served from the API rather than from the bucket URL, because the
storage bucket also holds resumes and must stay private. The route resolves the
stored object key, streams the bytes, and answers with a generated placeholder
when the object is missing — a broken image is never the user's problem.

The route is public: the SPA puts its URL straight into an ``<img>`` tag, which
cannot send a bearer header. Only ``avatars/<user_id>/…`` keys resolve here;
every other storage read stays authenticated.

Stored values may be legacy absolute URLs (``https://storage.googleapis.com/…``
or a retired S3 host); only the part from ``avatars/`` onwards is used, so a
bucket migration can never break an existing row.
"""

import hashlib
import hmac
from pathlib import Path
from typing import Annotated
from xml.sax.saxutils import escape

from fastapi import APIRouter, Depends, Response
from fastapi.responses import RedirectResponse
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..api_deps import get_db
from ..config import settings
from ..core.storage import get_storage_client
from ..db import User

router = APIRouter(tags=["media"])


def _avatar_signature(user_id: int) -> str:
    """Compute a per-user HMAC-SHA256 token bound to ``user_id``."""
    from ..auth import _active_secret_key

    key = _active_secret_key().encode("utf-8")
    return hmac.new(key, f"avatar:{user_id}".encode(), hashlib.sha256).hexdigest()


def _verify_avatar_signature(user_id: int, sig: str | None) -> bool:
    """Constant-time verification of the ``sig`` query parameter."""
    if not sig:
        return False
    expected = _avatar_signature(user_id)
    return hmac.compare_digest(expected, sig)


def avatar_public_url(user_id: int) -> str:
    """Absolute HMAC-signed URL the SPA can put straight into an <img> tag."""
    base = (settings.BACKEND_URL or "").rstrip("/")
    sig = _avatar_signature(user_id)
    return f"{base}/api/media/avatar/{user_id}?sig={sig}"


# The upload gate accepts these types. The same allowlist is applied on the read
# side because a legacy row (or a direct bucket write) may point at any object.
_AVATAR_SUFFIXES = {".jpg", ".jpeg", ".png", ".webp", ".gif"}
_AVATAR_MEDIA_TYPES = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
    ".gif": "image/gif",
}
_DEFAULT_COLOURS = (
    "#4f46e5",
    "#0ea5e9",
    "#10b981",
    "#f59e0b",
    "#ef4444",
    "#8b5cf6",
    "#14b8a6",
    "#f472b6",
)


def avatar_key(user_id: int, filename: str) -> str:
    """Object key for a newly uploaded avatar — one scheme for every backend."""
    return f"avatars/{user_id}/{filename}"


def avatar_object_key(stored: str, user_id: int) -> str:
    """Resolve a stored ``profile_picture_url`` to this user's avatar object key.

    Rows may hold a bare key (``avatars/7/me.jpg``) or a legacy absolute URL
    (``https://storage.googleapis.com/…/avatars/7/me.jpg``, a retired S3 host, or
    ``/static/avatars/7/me.jpg``); only the part from ``avatars/`` onwards is used.
    Returns "" when the value names no avatar under this user, so callers fall back
    to :func:`avatar_key` or skip the delete instead of acting on a guess.
    """
    value = (stored or "").strip()
    if not value:
        return ""
    if "/avatars/" in value:
        value = "avatars/" + value.split("/avatars/", 1)[1]
    value = value.strip("/")
    if not value.startswith(f"avatars/{user_id}/"):
        return ""
    if Path(value).suffix.lower() not in _AVATAR_SUFFIXES:
        return ""
    return value


def _initials(user: User) -> str:
    name = (getattr(user, "name", None) or (user.email or "").split("@")[0] or "?").strip()
    parts = [p for p in name.replace("_", " ").replace(".", " ").split() if p]
    if not parts:
        return "?"
    if len(parts) == 1:
        return parts[0][:2].upper()
    return (parts[0][0] + parts[-1][0]).upper()


def _placeholder_svg_for(user_id: int, initials: str) -> bytes:
    colour = _DEFAULT_COLOURS[user_id % len(_DEFAULT_COLOURS)]
    # A display name is user-controlled and lands inside XML text. Escape it: a
    # name containing '<' or '&' must not turn the placeholder into invalid SVG.
    initials = escape(initials)
    svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160" viewBox="0 0 160 160">'
        f'<rect width="160" height="160" rx="80" fill="{colour}"/>'
        '<text x="80" y="80" dy="0.35em" text-anchor="middle" '
        'font-family="system-ui, -apple-system, Segoe UI, Roboto, sans-serif" '
        f'font-size="64" font-weight="600" fill="#ffffff">{initials}</text>'
        "</svg>"
    )
    return svg.encode("utf-8")


def _placeholder_svg(user: User) -> bytes:
    return _placeholder_svg_for(user.id, _initials(user))


def _neutral_placeholder_svg() -> bytes:
    """Placeholder for an unknown id, so this public route cannot enumerate users.

    A 404 for unknown ids and a 200 SVG for known users with no avatar turned the
    endpoint into an existence oracle. Both cases now answer the same shape.
    """
    return _placeholder_svg_for(0, "?")


def _neutral_placeholder_response() -> Response:
    return Response(
        content=_neutral_placeholder_svg(),
        media_type="image/svg+xml",
        headers={
            "Cache-Control": "public, max-age=60",
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.get("/api/media/avatar/{user_id}")
def get_avatar(
    user_id: int,
    db: Annotated[Session, Depends(get_db)],
    sig: str | None = None,
):
    """Stream a user's avatar (HMAC-gated; only this user's avatar key is reachable)."""
    if not _verify_avatar_signature(user_id, sig):
        return _neutral_placeholder_response()

    user = db.scalars(select(User).where(User.id == user_id)).first()
    if user is None:
        return _neutral_placeholder_response()

    key = avatar_object_key(user.profile_picture_url, user.id) or avatar_key(user.id, "me.jpg")
    # Prefer a short-lived signed URL: the browser fetches straight from the
    # bucket, so no image bytes pass through the API. Falls back to streaming
    # when signing is not permitted (no SignBlob role) or the backend is local.
    try:
        signed = get_storage_client().signed_url(key, expires_in=900)
    except Exception:
        signed = None
    if signed:
        return RedirectResponse(
            url=signed,
            status_code=302,
            headers={
                "Cache-Control": "private, max-age=600",
                "X-Content-Type-Options": "nosniff",
            },
        )

    data: bytes | None = None
    try:
        data = get_storage_client().read_bytes(key)
    except Exception:
        data = None

    if not data:
        return Response(
            content=_placeholder_svg(user),
            media_type="image/svg+xml",
            headers={
                "Cache-Control": "public, max-age=60",
                "X-Content-Type-Options": "nosniff",
            },
        )

    media_type = _AVATAR_MEDIA_TYPES.get(Path(key).suffix.lower(), "")
    if not media_type:
        # A legacy row or direct bucket write bypassed the upload gate; serve the
        # generated placeholder rather than an unexpected (possibly active) type.
        return Response(
            content=_placeholder_svg(user),
            media_type="image/svg+xml",
            headers={
                "Cache-Control": "public, max-age=60",
                "X-Content-Type-Options": "nosniff",
            },
        )
    return Response(
        content=data,
        media_type=media_type,
        headers={
            "Cache-Control": "public, max-age=300",
            "X-Content-Type-Options": "nosniff",
        },
    )
