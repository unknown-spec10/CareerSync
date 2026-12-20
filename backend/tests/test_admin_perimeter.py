"""Admin perimeter: every `/api/admin/*` route must reject non-admins.

`docs/reference/status.md` used to list "whether every admin route enforces
`require_role("admin")` on every code path" as unverified. This file verifies it the only way
that counts: by calling every registered admin route as an anonymous caller, a student and an
employer, and asserting the guard fires before any handler logic runs.

Routes are enumerated from the router itself, so a new admin endpoint is covered
automatically — no list to keep in sync.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.auth import get_current_user  # noqa: E402
from app.db import Base, Employer, User  # noqa: E402
from app.main import app, get_current_user_optional, get_db  # noqa: E402
from app.routers.admin import router as admin_router  # noqa: E402

STUDENT_ID = 1
ADMIN_ID = 2
EMPLOYER_ID = 3
VICTIM_ID = 99  # target for {user_id} / {job_id} paths

engine = create_engine(
    "sqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


def _admin_routes():
    """(method, path, needs_body) for every route on the admin router."""
    routes = []
    for route in admin_router.routes:
        path = getattr(route, "path", None)
        methods = getattr(route, "methods", None) or set()
        if not path:
            continue
        resolved = (
            path.replace("{user_id}", str(VICTIM_ID))
            .replace("{job_id}", str(VICTIM_ID))
            .replace("{employer_id}", str(VICTIM_ID))
        )
        for method in sorted(methods - {"HEAD", "OPTIONS"}):
            routes.append((method, resolved))
    return routes


ADMIN_ROUTES = _admin_routes()

# What an admin gets once past the guard with the empty body/path ids above.
# Pinning exact codes (instead of "not 401/403") keeps a handler-level failure
# from being mistaken for a successful pass through the role check.
ADMIN_HANDLER_CODES = {
    ("GET", "/api/admin/overview"): 200,
    ("GET", "/api/admin/users"): 200,
    ("GET", "/api/admin/users/99"): 200,
    ("POST", "/api/admin/users/purge-deleted"): 200,
    ("PATCH", "/api/admin/users/99"): 422,
    ("DELETE", "/api/admin/users/99"): 200,
    ("PATCH", "/api/admin/employers/99/verify"): 422,
    ("GET", "/api/admin/jobs"): 200,
    ("POST", "/api/admin/jobs/sync"): 200,
    ("GET", "/api/admin/companies"): 200,
    ("POST", "/api/admin/companies"): 422,
    ("GET", "/api/admin/jobs/99"): 404,
    ("POST", "/api/admin/jobs/99/approve"): 404,
    ("POST", "/api/admin/jobs/99/reject"): 404,
    ("GET", "/api/admin/credits/transactions"): 200,
    ("POST", "/api/admin/credits/adjust"): 422,
    ("GET", "/api/admin/config"): 200,
    ("GET", "/api/admin/audit-logs"): 200,
}


@pytest.fixture()
def db_session():
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()
    db.add_all(
        [
            User(
                id=STUDENT_ID,
                email="student@example.com",
                password_hash="x",
                role="student",
                name="Student",
                is_active=True,
                is_verified=True,
            ),
            User(
                id=ADMIN_ID,
                email="admin@example.com",
                password_hash="x",
                role="admin",
                name="Admin",
                is_active=True,
                is_verified=True,
            ),
            User(
                id=VICTIM_ID,
                email="victim@example.com",
                password_hash="x",
                role="student",
                name="Victim",
                is_active=True,
                is_verified=True,
            ),
            User(
                id=EMPLOYER_ID,
                email="employer@example.com",
                password_hash="x",
                role="employer",
                name="Employer",
                is_active=True,
                is_verified=True,
            ),
        ]
    )
    db.flush()
    db.add(Employer(id=EMPLOYER_ID, user_id=EMPLOYER_ID, company_name="Acme"))
    db.commit()
    try:
        yield db
    finally:
        db.close()
        Base.metadata.drop_all(bind=engine)


def _override_db(db_session):
    def override():
        yield db_session

    return override


@pytest.fixture()
def anon_client(db_session):
    """No auth override: the real bearer-token dependency runs and must reject.

    Constructed without a ``with`` block on purpose — that keeps the application's
    ``startup`` events out of the shared test process. Running them here mutates
    process-wide state (the DB-backed AI circuit breaker among it) and breaks suites that run
    later in the same session; the rest of the HTTP suites follow the same convention.
    """
    app.dependency_overrides[get_db] = _override_db(db_session)
    client = TestClient(app)
    yield client
    app.dependency_overrides.clear()


@pytest.fixture()
def role_client(db_session):
    """Client whose identity can be switched per test."""
    state = {"user_id": STUDENT_ID}

    def override_current_user():
        return db_session.scalars(select(User).where(User.id == state["user_id"])).first()

    app.dependency_overrides[get_db] = _override_db(db_session)
    app.dependency_overrides[get_current_user] = override_current_user
    app.dependency_overrides[get_current_user_optional] = override_current_user
    client = TestClient(app)
    client.identity = state  # type: ignore[attr-defined]
    yield client
    app.dependency_overrides.clear()


def _call(client, method, path):
    """Send a body for methods that need one; the guard must fire regardless."""
    if method in {"POST", "PATCH", "PUT"}:
        return client.request(method, path, json={})
    return client.request(method, path)


def test_admin_router_actually_has_routes():
    """Guard against this file silently passing because enumeration found nothing."""
    assert len(ADMIN_ROUTES) >= 11, ADMIN_ROUTES
    assert set(ADMIN_ROUTES) == set(ADMIN_HANDLER_CODES), (
        "a new admin route needs its expected post-guard code here"
    )


@pytest.mark.parametrize("method,path", ADMIN_ROUTES)
def test_admin_route_rejects_anonymous(anon_client, method, path):
    response = _call(anon_client, method, path)
    assert response.status_code == 401, f"{method} {path} -> {response.status_code}"


@pytest.mark.parametrize("method,path", ADMIN_ROUTES)
def test_admin_route_rejects_a_student(role_client, method, path):
    role_client.identity["user_id"] = STUDENT_ID
    response = _call(role_client, method, path)
    assert response.status_code == 403, f"{method} {path} -> {response.status_code}"


@pytest.mark.parametrize("method,path", ADMIN_ROUTES)
def test_admin_route_rejects_an_employer(role_client, method, path):
    """The employer role is a real signed-in role, not an anonymous caller."""
    role_client.identity["user_id"] = EMPLOYER_ID
    response = _call(role_client, method, path)
    assert response.status_code == 403, f"{method} {path} -> {response.status_code}"


@pytest.mark.parametrize("method,path", ADMIN_ROUTES)
def test_admin_route_admits_an_admin(role_client, method, path):
    """An admin must get past the guard and reach the handler's exact answer."""
    role_client.identity["user_id"] = ADMIN_ID
    response = _call(role_client, method, path)
    expected = ADMIN_HANDLER_CODES[(method, path)]
    assert response.status_code == expected, (
        f"{method} {path} -> {response.status_code}, expected {expected}: {response.text}"
    )
