"""Avatar delivery.

Avatars are served from the API rather than from the bucket URL, because the
storage bucket also holds resumes and must stay private. The route resolves the
stored object key, streams the bytes, and answers with a generated placeholder
when the object is missing — a broken image is never the user's problem.

Stored values may be legacy absolute URLs (``https://storage.googleapis.com/…``
or a retired S3 host); only the part from ``avatars/`` onwards is used, so a
bucket migration can never break an existing row.
"""

import mimetypes
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Response
from fastapi.responses import RedirectResponse
from sqlalchemy.orm import Session

from ..api_deps import get_db
from ..auth import get_current_user
from ..config import settings
from ..core.storage import get_storage_client
from ..db import User

router = APIRouter(tags=["media"])


def avatar_public_url(user_id: int) -> str:
    """Absolute URL the SPA can put straight into an <img> tag."""
    base = (settings.BACKEND_URL or "").rstrip("/")
    return f"{base}/api/media/avatar/{user_id}"


_AVATAR_MARKER = "avatars/"
_DEFAULT_COLOURS = (
    "#4f46e5", "#0ea5e9", "#10b981", "#f59e0b", "#ef4444",
    "#8b5cf6", "#14b8a6", "#f472b6",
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
    return value


def _initials(user: User) -> str:
    name = (getattr(user, "name", None) or (user.email or "").split("@")[0] or "?").strip()
    parts = [p for p in name.replace("_", " ").replace(".", " ").split() if p]
    if not parts:
        return "?"
    if len(parts) == 1:
        return parts[0][:2].upper()
    return (parts[0][0] + parts[-1][0]).upper()


def _placeholder_svg(user: User) -> bytes:
    colour = _DEFAULT_COLOURS[user.id % len(_DEFAULT_COLOURS)]
    initials = _initials(user)
    svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160" viewBox="0 0 160 160">'
        f'<rect width="160" height="160" rx="80" fill="{colour}"/>'
        '<text x="80" y="80" dy="0.35em" text-anchor="middle" '
        'font-family="system-ui, -apple-system, Segoe UI, Roboto, sans-serif" '
        f'font-size="64" font-weight="600" fill="#ffffff">{initials}</text>'
        "</svg>"
    )
    return svg.encode("utf-8")


@router.get("/api/media/avatar/{user_id}")
def get_avatar(
    user_id: int,
    db: Session = Depends(get_db),
    current_user=Depends(get_current_user),
):
    """Stream a user's avatar (auth required; the bucket stays private)."""
    user = db.query(User).filter(User.id == user_id).first()
    if user is None:
        raise HTTPException(status_code=404, detail="User not found")

    key = (
        avatar_object_key(user.profile_picture_url, user.id)
        or avatar_key(user.id, "me.jpg")
    )
    # Prefer a short-lived signed URL: the browser fetches straight from the
    # bucket, so no image bytes pass through the API. Falls back to streaming
    # when signing is not permitted (no SignBlob role) or the backend is local.
    try:
        signed = get_storage_client().signed_url(key, expires_in=900)
    except Exception:
        signed = None
    if signed:
        return RedirectResponse(url=signed, status_code=302, headers={"Cache-Control": "private, max-age=600"})

    data: Optional[bytes] = None
    try:
        data = get_storage_client().read_bytes(key)
    except Exception:
        data = None

    if not data:
        return Response(
            content=_placeholder_svg(user),
            media_type="image/svg+xml",
            headers={"Cache-Control": "public, max-age=60"},
        )

    media_type = mimetypes.guess_type(key)[0] or "image/jpeg"
    return Response(
        content=data,
        media_type=media_type,
        headers={"Cache-Control": "private, max-age=300"},
    )
