"""Login and OAuth refusals: one status per machine-readable code.

Every auth refusal answers ``{"detail": <prose>, "code": <stable token>}`` (or, for the OAuth
redirects, ``?error=<prose>&code=<token>``), so a client branches on the code instead of
matching English text. The status is derived from the code here, in one table, so the pair
cannot drift:

* 401 — not authenticated (bad credentials, unknown email, unusable account)
* 403 — authenticated but refused (deactivated, unverified address)
* 400 — the request cannot be a credential check at all (provider-created account,
  expired exchange code)
* 429 — too many failed attempts (temporary lockout)

Shared by ``routers/auth/session.py`` (password login) and ``routers/auth/oauth.py``
(Google callback/exchange); keep the codes stable — the frontend switches on them.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import NoReturn

from fastapi import HTTPException, Request, status
from fastapi.responses import JSONResponse, Response
from fastapi.routing import APIRoute

LOGIN_REFUSAL_STATUS: dict[str, int] = {
    # Password login
    "invalid_credentials": status.HTTP_401_UNAUTHORIZED,
    "login_locked": status.HTTP_429_TOO_MANY_REQUESTS,
    "login_method_mismatch": status.HTTP_400_BAD_REQUEST,
    "account_deactivated": status.HTTP_403_FORBIDDEN,
    "email_not_verified": status.HTTP_403_FORBIDDEN,
    # OAuth callback / exchange
    "oauth_invalid_state": status.HTTP_400_BAD_REQUEST,
    "oauth_not_configured": status.HTTP_400_BAD_REQUEST,
    "oauth_exchange_failed": status.HTTP_400_BAD_REQUEST,
    "oauth_account_unavailable": status.HTTP_401_UNAUTHORIZED,
    "oauth_no_email": status.HTTP_400_BAD_REQUEST,
    "oauth_email_unverified": status.HTTP_403_FORBIDDEN,
    "oauth_userinfo_failed": status.HTTP_400_BAD_REQUEST,
    "oauth_callback_failed": status.HTTP_400_BAD_REQUEST,
}


class LoginRefusal(HTTPException):
    """An ``HTTPException`` that also carries a stable machine-readable code."""

    def __init__(self, status_code: int, *, detail: str, code: str) -> None:
        super().__init__(status_code=status_code, detail=detail)
        self.code = code


def refuse_login(code: str, detail: str) -> NoReturn:
    """Raise the single refusal exception for ``code`` (prose unchanged)."""
    try:
        status_code = LOGIN_REFUSAL_STATUS[code]
    except KeyError:  # pragma: no cover - programming error, not a request path
        raise ValueError(f"Unknown login refusal code: {code!r}") from None
    raise LoginRefusal(status_code, detail=detail, code=code)


class CodedRefusalRoute(APIRoute):
    """Render a ``LoginRefusal`` as ``{"detail": ..., "code": ...}``.

    FastAPI's default handler only serialises ``detail``. Keeping the extra field on the
    route handler means every refusal branch goes through ``refuse_login`` and no client has
    to parse the English prose.
    """

    def get_route_handler(self) -> Callable[[Request], Awaitable[Response]]:
        original = super().get_route_handler()

        async def coded_route_handler(request: Request) -> Response:
            try:
                return await original(request)
            except LoginRefusal as exc:
                return JSONResponse(
                    {"detail": exc.detail, "code": exc.code},
                    status_code=exc.status_code,
                    headers=exc.headers,
                )

        return coded_route_handler
