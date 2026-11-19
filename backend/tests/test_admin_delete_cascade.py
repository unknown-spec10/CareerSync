"""Deleting an employer account must not destroy other users' rows.

`User.employer` and `Employer.jobs` were both `cascade='all, delete-orphan'`, so
`DELETE /api/admin/users/{id}` deleted the employer record, then every job they owned, then —
via `Job.applications` and `Job.recommendations` — every applicant's application and
recommendation for those jobs. The endpoint's docstring promised a 409 in exactly that case,
but the only guard was `except IntegrityError`, which the ORM cascade never triggers.

Now the ORM cascade is gone and the endpoint refuses while the employer still owns listings.
"""
from __future__ import annotations

import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.main import app, get_current_user_optional, get_db  # noqa: E402
from app.auth import get_current_user  # noqa: E402
from app.db import (  # noqa: E402
    Applicant,
    Base,
    Employer,
    Job,
    JobApplication,
    User,
)

ADMIN_ID = 1
EMPLOYER_USER_ID = 2
STUDENT_ID = 3

engine = create_engine("sqlite:///:memory:", connect_args={"check_same_thread": False},
                       poolclass=StaticPool)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


@pytest.fixture()
def env():
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()
    db.add_all([
        User(id=ADMIN_ID, email="admin@example.com", password_hash="x", role="admin",
             name="Admin", is_active=True, is_verified=True),
        User(id=EMPLOYER_USER_ID, email="employer@example.com", password_hash="x",
             role="employer", name="Employer", is_active=True, is_verified=True),
        User(id=STUDENT_ID, email="student@example.com", password_hash="x", role="student",
             name="Student", is_active=True, is_verified=True),
    ])
    db.commit()

    employer = Employer(user_id=EMPLOYER_USER_ID, company_name="Acme")
    db.add(employer)
    db.commit()
    db.refresh(employer)

    job = Job(employer_id=employer.id, title="Backend Engineer", description="d",
              status="approved")
    db.add(job)
    db.commit()
    db.refresh(job)

    applicant = Applicant(user_id=STUDENT_ID, applicant_id="app_cascade", display_name="Student")
    db.add(applicant)
    db.commit()
    db.refresh(applicant)

    # Another user's application to the employer's job — the data an ORM cascade destroyed.
    application = JobApplication(applicant_id=applicant.id, job_id=job.id)
    db.add(application)
    db.commit()

    state = {"user_id": ADMIN_ID}

    def override_db():
        yield db

    def override_user():
        return db.query(User).filter(User.id == state["user_id"]).first()

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user
    app.dependency_overrides[get_current_user_optional] = override_user
    client = TestClient(app)
    try:
        yield {"db": db, "client": client, "employer": employer, "job": job,
               "applicant": applicant}
    finally:
        app.dependency_overrides.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)


def test_deleting_an_employer_with_jobs_is_refused(env):
    response = env["client"].delete(f"/api/admin/users/{EMPLOYER_USER_ID}")

    assert response.status_code == 409, response.text
    assert "job listing" in response.json()["detail"]

    db = env["db"]
    assert db.query(User).filter(User.id == EMPLOYER_USER_ID).first() is not None
    assert db.query(Job).filter(Job.id == env["job"].id).first() is not None, "job was deleted"
    assert db.query(JobApplication).filter(
        JobApplication.job_id == env["job"].id
    ).first() is not None, "another applicant's application was deleted"


def test_deleting_an_employer_without_jobs_succeeds(env):
    db = env["db"]
    # Remove the listing first, as the 409 message instructs.
    db.query(JobApplication).filter(JobApplication.job_id == env["job"].id).delete()
    db.query(Job).filter(Job.id == env["job"].id).delete()
    db.commit()

    response = env["client"].delete(f"/api/admin/users/{EMPLOYER_USER_ID}")

    assert response.status_code == 200, response.text
    assert db.query(User).filter(User.id == EMPLOYER_USER_ID).first() is None


def test_deleting_a_student_without_other_rows_succeeds(env):
    """The guard is employer-specific; it must not block ordinary accounts."""
    db = env["db"]
    db.query(JobApplication).filter(JobApplication.applicant_id == env["applicant"].id).delete()
    db.query(Applicant).filter(Applicant.id == env["applicant"].id).delete()
    db.commit()

    response = env["client"].delete(f"/api/admin/users/{STUDENT_ID}")
    assert response.status_code == 200, response.text
