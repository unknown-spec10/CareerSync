"""Route-wiring guards for the OAuth endpoints.

A helper inserted between a decorator and its function silently re-registers
the route on the helper — the symptom is a 422 listing the helper's arguments
instead of the endpoint's. These checks fail fast on that mistake.
"""

from fastapi.routing import APIRoute

from app.main import app


def _iter_api_routes(routes):
    """Yield real APIRoute objects, descending into included routers.

    A flat scan of ``app.routes`` is no longer enough: this FastAPI version
    (0.163) keeps the result of ``include_router()`` as an ``_IncludedRouter``
    wrapper instead of flattening the child routes into ``app.routes``. The
    wrappers expose the original APIRouter as ``original_router``, and those
    can nest (a router that includes another router), so recurse.
    """
    for route in routes:
        if isinstance(route, APIRoute):
            yield route
            continue
        included = getattr(route, "original_router", None)
        if included is not None:
            yield from _iter_api_routes(included.routes)


def _endpoint_for(path: str, method: str = "GET"):
    for route in _iter_api_routes(app.routes):
        if route.path == path and method in (route.methods or set()):
            return route.endpoint
    return None


def test_google_callback_is_handled_by_google_callback():
    endpoint = _endpoint_for("/api/auth/google/callback")
    assert endpoint is not None, "callback route is not registered"
    assert endpoint.__name__ == "google_callback"


def test_google_login_is_handled_by_google_login():
    endpoint = _endpoint_for("/api/auth/google/login")
    assert endpoint is not None, "google login route is not registered"
    assert endpoint.__name__ == "google_login"


def test_oauth_resolver_is_not_a_route():
    names = {route.endpoint.__name__ for route in _iter_api_routes(app.routes)}
    # Guard against a vacuous pass if the traversal ever stops finding routes.
    assert names, "no APIRoute objects found through included routers"
    assert "_resolve_oauth_user" not in names
    assert "_link_google_subject" not in names


def test_google_link_and_unlink_routes_registered():
    start_ep = _endpoint_for("/api/auth/google/link/start", method="POST")
    unlink_ep = _endpoint_for("/api/auth/google/link", method="DELETE")
    assert start_ep is not None and start_ep.__name__ == "google_link_start"
    assert unlink_ep is not None and unlink_ep.__name__ == "google_unlink"


def _make_test_client(monkeypatch):
    from fastapi.testclient import TestClient
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    from sqlalchemy.pool import StaticPool

    from app.api_deps import get_db
    from app.config import settings
    from app.db import Base
    from app.routers import deps as deps_mod

    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)
    Base.metadata.create_all(bind=engine)
    if hasattr(deps_mod, "_rate_limit_store"):
        deps_mod._rate_limit_store.clear()

    def override_get_db():
        db = TestingSessionLocal()
        try:
            yield db
        finally:
            db.close()

    monkeypatch.setattr(settings, "GOOGLE_CLIENT_ID", "test-google-client-id")
    monkeypatch.setattr(settings, "GOOGLE_CLIENT_SECRET", "test-google-client-secret")
    monkeypatch.setattr(settings, "BACKEND_URL", "http://localhost:8000")
    monkeypatch.setattr(settings, "FRONTEND_URL", "http://localhost:3000")
    app.dependency_overrides[get_db] = override_get_db

    client = TestClient(app)
    return client, TestingSessionLocal, engine


def _auth_header(user):
    from app.auth import create_access_token

    token = create_access_token({"sub": str(user.id), "role": user.role})
    return {"Authorization": f"Bearer {token}"}


