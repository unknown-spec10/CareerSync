"""M7: profile text is stored raw so React is the only escaping layer.

``sanitize_text`` HTML-escaped on write while React escaped the same value on
read, so ``<img src=x onerror=...>`` reached the input as
``&lt;img src=x onerror=...&gt;``. These tests pin the write/read contract for
``PATCH /api/auth/profile`` and ``GET /api/auth/me``: literal special characters
survive, and a literal script tag is rejected before anything is written.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.auth import get_current_user, get_current_user_optional  # noqa: E402
from app.db import Applicant, Base, User  # noqa: E402
from app.main import app, get_db  # noqa: E402

STUDENT_ID = 705
SPECIAL_NAME = '<img src=x onerror="window.__xss=1">'
SPECIAL_LOCATION = "Chennai & <Co>"

engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


@pytest.fixture(name="env")
def fixture_env():
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()
    db.add(
        User(
            id=STUDENT_ID,
            email="m7.student@example.com",
            password_hash="not-a-real-hash",
            role="student",
            name="Old Name",
            is_active=True,
            is_verified=True,
        )
    )
    db.add(
        Applicant(
            user_id=STUDENT_ID,
            applicant_id="app_" + "7" * 32,
            display_name="Old Name",
        )
    )
    db.commit()

    def override_db():
        yield db

    def override_user():
        return db.scalars(select(User).where(User.id == STUDENT_ID)).first()

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user
    app.dependency_overrides[get_current_user_optional] = override_user
    try:
        yield {"client": TestClient(app), "db": db}
    finally:
        app.dependency_overrides.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)


def _persisted(db):
    db.expire_all()
    user = db.scalars(select(User).where(User.id == STUDENT_ID)).one()
    applicant = db.scalars(select(Applicant).where(Applicant.user_id == STUDENT_ID)).one()
    return user.name, user.phone, applicant.location_city


def test_special_characters_round_trip_unescaped(env):
    client, db = env["client"], env["db"]

    response = client.patch(
        "/api/auth/profile",
        json={
            "name": SPECIAL_NAME,
            "phone": "+91<x>",
            "location": SPECIAL_LOCATION,
        },
    )
    assert response.status_code == 200, response.text
    assert _persisted(db) == (SPECIAL_NAME, "+91<x>", SPECIAL_LOCATION)

    # The next HTTP read sees the same literal text, not an escaped copy.
    me = client.get("/api/auth/me")
    assert me.status_code == 200, me.text
    body = me.json()
    assert body["name"] == SPECIAL_NAME
    assert body["phone"] == "+91<x>"
    assert "&lt;" not in body["name"]
    assert "&amp;" not in body["name"]


def test_a_literal_script_tag_is_rejected_without_writing(env):
    client, db = env["client"], env["db"]

    response = client.patch(
        "/api/auth/profile",
        json={
            "name": "<script>alert(1)</script>",
            "location": "Chennai",
        },
    )
    assert response.status_code == 400, response.text
    assert "Script tags are not allowed" in response.json()["detail"]
    # Validation happens before the write, so the location in the same body is
    # not persisted either.
    assert _persisted(db) == ("Old Name", None, None)


def test_length_and_control_characters_are_still_normalised(env):
    client, db = env["client"], env["db"]

    response = client.patch(
        "/api/auth/profile",
        json={
            "name": "  A\x00B\x01C  ",
            "location": "X" * 120,
        },
    )
    assert response.status_code == 200, response.text
    name, _phone, location = _persisted(db)
    assert name == "ABC"
    assert location == "X" * 100
