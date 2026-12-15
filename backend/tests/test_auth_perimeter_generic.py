"""Every route the API reference calls protected actually refuses the wrong caller.

Existing perimeter suites switch identity with a ``get_current_user`` override,
which proves handler-level ownership but not the real Bearer-token dependency.
This file enumerates the protected surface from ``app.openapi()`` and
``docs/reference/api.md`` (``Auth: user | admin``) and drives it with real JWTs:

* anonymous → 401 on every documented protected route;
* a signed-in caller whose role the route's own ``require_role`` rejects → 403.

Role-agnostic routes (plain ``get_current_user``) have no wrong role by design;
they are still covered by the anonymous check, and a separate assertion makes
sure no ``require_role`` route escapes this file.
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

import pytest
from fastapi.routing import APIRoute
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.api_deps import get_db  # noqa: E402
from app.auth import create_access_token  # noqa: E402
from app.db import Base, User  # noqa: E402
from app.main import app  # noqa: E402

EMPLOYER_ID = 61
API_DOC = Path(__file__).resolve().parents[2] / "docs" / "reference" / "api.md"

engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


def _documented_protected_routes() -> list[tuple[str, str, str]]:
    rows = re.findall(
        r"^\|\s*`(\w+)`\s*\|\s*`([^`]+)`\s*\|\s*`[^`]+`\s*\|\s*(user|admin)\s*\|",
        API_DOC.read_text(encoding="utf-8"),
        re.M,
    )
    return [(method.upper(), path, auth) for method, path, auth in rows]


PROTECTED_ROUTES = _documented_protected_routes()


def _normalize(path: str) -> str:
    """OpenAPI drops Starlette's path-converter suffix from a path parameter."""
    return path.replace(":path", "")


def _openapi_routes() -> set[tuple[str, str]]:
    schema = app.openapi()
    return {
        (method.upper(), _normalize(path))
        for path, operations in schema["paths"].items()
        for method in operations
        if method.lower() in {"get", "post", "patch", "put", "delete"}
    }


def _iter_api_routes(routes):
    for route in routes:
        if isinstance(route, APIRoute):
            yield route
            continue
        included = getattr(route, "original_router", None)
        if included is not None:
            yield from _iter_api_routes(included.routes)


def _role_restrictions() -> dict[tuple[str, str], tuple[str, ...]]:
    """(path, method) → roles accepted by the route's ``require_role`` dependency."""
    result: dict[tuple[str, str], tuple[str, ...]] = {}
    for route in _iter_api_routes(app.routes):
        roles: tuple[str, ...] = ()
        for dependency in route.dependant.dependencies:
            if getattr(dependency.call, "__name__", "") != "role_checker":
                continue
            for cell in dependency.call.__closure__ or ():
                value = cell.cell_contents
                if isinstance(value, tuple) and value:
                    roles = value
                    break
        if not roles:
            continue
        for method in (route.methods or set()) - {"HEAD", "OPTIONS"}:
            result[(method.upper(), _normalize(route.path))] = roles
    return result


ROLE_RESTRICTIONS = _role_restrictions()


def _url(path: str) -> str:
    return re.sub(r"\{[^}]+\}", "1", path)


def _call(client: TestClient, method: str, path: str, headers=None):
    kwargs = {"headers": headers} if headers is not None else {}
    if method in {"POST", "PATCH", "PUT"}:
        return client.request(method, _url(path), json={}, **kwargs)
    return client.request(method, _url(path), **kwargs)


@pytest.fixture()
def client():
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()
    try:
        db.add(
            User(
                id=EMPLOYER_ID,
                email="perimeter@example.com",
                password_hash="x",
                role="employer",
                name="Perimeter",
                is_active=True,
                is_verified=True,
            )
        )
        db.commit()
    finally:
        db.close()

    def override_db():
        db = TestingSessionLocal()
        try:
            yield db
        finally:
            db.close()

    app.dependency_overrides[get_db] = override_db
    test_client = TestClient(app)
    try:
        yield test_client
    finally:
        app.dependency_overrides.clear()
        Base.metadata.drop_all(bind=engine)


def test_docs_and_openapi_agree_on_the_protected_surface():
    assert len(PROTECTED_ROUTES) >= 50, PROTECTED_ROUTES
    documented = {(method, _normalize(path)) for method, path, _ in PROTECTED_ROUTES}
    missing = documented - _openapi_routes()
    assert not missing, f"documented protected routes not in openapi: {missing}"


def test_no_role_restricted_route_escapes_the_documented_surface():
    documented = {(method, _normalize(path)) for method, path, _ in PROTECTED_ROUTES}
    assert ROLE_RESTRICTIONS, "role introspection found nothing; the test would be vacuous"
    undocumented = set(ROLE_RESTRICTIONS) - documented
    assert not undocumented, f"role-protected routes missing from api.md: {undocumented}"


@pytest.mark.parametrize("method,path,auth", PROTECTED_ROUTES)
def test_anonymous_is_401(client, method, path, auth):
    response = _call(client, method, path)
    assert response.status_code == 401, (
        f"{auth} {method} {path} -> {response.status_code}: {response.text}"
    )


@pytest.mark.parametrize("method,path,auth", PROTECTED_ROUTES)
def test_wrong_role_is_403_where_a_role_is_required(client, method, path, auth):
    roles = ROLE_RESTRICTIONS.get((method, path))
    if roles is None:
        # Plain get_current_user admits every signed-in role; there is no
        # "wrong role" to assert. The anonymous case above still applies.
        assert auth == "user", (method, path, auth)
        return
    assert "employer" not in roles, (method, path, roles)
    token = create_access_token({"sub": str(EMPLOYER_ID)})
    response = _call(client, method, path, {"Authorization": f"Bearer {token}"})
    assert response.status_code == 403, (
        f"{method} {path} -> {response.status_code}: {response.text}"
    )
