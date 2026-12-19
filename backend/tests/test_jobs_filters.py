"""Tests for GET /api/jobs eligibility/hide_applied filters and recommendation timestamps."""

from __future__ import annotations

import datetime

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.api_deps import get_db
from app.auth import get_current_user, get_current_user_optional
from app.core.time import utcnow
from app.db import (
    Applicant,
    Base,
    Employer,
    Job,
    JobApplication,
    JobRecommendation,
    User,
)
from app.main import app


@pytest.fixture()
def env():
    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)
    db = sessionmaker(autocommit=False, autoflush=False, bind=engine)()

    student = User(
        id=101,
        email="student@example.com",
        password_hash="x",
        role="student",
        name="Student",
        is_active=True,
        is_verified=True,
    )
    employer_user = User(
        id=102,
        email="employer@example.com",
        password_hash="x",
        role="employer",
        name="Employer",
        is_active=True,
        is_verified=True,
    )
    db.add_all([student, employer_user])
    db.commit()

    applicant = Applicant(
        user_id=student.id,
        applicant_id="app_filter_test",
        display_name="Student",
    )
    employer = Employer(user_id=employer_user.id, company_name="Acme Corp")
    db.add_all([applicant, employer])
    db.commit()
    db.refresh(applicant)
    db.refresh(employer)

    now = utcnow()
    fresher_open = Job(
        employer_id=employer.id,
        title="Fresher Open Role",
        description="Entry role",
        status="approved",
        min_experience_years=0,
        min_cgpa=None,
        created_at=now - datetime.timedelta(hours=3),
        expires_at=now + datetime.timedelta(days=10),
    )
    mid_cgpa_75 = Job(
        employer_id=employer.id,
        title="Mid Role 7.5",
        description="Mid role",
        status="approved",
        min_experience_years=2,
        min_cgpa=7.5,
        created_at=now - datetime.timedelta(hours=2),
        expires_at=now + datetime.timedelta(days=20),
    )
    senior_cgpa_85 = Job(
        employer_id=employer.id,
        title="Senior Role 8.5",
        description="Senior role",
        status="approved",
        min_experience_years=5,
        min_cgpa=8.5,
        created_at=now - datetime.timedelta(hours=1),
        expires_at=now + datetime.timedelta(days=30),
    )
    expired_fresher = Job(
        employer_id=employer.id,
        title="Expired Fresher Role",
        description="Expired",
        status="approved",
        min_experience_years=0,
        min_cgpa=None,
        created_at=now,
        expires_at=now - datetime.timedelta(days=1),
    )
    db.add_all([fresher_open, mid_cgpa_75, senior_cgpa_85, expired_fresher])
    db.commit()
    for job in (fresher_open, mid_cgpa_75, senior_cgpa_85, expired_fresher):
        db.refresh(job)

    # Student has applied to fresher_open
    db.add(JobApplication(applicant_id=applicant.id, job_id=fresher_open.id, status="applied"))
    # Seed recommendations for fresher_open and senior_cgpa_85
    db.add_all(
        [
            JobRecommendation(
                applicant_id=applicant.id,
                job_id=fresher_open.id,
                score=0.92,
                computed_at=now,
            ),
            JobRecommendation(
                applicant_id=applicant.id,
                job_id=senior_cgpa_85.id,
                score=0.75,
                computed_at=now,
            ),
        ]
    )
    db.commit()

    auth_state = {"user": student}

    def override_db():
        yield db

    def override_user():
        return auth_state["user"]

    def override_optional_user():
        return auth_state["user"]

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user
    app.dependency_overrides[get_current_user_optional] = override_optional_user
    client = TestClient(app)
    try:
        yield {
            "client": client,
            "db": db,
            "auth_state": auth_state,
            "student": student,
            "employer_user": employer_user,
            "applicant": applicant,
            "jobs": {
                "fresher": fresher_open,
                "mid": mid_cgpa_75,
                "senior": senior_cgpa_85,
                "expired": expired_fresher,
            },
        }
    finally:
        app.dependency_overrides.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)
        engine.dispose()


def test_max_experience_filter_and_total(env):
    resp = env["client"].get("/api/jobs?max_experience=2")
    assert resp.status_code == 200
    body = resp.json()
    titles = [j["title"] for j in body["jobs"]]
    assert titles == ["Mid Role 7.5", "Fresher Open Role"]
    assert body["total"] == 2

    resp_fresher = env["client"].get("/api/jobs?max_experience=0")
    assert resp_fresher.status_code == 200
    body_fresher = resp_fresher.json()
    assert [j["title"] for j in body_fresher["jobs"]] == ["Fresher Open Role"]
    assert body_fresher["total"] == 1


def test_max_cgpa_filter_includes_null_and_accurate_total(env):
    resp = env["client"].get("/api/jobs?max_cgpa=7.5")
    assert resp.status_code == 200
    body = resp.json()
    titles = [j["title"] for j in body["jobs"]]
    # NULL min_cgpa (Fresher Open Role) and <= 7.5 (Mid Role 7.5) are included; 8.5 excluded.
    assert titles == ["Mid Role 7.5", "Fresher Open Role"]
    assert body["total"] == 2

    resp_low = env["client"].get("/api/jobs?max_cgpa=7.0")
    assert resp_low.status_code == 200
    assert [j["title"] for j in resp_low.json()["jobs"]] == ["Fresher Open Role"]
    assert resp_low.json()["total"] == 1


def test_hide_applied_filters_only_for_authenticated_student(env):
    # Authenticated student: excludes fresher_open (already applied)
    resp = env["client"].get("/api/jobs?hide_applied=true")
    assert resp.status_code == 200
    body = resp.json()
    assert [j["title"] for j in body["jobs"]] == ["Senior Role 8.5", "Mid Role 7.5"]
    assert body["total"] == 2

    # Combined with max_experience=2 and max_cgpa=7.5
    resp_combo = env["client"].get("/api/jobs?max_experience=2&max_cgpa=7.5&hide_applied=true")
    assert resp_combo.status_code == 200
    assert [j["title"] for j in resp_combo.json()["jobs"]] == ["Mid Role 7.5"]
    assert resp_combo.json()["total"] == 1

    # Anonymous caller: hide_applied is safely ignored (all 3 active jobs returned)
    env["auth_state"]["user"] = None
    resp_anon = env["client"].get("/api/jobs?hide_applied=true")
    assert resp_anon.status_code == 200
    assert resp_anon.json()["total"] == 3

    # Employer caller: hide_applied is safely ignored
    env["auth_state"]["user"] = env["employer_user"]
    resp_emp = env["client"].get("/api/jobs?hide_applied=true")
    assert resp_emp.status_code == 200
    assert resp_emp.json()["total"] == 3


def test_recommendations_serialize_created_at_and_expires_at(env):
    resp = env["client"].get(f"/api/recommendations/{env['applicant'].id}?purpose=browse")
    assert resp.status_code == 200
    recommended = resp.json()["recommended"]
    assert len(recommended) == 2

    by_id = {item["job"]["id"]: item["job"] for item in recommended}
    fresher_job = env["jobs"]["fresher"]
    senior_job = env["jobs"]["senior"]

    assert by_id[fresher_job.id]["created_at"] == fresher_job.created_at.isoformat()
    assert by_id[fresher_job.id]["expires_at"] == fresher_job.expires_at.isoformat()
    assert by_id[senior_job.id]["created_at"] == senior_job.created_at.isoformat()
    assert by_id[senior_job.id]["expires_at"] == senior_job.expires_at.isoformat()
