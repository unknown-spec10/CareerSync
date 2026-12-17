"""Tests for external job applications, self-service stage editing, and tracking metadata."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.api_deps import get_db
from app.auth import get_current_user
from app.db import Applicant, AuditLog, Base, Employer, Job, JobApplication, User
from app.main import app


@pytest.fixture
def env():
    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)
    Session = sessionmaker(autocommit=False, autoflush=False, bind=engine)
    db = Session()

    student = User(
        id=101,
        email="student@example.com",
        password_hash="x",
        role="student",
        name="Student One",
        is_active=True,
        is_verified=True,
    )
    other_student = User(
        id=102,
        email="other@example.com",
        password_hash="x",
        role="student",
        name="Student Two",
        is_active=True,
        is_verified=True,
    )
    employer_user = User(
        id=103,
        email="emp@example.com",
        password_hash="x",
        role="employer",
        name="Employer",
        is_active=True,
        is_verified=True,
    )
    db.add_all([student, other_student, employer_user])
    db.flush()

    applicant = Applicant(
        id=201,
        applicant_id="app_101",
        user_id=student.id,
        display_name="Student One",
    )
    other_applicant = Applicant(
        id=202,
        applicant_id="app_102",
        user_id=other_student.id,
        display_name="Student Two",
    )
    employer = Employer(
        id=301,
        user_id=employer_user.id,
        company_name="Acme Corp",
        is_verified=True,
    )
    db.add_all([applicant, other_applicant, employer])
    db.flush()

    job = Job(
        id=401,
        employer_id=employer.id,
        title="Platform Intern",
        description="Build distributed systems",
        status="approved",
    )
    db.add(job)
    db.commit()

    active_user = {"user": student}

    def override_db():
        yield db

    def override_user():
        return active_user["user"]

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user

    try:
        client = TestClient(app)
        yield {
            "client": client,
            "db": db,
            "student": student,
            "other_student": other_student,
            "applicant": applicant,
            "other_applicant": other_applicant,
            "job": job,
            "active_user": active_user,
        }
    finally:
        app.dependency_overrides.clear()
        db.close()
        engine.dispose()


def test_create_list_update_and_delete_external_applications(env):
    client = env["client"]
    db = env["db"]

    # Create two external applications (multiple null job_id rows allowed).
    res1 = client.post(
        "/api/student/applications/external",
        json={
            "external_title": "Backend Engineer",
            "external_company": "Stripe",
            "status": "applied",
            "external_url": "https://stripe.com/jobs/123",
            "salary_range": "$140k - $165k",
            "interview_date": "2026-12-18",
            "student_notes": "Focus on API design",
        },
    )
    assert res1.status_code == 201, res1.text
    app1 = res1.json()
    assert app1["is_external"] is True
    assert app1["job_id"] is None
    assert app1["job_title"] == "Backend Engineer"
    assert app1["company"] == "Stripe"
    assert app1["external_url"] == "https://stripe.com/jobs/123"
    assert app1["salary_range"] == "$140k - $165k"
    assert app1["interview_date"].startswith("2026-12-18")
    assert app1["student_notes"] == "Focus on API design"

    res2 = client.post(
        "/api/student/applications/external",
        json={
            "external_title": "Frontend Engineer",
            "external_company": "Linear",
            "status": "interviewing",
        },
    )
    assert res2.status_code == 201, res2.text

    # Also create an internal application via /api/jobs/{id}/apply.
    internal_res = client.post(
        f"/api/jobs/{env['job'].id}/apply",
        json={"cover_letter": "Excited to join!"},
    )
    assert internal_res.status_code == 200, internal_res.text
    internal_id = internal_res.json()["id"]

    # Duplicate internal apply still returns 409.
    dup_res = client.post(
        f"/api/jobs/{env['job'].id}/apply",
        json={"cover_letter": "Again"},
    )
    assert dup_res.status_code == 409

    # GET /api/student/applications/jobs returns both internal and external rows.
    list_res = client.get("/api/student/applications/jobs")
    assert list_res.status_code == 200
    apps = list_res.json()["applications"]
    assert len(apps) == 3
    by_id = {a["application_id"]: a for a in apps}
    assert by_id[app1["application_id"]]["is_external"] is True
    assert by_id[app1["application_id"]]["job_title"] == "Backend Engineer"
    assert by_id[internal_id]["is_external"] is False
    assert by_id[internal_id]["job_id"] == env["job"].id
    assert by_id[internal_id]["job_title"] == "Platform Intern"
    assert by_id[internal_id]["company"] == "Acme Corp"
    assert "updated_at" in by_id[internal_id]

    # PATCH external application updates stage, metadata, and allows clearing optional fields.
    patch_ext = client.patch(
        f"/api/student/applications/{app1['application_id']}",
        json={
            "status": "interviewing",
            "external_title": "Senior Backend Engineer",
            "external_company": "Stripe Inc.",
            "external_url": "https://stripe.com/jobs/456",
            "salary_range": "$160k - $185k",
            "interview_date": "2026-12-22",
            "student_notes": "System design round",
        },
    )
    assert patch_ext.status_code == 200, patch_ext.text
    updated_ext = patch_ext.json()
    assert updated_ext["status"] == "interviewing"
    assert updated_ext["job_title"] == "Senior Backend Engineer"
    assert updated_ext["company"] == "Stripe Inc."
    assert updated_ext["interview_date"].startswith("2026-12-22")

    # Clearing interview_date with null persists as None.
    clear_res = client.patch(
        f"/api/student/applications/{app1['application_id']}",
        json={"interview_date": None, "student_notes": ""},
    )
    assert clear_res.status_code == 200, clear_res.text
    assert clear_res.json()["interview_date"] is None
    assert clear_res.json()["student_notes"] is None

    # PATCH internal application allows saving interview_date, salary_range, notes, and stage...
    patch_int = client.patch(
        f"/api/student/applications/{internal_id}",
        json={
            "status": "interviewing",
            "interview_date": "2026-12-20",
            "salary_range": "$95k",
            "student_notes": "Prepare distributed systems stories",
        },
    )
    assert patch_int.status_code == 200, patch_int.text
    assert patch_int.json()["status"] == "interviewing"
    assert patch_int.json()["interview_date"].startswith("2026-12-20")
    assert patch_int.json()["student_notes"] == "Prepare distributed systems stories"

    # ...but blocks editing external metadata on internal rows.
    bad_meta = client.patch(
        f"/api/student/applications/{internal_id}",
        json={"external_title": "Hacked Title"},
    )
    assert bad_meta.status_code == 400

    # DELETE internal application returns 409.
    del_int = client.delete(f"/api/student/applications/{internal_id}")
    assert del_int.status_code == 409

    # Another student cannot edit or delete this student's application.
    env["active_user"]["user"] = env["other_student"]
    assert client.delete(f"/api/student/applications/{app1['application_id']}").status_code == 404
    assert (
        client.patch(
            f"/api/student/applications/{app1['application_id']}",
            json={"student_notes": "nope"},
        ).status_code
        == 404
    )

    # Owner can delete external application.
    env["active_user"]["user"] = env["student"]
    del_ext = client.delete(f"/api/student/applications/{app1['application_id']}")
    assert del_ext.status_code == 200
    assert del_ext.json()["deleted_id"] == app1["application_id"]

    remaining = db.scalars(
        select(JobApplication).where(JobApplication.id == app1["application_id"])
    ).first()
    assert remaining is None

    audit = db.scalars(
        select(AuditLog).where(
            AuditLog.action == "student_external_application_delete",
            AuditLog.target_id == app1["application_id"],
        )
    ).first()
    assert audit is not None


def test_external_url_scheme_validation(env):
    client = env["client"]

    for bad_url in (
        "javascript:alert(1)",
        "ftp://example.com/job",
        "not-a-url",
        "file:///etc/passwd",
    ):
        res = client.post(
            "/api/student/applications/external",
            json={
                "external_title": "Engineer",
                "external_company": "Example",
                "external_url": bad_url,
            },
        )
        assert res.status_code == 422, f"Expected 422 for {bad_url}, got {res.status_code}"

    ok_res = client.post(
        "/api/student/applications/external",
        json={
            "external_title": "Engineer",
            "external_company": "Example",
            "external_url": "http://example.com/careers",
        },
    )
    assert ok_res.status_code == 201


def test_self_service_stage_transitions_and_guards(env):
    client = env["client"]

    create_res = client.post(
        "/api/student/applications/external",
        json={"external_title": "SWE", "external_company": "Vercel"},
    )
    app_id = create_res.json()["application_id"]

    for stage in ("under_review", "shortlisted", "interviewing", "offered"):
        res = client.patch(f"/api/student/applications/{app_id}/status", json=stage)
        assert res.status_code == 200, res.text

    # From offered -> accepted works, and withdrawing accepted is blocked (409).
    assert (
        client.patch(f"/api/student/applications/{app_id}/status", json="accepted").status_code
        == 200
    )
    assert (
        client.patch(f"/api/student/applications/{app_id}/status", json="withdrawn").status_code
        == 409
    )
