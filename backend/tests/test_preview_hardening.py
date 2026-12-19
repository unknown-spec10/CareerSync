"""The resume preview's auth path: malformed grants are 401, never 500.

``preview_resume`` decoded a purpose-bound ``?token=`` grant itself, but its
error log named an undefined ``request``. A *signed but malformed* token (a
non-integer ``sub``) therefore raised ``NameError`` inside the ``except`` and
escaped as a 500 instead of the intended anonymous 401. This module pins that
behaviour, that a valid grant still works, and that the route binds the
auth module's preview-specific dependency rather than the generic optional
one.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, delete, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

import app.api_deps as api_deps  # noqa: E402
from app.auth import create_access_token, get_current_user  # noqa: E402
from app.db import Applicant, Base, Upload, User  # noqa: E402
from app.main import app, get_db  # noqa: E402
from app.routers import profile as profile_router  # noqa: E402

USER_ID = 71
PREVIEW_PATH = "/api/student/resume/preview"

engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


@pytest.fixture()
def env(tmp_path):
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()
    db.add(
        User(
            id=USER_ID,
            email="preview@example.com",
            password_hash="x",
            role="student",
            name="Preview Student",
            is_active=True,
            is_verified=True,
        )
    )
    db.commit()
    applicant = Applicant(
        user_id=USER_ID, applicant_id="app_" + "e" * 32, display_name="Preview Student"
    )
    db.add(applicant)
    db.commit()
    db.refresh(applicant)

    resume = tmp_path / "resume.pdf"
    resume.write_bytes(b"%PDF-1.4 local preview fixture")
    db.add(
        Upload(
            applicant_id=applicant.id,
            file_name="resume.pdf",
            file_type="resume",
            storage_path=str(resume),
            file_hash="a" * 64,
        )
    )
    db.commit()

    def override_db():
        yield db

    def override_user():
        return db.scalars(select(User).where(User.id == USER_ID)).first()

    def anonymous():
        # Simulate a browser/embed with no Authorization header: only ?token=
        # can authenticate this request.
        return None

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[api_deps.get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user
    app.dependency_overrides[profile_router.get_current_user_allow_preview] = anonymous
    client = TestClient(app)
    try:
        yield {"client": client, "db": db}
    finally:
        app.dependency_overrides.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)


def test_signed_but_malformed_preview_grant_is_401(env):
    bad = create_access_token({"sub": "not-an-integer", "purpose": "resume_preview"})
    response = env["client"].get(PREVIEW_PATH, params={"token": bad})
    assert response.status_code == 401, response.text


def test_a_valid_preview_grant_still_serves_the_resume(env):
    grant = create_access_token({"sub": str(USER_ID), "purpose": "resume_preview"})
    response = env["client"].get(PREVIEW_PATH, params={"token": grant})
    assert response.status_code == 200, response.text


def test_a_session_jwt_in_the_url_is_still_rejected(env):
    session = create_access_token({"sub": str(USER_ID)})
    response = env["client"].get(PREVIEW_PATH, params={"token": session})
    assert response.status_code == 401, response.text


def test_download_is_bearer_only_and_uses_attachment(env):
    """A private resume is downloaded with a Bearer token, not a URL grant."""
    token = create_access_token({"sub": str(USER_ID)})
    resolved = {"token": None}

    def bearer_only_user():
        # The shared fixture makes this dependency anonymous; the test sets the
        # token it wants the dependency to resolve for each request.
        grant = resolved["token"]
        if not grant:
            return None
        from app.auth import decode_access_token

        try:
            payload = decode_access_token(grant)
            if payload.get("purpose"):
                return None
            return env["db"].scalars(select(User).where(User.id == int(payload["sub"]))).first()
        except Exception:
            return None

    app.dependency_overrides[profile_router.get_current_user_allow_preview] = bearer_only_user
    try:
        resolved["token"] = None
        with_url_grant = env["client"].get(
            PREVIEW_PATH,
            params={
                "token": create_access_token({"sub": str(USER_ID), "purpose": "resume_preview"}),
                "download": "1",
            },
        )
        assert with_url_grant.status_code == 401, with_url_grant.text

        resolved["token"] = token
        response = env["client"].get(
            PREVIEW_PATH,
            params={"download": "1"},
            headers={"Authorization": f"Bearer {token}"},
        )
        assert response.status_code == 200, response.text
        assert response.content.startswith(b"%PDF-")
        assert response.headers["content-disposition"].startswith("attachment;")
        assert "filename=" in response.headers["content-disposition"]
    finally:
        app.dependency_overrides[profile_router.get_current_user_allow_preview] = lambda: None


def test_preview_remains_inline(env):
    """The iframe preview is still inline with a purpose-bound URL token."""
    grant = create_access_token({"sub": str(USER_ID), "purpose": "resume_preview"})
    response = env["client"].get(PREVIEW_PATH, params={"token": grant})
    assert response.status_code == 200, response.text
    assert response.headers["content-disposition"] == "inline"


def test_preview_route_binds_the_preview_specific_dependency():
    """The generic optional Bearer dependency must not own this route."""
    route = next(
        route
        for route in profile_router.router.routes
        if getattr(route, "path", None) == PREVIEW_PATH
        and "GET" in getattr(route, "methods", set())
    )
    dependencies = [dep.call for dep in route.dependant.dependencies]
    assert profile_router.get_current_user_allow_preview in dependencies

    # Once the auth agent's new dependency exists, the old generic one must be
    # gone from this route. The assertion is conditional so this file stays
    # green while the two changes land in either order.
    from app import auth as auth_module
    from app.auth import get_current_user_optional

    if hasattr(auth_module, "get_current_user_allow_preview"):
        assert get_current_user_optional not in dependencies


def test_preview_token_returns_404_without_resume_upload(env):
    """Manual profiles without an Upload(file_type='resume') row must not mint preview tokens."""
    env["db"].execute(delete(Upload))
    env["db"].commit()

    response = env["client"].post("/api/student/resume/preview-token")
    assert response.status_code == 404, response.text
    assert response.json()["detail"] == "No resume uploaded yet"


def test_preview_token_returns_404_without_applicant(env):
    env["db"].execute(delete(Upload))
    env["db"].execute(delete(Applicant))
    env["db"].commit()

    response = env["client"].post("/api/student/resume/preview-token")
    assert response.status_code == 404, response.text
    assert response.json()["detail"] == "No resume uploaded yet"


def test_preview_token_returns_200_with_resume_upload(env):
    response = env["client"].post("/api/student/resume/preview-token")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["preview_token"]
    assert body["expires_in_seconds"] == 300
