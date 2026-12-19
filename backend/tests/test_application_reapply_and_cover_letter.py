"""Tests for cover letter persistence/validation and withdrawn application re-apply."""

from __future__ import annotations

import datetime
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.auth import get_current_user  # noqa: E402
from app.core.time import utcnow  # noqa: E402
from app.db import Applicant, AuditLog, Base, Employer, Job, JobApplication, User  # noqa: E402
from app.main import app, get_db  # noqa: E402

STUDENT_ID = 101
EMPLOYER_USER_ID = 102

engine = create_engine(
    "sqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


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
                name="Aarav Sharma",
                is_active=True,
                is_verified=True,
            ),
            User(
                id=EMPLOYER_USER_ID,
                email="employer@example.com",
                password_hash="x",
                role="employer",
                name="Acme Recruiter",
                is_active=True,
                is_verified=True,
            ),
        ]
    )
    db.commit()

    applicant = Applicant(
        user_id=STUDENT_ID,
        applicant_id="app_reapply_test",
        display_name="Aarav Sharma",
    )
    employer = Employer(user_id=EMPLOYER_USER_ID, company_name="Acme Cloud Systems")
    db.add_all([applicant, employer])
    db.commit()
    db.refresh(applicant)
    db.refresh(employer)

    job = Job(
        employer_id=employer.id,
        title="Software Engineer Intern",
        description="Build reliable backend services.",
        status="approved",
        expires_at=utcnow() + datetime.timedelta(days=30),
    )
    db.add(job)
    db.commit()
    db.refresh(job)

    def override_db():
        yield db

    def override_user():
        return db.scalars(select(User).where(User.id == STUDENT_ID)).first()

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user
    client = TestClient(app)
    try:
        yield {
            "db": db,
            "client": client,
            "applicant": applicant,
            "job": job,
        }
    finally:
        app.dependency_overrides.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)


def test_apply_stores_and_returns_cover_letter(env):
    client = env["client"]
    job = env["job"]

    resp = client.post(
        f"/api/jobs/{job.id}/apply",
        json={"job_id": job.id, "cover_letter": "  Excited to join Acme!  "},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "applied"
    assert body["cover_letter"] == "Excited to join Acme!"

    list_resp = client.get("/api/student/applications/jobs")
    assert list_resp.status_code == 200
    apps = list_resp.json()["applications"]
    assert len(apps) == 1
    assert apps[0]["cover_letter"] == "Excited to join Acme!"


def test_apply_trims_whitespace_only_cover_letter_to_none(env):
    client = env["client"]
    job = env["job"]

    resp = client.post(
        f"/api/jobs/{job.id}/apply",
        json={"job_id": job.id, "cover_letter": "   \n\t  "},
    )
    assert resp.status_code == 200
    assert resp.json()["cover_letter"] is None

    list_resp = client.get("/api/student/applications/jobs")
    assert list_resp.status_code == 200
    assert list_resp.json()["applications"][0]["cover_letter"] is None


def test_apply_rejects_cover_letter_over_5000_chars(env):
    client = env["client"]
    job = env["job"]

    resp = client.post(
        f"/api/jobs/{job.id}/apply",
        json={"job_id": job.id, "cover_letter": "a" * 5001},
    )
    assert resp.status_code == 422


def test_withdraw_and_reapply_reuses_row_updates_cover_letter_and_logs_audit(env):
    client = env["client"]
    db = env["db"]
    job = env["job"]

    first = client.post(
        f"/api/jobs/{job.id}/apply",
        json={"job_id": job.id, "cover_letter": "Initial cover letter"},
    )
    assert first.status_code == 200
    first_body = first.json()
    app_id = first_body["id"]

    # Backdate timestamps so we can assert reactivation refreshes them.
    row = db.scalars(select(JobApplication).where(JobApplication.id == app_id)).first()
    old_ts = utcnow() - datetime.timedelta(days=2)
    row.applied_at = old_ts
    row.updated_at = old_ts
    db.commit()

    # Withdraw the application.
    withdraw = client.patch(
        f"/api/student/applications/{app_id}/status",
        json="withdrawn",
    )
    assert withdraw.status_code == 200

    # Re-apply to the same open job.
    reapply = client.post(
        f"/api/jobs/{job.id}/apply",
        json={"job_id": job.id, "cover_letter": "Updated tailored cover letter"},
    )
    assert reapply.status_code == 200
    reapply_body = reapply.json()
    assert reapply_body["id"] == app_id
    assert reapply_body["status"] == "applied"
    assert reapply_body["cover_letter"] == "Updated tailored cover letter"

    db.refresh(row)
    assert row.status == "applied"
    assert row.cover_letter == "Updated tailored cover letter"
    assert row.applied_at > old_ts
    assert row.updated_at > old_ts
    assert db.scalar(select(func.count()).select_from(JobApplication)) == 1

    audit = db.scalars(
        select(AuditLog).where(
            AuditLog.action == "student_application_reapply",
            AuditLog.target_type == "JobApplication",
            AuditLog.target_id == app_id,
        )
    ).first()
    assert audit is not None
    assert audit.details["old_status"] == "withdrawn"
    assert audit.details["new_status"] == "applied"

    list_resp = client.get("/api/student/applications/jobs")
    assert list_resp.status_code == 200
    apps = list_resp.json()["applications"]
    assert len(apps) == 1
    assert apps[0]["status"] == "applied"
    assert apps[0]["cover_letter"] == "Updated tailored cover letter"


def test_duplicate_apply_on_non_withdrawn_still_returns_409(env):
    client = env["client"]
    job = env["job"]

    first = client.post(
        f"/api/jobs/{job.id}/apply",
        json={"job_id": job.id, "cover_letter": "First"},
    )
    assert first.status_code == 200

    second = client.post(
        f"/api/jobs/{job.id}/apply",
        json={"job_id": job.id, "cover_letter": "Second"},
    )
    assert second.status_code == 409
    assert second.json()["detail"] == "You have already applied to this job"


def test_apply_accepts_cover_letter_with_surrounding_whitespace_at_5000_chars(env):
    client = env["client"]
    job = env["job"]

    resp = client.post(
        f"/api/jobs/{job.id}/apply",
        json={"job_id": job.id, "cover_letter": "  " + ("a" * 5000) + "  "},
    )
    assert resp.status_code == 200, resp.text
    assert len(resp.json()["cover_letter"]) == 5000


@pytest.mark.parametrize("terminal_status", ["declined", "accepted", "rejected"])
def test_reapply_is_rejected_for_terminal_application_statuses(env, terminal_status):
    client = env["client"]
    db = env["db"]
    job = env["job"]

    first = client.post(f"/api/jobs/{job.id}/apply", json={"job_id": job.id})
    assert first.status_code == 200, first.text
    row = db.scalars(select(JobApplication).where(JobApplication.id == first.json()["id"])).one()
    row.status = terminal_status
    db.commit()

    second = client.post(
        f"/api/jobs/{job.id}/apply",
        json={"job_id": job.id, "cover_letter": "Trying again"},
    )
    assert second.status_code == 409
    db.expire_all()
    row = db.scalars(select(JobApplication).where(JobApplication.id == first.json()["id"])).one()
    assert row.status == terminal_status
