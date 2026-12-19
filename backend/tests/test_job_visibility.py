"""Job visibility: one predicate decides what the public may see and apply to.

`active_job_criteria` (approved **and** `expires_at IS NULL OR expires_at > now`) is the
sanctioned filter. Two routes used to re-write it by hand and drop the expiry half:

* `GET /api/job/{job_id}` checked only `status != 'approved'`, so an expired job stayed
  readable while the listing hid it;
* `POST /api/jobs/{job_id}/apply` filtered on `status == 'approved'` alone, so a student
  could apply to a job nobody could see.

These tests pin the predicate at both call sites so a future edit cannot re-introduce it.
"""

from __future__ import annotations

import datetime
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.auth import get_current_user  # noqa: E402
from app.core.time import utcnow
from app.db import Applicant, Base, Employer, Job, User  # noqa: E402
from app.main import app, get_current_user_optional, get_db  # noqa: E402

STUDENT_ID = 1
EMPLOYER_USER_ID = 2

engine = create_engine(
    "sqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


def _job(session, employer_id: int, **overrides) -> Job:
    job = Job(
        employer_id=employer_id,
        title=overrides.pop("title", "Backend Engineer"),
        description="Build things",
        status=overrides.pop("status", "approved"),
        expires_at=overrides.pop("expires_at", utcnow() + datetime.timedelta(days=30)),
        **overrides,
    )
    session.add(job)
    session.commit()
    session.refresh(job)
    return job


@pytest.fixture()
def env():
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
                id=EMPLOYER_USER_ID,
                email="employer@example.com",
                password_hash="x",
                role="employer",
                name="Employer",
                is_active=True,
                is_verified=True,
            ),
        ]
    )
    db.commit()
    db.add(Applicant(user_id=STUDENT_ID, applicant_id="app_visibility", display_name="Student"))
    employer = Employer(user_id=EMPLOYER_USER_ID, company_name="Acme")
    db.add(employer)
    db.commit()
    db.refresh(employer)

    active = _job(db, employer.id, title="Active role")
    expired = _job(
        db, employer.id, title="Expired role", expires_at=utcnow() - datetime.timedelta(days=1)
    )
    pending = _job(db, employer.id, title="Pending role", status="pending")
    no_expiry = _job(db, employer.id, title="No expiry", expires_at=None)

    client_state = {"user_id": STUDENT_ID}

    def override_db():
        yield db

    def override_user():
        return db.scalars(select(User).where(User.id == client_state["user_id"])).first()

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user
    app.dependency_overrides[get_current_user_optional] = override_user
    client = TestClient(app)
    try:
        yield {
            "db": db,
            "client": client,
            "active": active,
            "expired": expired,
            "pending": pending,
            "no_expiry": no_expiry,
        }
    finally:
        app.dependency_overrides.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)


# ------------------------------------------------------------------ detail route


def test_detail_serves_an_active_job(env):
    response = env["client"].get(f"/api/job/{env['active'].id}")
    assert response.status_code == 200
    payload = response.json()
    assert payload["job"]["title"] == "Active role"
    assert payload["job"]["company"] == "Acme"
    assert payload["employer"]["company_name"] == "Acme"


def test_detail_serves_a_job_with_no_expiry(env):
    """`expires_at IS NULL` is part of the predicate, not an exclusion."""
    assert env["client"].get(f"/api/job/{env['no_expiry'].id}").status_code == 200


def test_detail_hides_an_expired_job(env):
    assert env["client"].get(f"/api/job/{env['expired'].id}").status_code == 404


def test_detail_hides_a_pending_job(env):
    assert env["client"].get(f"/api/job/{env['pending'].id}").status_code == 404


def test_the_listing_and_the_detail_route_agree(env):
    """Whatever the list omits, the detail route must 404 — the two must not drift."""
    listed = {item["id"] for item in env["client"].get("/api/jobs").json()["jobs"]}
    for job in (env["active"], env["expired"], env["pending"], env["no_expiry"]):
        detail_ok = env["client"].get(f"/api/job/{job.id}").status_code == 200
        assert detail_ok == (job.id in listed), f"job {job.id} disagrees between list and detail"


# ------------------------------------------------------------------ apply route


def test_apply_rejects_an_expired_job(env):
    job_id = env["expired"].id
    response = env["client"].post(f"/api/jobs/{job_id}/apply", json={"job_id": job_id})
    assert response.status_code == 404


def test_apply_rejects_a_pending_job(env):
    job_id = env["pending"].id
    response = env["client"].post(f"/api/jobs/{job_id}/apply", json={"job_id": job_id})
    assert response.status_code == 404


def test_apply_accepts_an_active_job(env):
    job_id = env["active"].id
    response = env["client"].post(f"/api/jobs/{job_id}/apply", json={"job_id": job_id})
    assert response.status_code in (200, 201), response.text