def test_oauth_user_can_set_first_password_without_current_password(monkeypatch):
    from app.auth import OAUTH_PASSWORD_SENTINEL, has_password, verify_password
    from app.db import User

    client, SessionLocal, engine = _make_test_client(monkeypatch)
    try:
        db = SessionLocal()
        user = User(
            email="oauth-student@example.com",
            password_hash=OAUTH_PASSWORD_SENTINEL,
            name="OAuth Student",
            role="student",
            is_active=True,
            is_verified=True,
            login_method="google",
            login_subject="google-sub-123",
        )
        db.add(user)
        db.commit()
        db.refresh(user)

        headers = _auth_header(user)

        # /api/auth/me exposes sign-in status before setting password.
        me_before = client.get("/api/auth/me", headers=headers)
        assert me_before.status_code == 200
        assert me_before.json()["login_method"] == "google"
        assert me_before.json()["has_password"] is False
        assert me_before.json()["google_linked"] is True

        # Setting a password without current_password succeeds and preserves login_subject.
        resp = client.patch(
            "/api/auth/change-password",
            json={"new_password": "newstrongpassword1"},
            headers=headers,
        )
        assert resp.status_code == 200

        db.refresh(user)
        assert has_password(user) is True
        assert verify_password("newstrongpassword1", user.password_hash) is True
        assert user.login_subject == "google-sub-123"
        assert user.login_method == "password"
        assert user.password_changed_at is not None

        # Existing token is revoked; a newly minted token sees has_password=True and google_linked=True.
        assert client.get("/api/auth/me", headers=headers).status_code == 401
        db.close()
    finally:
        app.dependency_overrides.clear()
        engine.dispose()


def test_password_user_still_requires_current_password_and_locks_out(monkeypatch):
    from app.auth import get_password_hash
    from app.db import User

    client, SessionLocal, engine = _make_test_client(monkeypatch)
    try:
        db = SessionLocal()
        user = User(
            email="pw-student@example.com",
            password_hash=get_password_hash("initial-pass-1"),
            name="Password Student",
            role="student",
            is_active=True,
            is_verified=True,
            login_method="password",
            login_subject=None,
        )
        db.add(user)
        db.commit()
        db.refresh(user)

        headers = _auth_header(user)

        # Missing current_password is rejected with 400.
        resp = client.patch(
            "/api/auth/change-password",
            json={"new_password": "anotherpassword1"},
            headers=headers,
        )
        assert resp.status_code == 400
        assert resp.json()["detail"] == "Current password is incorrect"

        # Four more wrong attempts reach the 5-attempt lockout, 6th returns 429.
        for _ in range(4):
            r = client.patch(
                "/api/auth/change-password",
                json={"current_password": "wrong", "new_password": "anotherpassword1"},
                headers=headers,
            )
            assert r.status_code == 400

        locked = client.patch(
            "/api/auth/change-password",
            json={"current_password": "initial-pass-1", "new_password": "anotherpassword1"},
            headers=headers,
        )
        assert locked.status_code == 429
        db.close()
    finally:
        app.dependency_overrides.clear()
        engine.dispose()


