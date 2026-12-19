"""One session and one ``SELECT users`` per authenticated request.

``get_current_user`` used to open its own ``SessionLocal`` and query ``users`` on it,
on top of the request's ``Depends(get_db)`` session: two sessions, two pool check-outs
and a second copy of the row on every authenticated request, even on routes that take
no ``db``. These tests drive the real dependency — ``get_current_user`` is not
overridden — against a private in-memory engine and count what it costs:

* one request session, one ``SELECT users``, issued on that session (the application's
  ``SessionLocal`` is wrapped, so a second session would be recorded, and it would not
  see this fixture's rows anyway);
* the session is released before the dependency returns, so an SSE route that takes no
  ``db`` (hint/feedback/skill-gap) cannot pin the pooled connection for the stream;
* the 401/403 answers are unchanged: invalid token, unknown user, deactivated account
  and a token revoked by a later password change.

``/api/auth/me`` is the route under test because it is the smallest authenticated GET:
it declares no ``db`` parameter, so every session and statement below belongs to the
auth dependency.
"""

from __future__ import annotations

import asyncio
import datetime
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event, inspect, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

import app.db as app_db  # noqa: E402
from app.api_deps import get_db  # noqa: E402
from app.auth import create_access_token, get_current_user  # noqa: E402
from app.config import settings  # noqa: E402
from app.core.time import utcnow  # noqa: E402
from app.db import Base, User  # noqa: E402
from app.main import app  # noqa: E402

USER_ID = 7
EMAIL = "session@example.com"
SECRET = "test_secret_key_at_least_32_characters_long_for_signing_jwt"

engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


def _token(user_id: int = USER_ID) -> str:
    return create_access_token({"sub": str(user_id)})


def _bearer(token: str) -> dict:
    return {"Authorization": f"Bearer {token}"}


@pytest.fixture()
def env(monkeypatch):
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()
    db.add(
        User(
            id=USER_ID,
            email=EMAIL,
            password_hash="x",
            role="student",
            name="Session Student",
            is_active=True,
            is_verified=True,
        )
    )
    db.commit()

    monkeypatch.setattr(settings, "SECRET_KEY", SECRET)

    # Any session the auth dependency opens on its own is recorded. Post-fix the list
    # stays empty; pre-fix it held the standalone session.
    standalone_sessions: list[int] = []
    real_session_local = app_db.SessionLocal

    def counting_session_local(*args, **kwargs):
        standalone_sessions.append(1)
        return real_session_local(*args, **kwargs)

    monkeypatch.setattr(app_db, "SessionLocal", counting_session_local)

    statements: list[str] = []

    def _record(conn, cursor, statement, parameters, context, executemany):
        statements.append(statement)

    event.listen(engine, "before_cursor_execute", _record)

    request_sessions: list[int] = []

    def override_db():
        request_sessions.append(1)
        try:
            yield db
        finally:
            pass

    app.dependency_overrides[get_db] = override_db
    client = TestClient(app)
    try:
        yield {
            "client": client,
            "db": db,
            "statements": statements,
            "standalone_sessions": standalone_sessions,
            "request_sessions": request_sessions,
        }
    finally:
        app.dependency_overrides.clear()
        event.remove(engine, "before_cursor_execute", _record)
        db.close()
        Base.metadata.drop_all(bind=engine)


def _user_selects(env) -> list[str]:
    return [statement for statement in env["statements"] if "FROM users" in statement]


def test_an_authenticated_get_uses_one_request_session_and_one_user_select(env):
    response = env["client"].get("/api/auth/me", headers=_bearer(_token()))

    assert response.status_code == 200, response.text
    assert response.json()["email"] == EMAIL
    assert len(env["request_sessions"]) == 1, "the route must resolve exactly one session"
    assert len(_user_selects(env)) == 1, "the user row must be read once, not twice"
    assert env["standalone_sessions"] == [], (
        "the auth dependency opened a second SessionLocal on top of the request session"
    )


def test_the_auth_lookup_releases_the_request_session_before_returning(env):
    """An SSE route takes no ``db``: a session held by auth would pin the stream."""
    from starlette.requests import Request

    request = Request(
        {
            "type": "http",
            "method": "GET",
            "path": "/api/auth/me",
            "headers": [],
            "client": ("testclient", 1),
            "scheme": "http",
            "server": ("testserver", 80),
            "query_string": b"",
            "root_path": "",
        }
    )
    user = asyncio.run(get_current_user(request=request, token=_token(), db=env["db"]))

    assert user.email == EMAIL
    assert env["db"].in_transaction() is False, "the auth read left a transaction open"
    assert inspect(user).detached is True, (
        "the caller still gets the detached user object this dependency always returned"
    )


def test_an_invalid_token_is_rejected_with_401(env):
    response = env["client"].get("/api/auth/me", headers={"Authorization": "Bearer not-a-jwt"})

    assert response.status_code == 401
    assert response.json()["detail"] == "Could not validate credentials"
    assert _user_selects(env) == [], "an unreadable token must not reach the database"


def test_an_unknown_user_is_rejected_with_401(env):
    response = env["client"].get("/api/auth/me", headers=_bearer(_token(USER_ID + 999)))

    assert response.status_code == 401
    assert response.json()["detail"] == "User not found"


def test_a_deactivated_account_is_rejected_with_403(env):
    user = env["db"].scalars(select(User).where(User.id == USER_ID)).one()
    user.is_active = False
    env["db"].commit()

    response = env["client"].get("/api/auth/me", headers=_bearer(_token()))

    assert response.status_code == 403
    assert response.json()["detail"] == "Account is deactivated"


def test_a_token_revoked_by_a_later_password_change_is_rejected_with_401(env):
    """The token is minted first, then the credential change lands after it."""
    token = _token()
    user = env["db"].scalars(select(User).where(User.id == USER_ID)).one()
    user.password_changed_at = utcnow() + datetime.timedelta(seconds=5)
    env["db"].commit()

    response = env["client"].get("/api/auth/me", headers=_bearer(token))

    assert response.status_code == 401
    assert response.json()["detail"] == (
        "Session expired due to a password change. Please log in again."
    )