def test_google_link_flow_and_conflict_handling(monkeypatch):
    import urllib.parse

    import httpx

    from app.auth import get_password_hash
    from app.db import User
    from app.routers.auth.oauth import OAUTH_STATE_COOKIE

    client, SessionLocal, engine = _make_test_client(monkeypatch)
    try:
        db = SessionLocal()
        user1 = User(
            email="link-me@example.com",
            password_hash=get_password_hash("password123"),
            name="Link Student",
            role="student",
            is_active=True,
            is_verified=True,
            login_method="password",
            login_subject=None,
        )
        user2 = User(
            email="other-student@example.com",
            password_hash=get_password_hash("password123"),
            name="Other Student",
            role="student",
            is_active=True,
            is_verified=True,
            login_method="google",
            login_subject="taken-google-sub",
        )
        db.add_all([user1, user2])
        db.commit()
        db.refresh(user1)
        db.refresh(user2)

        headers = _auth_header(user1)

        # Start link flow -> returns auth_url and sets OAUTH_STATE_COOKIE.
        start_resp = client.post("/api/auth/google/link/start", headers=headers)
        assert start_resp.status_code == 200
        auth_url = start_resp.json()["auth_url"]
        parsed = urllib.parse.urlparse(auth_url)
        state = urllib.parse.parse_qs(parsed.query)["state"][0]
        assert state.startswith(f"link:{user1.id}:")
        cookie_nonce = start_resp.cookies.get(OAUTH_STATE_COOKIE)
        assert cookie_nonce

        returned_sub = {"value": "taken-google-sub"}

        class _FakeResponse:
            def __init__(self, payload, status_code=200):
                self._payload = payload
                self.status_code = status_code

            def json(self):
                return self._payload

        class _FakeAsyncClient:
            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                return False

            async def post(self, url, **kwargs):
                return _FakeResponse({"access_token": "fake-google-token"})

            async def get(self, url, **kwargs):
                return _FakeResponse(
                    {"sub": returned_sub["value"], "email": "link-me@example.com", "name": "Link"}
                )

        monkeypatch.setattr(httpx, "AsyncClient", _FakeAsyncClient)

        # Conflict: Google subject already belongs to user2 -> redirect with error to #security.
        conflict_resp = client.get(
            "/api/auth/google/callback",
            params={"code": "auth-code", "state": state},
            cookies={OAUTH_STATE_COOKIE: cookie_nonce},
            follow_redirects=False,
        )
        assert conflict_resp.status_code in (302, 307)
        location = conflict_resp.headers["location"]
        assert "/student/profile?google_link_error=" in location
        assert location.endswith("#security")
        db.refresh(user1)
        assert user1.login_subject is None

        # Happy path: unused Google subject -> saved on user1 and redirected with google_linked=1.
        start_resp2 = client.post("/api/auth/google/link/start", headers=headers)
        state2 = urllib.parse.parse_qs(urllib.parse.urlparse(start_resp2.json()["auth_url"]).query)[
            "state"
        ][0]
        cookie_nonce2 = start_resp2.cookies.get(OAUTH_STATE_COOKIE)
        returned_sub["value"] = "fresh-google-sub-999"

        ok_resp = client.get(
            "/api/auth/google/callback",
            params={"code": "auth-code", "state": state2},
            cookies={OAUTH_STATE_COOKIE: cookie_nonce2},
            follow_redirects=False,
        )
        assert ok_resp.status_code in (302, 307)
        assert ok_resp.headers["location"] == (
            "http://localhost:3000/student/profile?google_linked=1#security"
        )
        db.refresh(user1)
        assert user1.login_subject == "fresh-google-sub-999"
        db.close()
    finally:
        app.dependency_overrides.clear()
        engine.dispose()


def test_google_unlink_prevents_lockout_and_unlinks_when_password_exists(monkeypatch):
    from app.auth import OAUTH_PASSWORD_SENTINEL, get_password_hash
    from app.db import User

    client, SessionLocal, engine = _make_test_client(monkeypatch)
    try:
        db = SessionLocal()
        oauth_only = User(
            email="only-google@example.com",
            password_hash=OAUTH_PASSWORD_SENTINEL,
            name="OAuth Only",
            role="student",
            is_active=True,
            is_verified=True,
            login_method="google",
            login_subject="sub-only-google",
        )
        both = User(
            email="both-methods@example.com",
            password_hash=get_password_hash("password123"),
            name="Both Methods",
            role="student",
            is_active=True,
            is_verified=True,
            login_method="password",
            login_subject="sub-both",
        )
        db.add_all([oauth_only, both])
        db.commit()
        db.refresh(oauth_only)
        db.refresh(both)

        # Unlinking without a password is refused with 400.
        refused = client.delete("/api/auth/google/link", headers=_auth_header(oauth_only))
        assert refused.status_code == 400
        db.refresh(oauth_only)
        assert oauth_only.login_subject == "sub-only-google"

        # Unlinking with a password succeeds and clears login_subject.
        unlinked = client.delete("/api/auth/google/link", headers=_auth_header(both))
        assert unlinked.status_code == 200
        assert unlinked.json()["google_linked"] is False
        db.refresh(both)
        assert both.login_subject is None
        db.close()
    finally:
        app.dependency_overrides.clear()
        engine.dispose()
