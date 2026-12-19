"""Tests for external job applications, self-service stage editing, and tracking metadata."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.api_deps import get_db
from app.auth import get_current_user
from app.config import API_MESSAGES
from app.db import (
    Applicant,
    AuditLog,
    Base,
    CreditAccount,
    Employer,
    Job,
    JobApplication,
    LLMParsedRecord,
    Upload,
    User,
)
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


def test_external_application_text_validation_on_post_and_patch(env):
    client = env["client"]

    # POST collapses internal and surrounding whitespace on title and company.
    create_res = client.post(
        "/api/student/applications/external",
        json={
            "external_title": "  Staff   Backend\tEngineer  ",
            "external_company": "  Acme\n  Labs  ",
            "external_url": "  https://acme.example.com/jobs/1  ",
            "salary_range": "  $150k - $175k  ",
            "student_notes": "  Follow up next week  ",
        },
    )
    assert create_res.status_code == 201, create_res.text
    created = create_res.json()
    app_id = created["application_id"]
    assert created["job_title"] == "Staff Backend Engineer"
    assert created["company"] == "Acme Labs"
    assert created["external_url"] == "https://acme.example.com/jobs/1"
    assert created["salary_range"] == "$150k - $175k"
    assert created["student_notes"] == "Follow up next week"

    # POST rejects whitespace-only title or company with 422 and expected message.
    for field, expected_msg in (
        ("external_title", "Job title must not be blank"),
        ("external_company", "Company name must not be blank"),
    ):
        payload = {"external_title": "Engineer", "external_company": "Acme"}
        payload[field] = "   \t\n  "
        res = client.post("/api/student/applications/external", json=payload)
        assert res.status_code == 422, res.text
        assert expected_msg in res.text

    # POST rejects explicit null for required title or company with 422.
    for field in ("external_title", "external_company"):
        payload: dict[str, object] = {"external_title": "Engineer", "external_company": "Acme"}
        payload[field] = None
        res = client.post("/api/student/applications/external", json=payload)
        assert res.status_code == 422, res.text

    # POST enforces 255-character limit (255 accepted, 256 rejected).
    max_res = client.post(
        "/api/student/applications/external",
        json={"external_title": "T" * 255, "external_company": "C" * 255},
    )
    assert max_res.status_code == 201, max_res.text
    assert max_res.json()["job_title"] == "T" * 255
    assert max_res.json()["company"] == "C" * 255

    for field in ("external_title", "external_company"):
        payload = {"external_title": "Engineer", "external_company": "Acme"}
        payload[field] = "X" * 256
        res = client.post("/api/student/applications/external", json=payload)
        assert res.status_code == 422, res.text

    # PATCH collapses internal and surrounding whitespace on title and company.
    patch_ws = client.patch(
        f"/api/student/applications/{app_id}",
        json={
            "external_title": "  Principal\t\nEngineer  ",
            "external_company": "  Beta   Corp  ",
        },
    )
    assert patch_ws.status_code == 200, patch_ws.text
    assert patch_ws.json()["job_title"] == "Principal Engineer"
    assert patch_ws.json()["company"] == "Beta Corp"

    # PATCH rejects whitespace-only title or company with 422 and expected message.
    for field, expected_msg in (
        ("external_title", "Job title must not be blank"),
        ("external_company", "Company name must not be blank"),
    ):
        res = client.patch(f"/api/student/applications/{app_id}", json={field: "   \t  "})
        assert res.status_code == 422, res.text
        assert expected_msg in res.text

    # PATCH rejects explicit null for title or company with HTTP 400 (via route guard).
    for field, expected_msg in (
        ("external_title", "Job title must not be blank"),
        ("external_company", "Company name must not be blank"),
    ):
        res = client.patch(f"/api/student/applications/{app_id}", json={field: None})
        assert res.status_code == 400, res.text
        assert res.json()["detail"] == expected_msg

    # PATCH enforces 255-character limit (255 accepted, 256 rejected with exact error text).
    patch_max = client.patch(
        f"/api/student/applications/{app_id}",
        json={"external_title": "U" * 255, "external_company": "D" * 255},
    )
    assert patch_max.status_code == 200, patch_max.text
    assert patch_max.json()["job_title"] == "U" * 255
    assert patch_max.json()["company"] == "D" * 255

    for field, expected_msg in (
        ("external_title", "Job title must be 255 characters or fewer"),
        ("external_company", "Company name must be 255 characters or fewer"),
    ):
        res = client.patch(f"/api/student/applications/{app_id}", json={field: "Y" * 256})
        assert res.status_code == 422, res.text
        assert expected_msg in res.text

    # Partial PATCH omitting external fields keeps existing values intact.
    partial_res = client.patch(
        f"/api/student/applications/{app_id}",
        json={"status": "interviewing"},
    )
    assert partial_res.status_code == 200, partial_res.text
    assert partial_res.json()["status"] == "interviewing"
    assert partial_res.json()["job_title"] == "U" * 255
    assert partial_res.json()["company"] == "D" * 255
    assert partial_res.json()["external_url"] == "https://acme.example.com/jobs/1"


def test_external_url_validation_on_patch(env):
    client = env["client"]

    create_res = client.post(
        "/api/student/applications/external",
        json={"external_title": "SWE", "external_company": "Vercel"},
    )
    assert create_res.status_code == 201, create_res.text
    app_id = create_res.json()["application_id"]

    for bad_url in (
        "javascript:alert(1)",
        "ftp://example.com/job",
        "not-a-url",
        "file:///etc/passwd",
        "https://example.com/" + "a" * 1000,
    ):
        res = client.patch(
            f"/api/student/applications/{app_id}",
            json={"external_url": bad_url},
        )
        assert res.status_code == 422, f"Expected 422 for {bad_url}, got {res.status_code}"

    ok_res = client.patch(
        f"/api/student/applications/{app_id}",
        json={"external_url": "  https://vercel.com/careers/1  "},
    )
    assert ok_res.status_code == 200, ok_res.text
    assert ok_res.json()["external_url"] == "https://vercel.com/careers/1"

    clear_null = client.patch(
        f"/api/student/applications/{app_id}",
        json={"external_url": None},
    )
    assert clear_null.status_code == 200, clear_null.text
    assert clear_null.json()["external_url"] is None


def test_student_application_update_model_fields_set():
    from app.schemas import StudentApplicationUpdate

    partial = StudentApplicationUpdate(status="interviewing")
    assert partial.model_fields_set == {"status"}

    explicit_null = StudentApplicationUpdate(external_title=None, external_company=None)
    assert explicit_null.model_fields_set == {"external_title", "external_company"}
    assert explicit_null.external_title is None
    assert explicit_null.external_company is None


def test_external_application_lazily_provisions_applicant_and_credits(env):
    client = env["client"]
    db = env["db"]

    fresh_student = User(
        id=199,
        email="fresh@example.com",
        password_hash="x",
        role="student",
        name="  Fresh Student  ",
        is_active=True,
        is_verified=True,
    )
    db.add(fresh_student)
    db.commit()
    env["active_user"]["user"] = fresh_student

    # Confirm no Applicant exists initially and internal apply still rejects with 404.
    assert (
        db.scalars(select(Applicant).where(Applicant.user_id == fresh_student.id)).first() is None
    )
    internal_before = client.post(
        f"/api/jobs/{env['job'].id}/apply",
        json={"cover_letter": "Trying internal before resume"},
    )
    assert internal_before.status_code == 404

    # Creating an external job application lazily provisions Applicant + CreditAccount.
    create_res = client.post(
        "/api/student/applications/external",
        json={
            "external_title": "Software Engineer",
            "external_company": "Stripe",
            "status": "applied",
            "salary_range": "$135k - $155k",
            "external_url": "https://stripe.com/jobs",
            "student_notes": "Applied directly",
            "cover_letter": "Excited to contribute to Stripe.",
        },
    )
    assert create_res.status_code == 201, create_res.text
    created = create_res.json()
    assert created["is_external"] is True
    assert created["job_id"] is None
    assert created["upload_id"] is None
    assert created["resume_label"] is None
    assert created["resume_filename"] is None
    assert created["cover_letter"] == "Excited to contribute to Stripe."

    applicant = db.scalars(select(Applicant).where(Applicant.user_id == fresh_student.id)).first()
    assert applicant is not None
    assert applicant.applicant_id.startswith("app_")
    assert applicant.display_name == "Fresh Student"

    credit_account = db.scalars(
        select(CreditAccount).where(CreditAccount.applicant_id == applicant.id)
    ).first()
    assert credit_account is not None
    assert credit_account.current_credits > 0

    # Lazy provisioning must not create an LLMParsedRecord or Upload row.
    assert (
        db.scalars(
            select(LLMParsedRecord).where(LLMParsedRecord.applicant_id == applicant.id)
        ).first()
        is None
    )
    assert db.scalars(select(Upload).where(Upload.applicant_id == applicant.id)).first() is None

    # Profile reports applicant_id present but parse_status=None, and AI cover letter still gates.
    profile_res = client.get("/api/student/profile")
    assert profile_res.status_code == 200, profile_res.text
    assert profile_res.json()["applicant_id"] == applicant.applicant_id
    assert profile_res.json()["parse_status"] is None

    ai_res = client.post(
        "/api/student/cover-letter/generate",
        json={"job_title": "Software Engineer", "company_name": "Stripe"},
    )
    assert ai_res.status_code == 400
    assert ai_res.json()["detail"] == API_MESSAGES["NO_PARSED_DATA"]

    # Subsequent list, status update, detail edit, and delete all succeed.
    app_id = created["application_id"]
    list_res = client.get("/api/student/applications/jobs")
    assert list_res.status_code == 200
    assert [a["application_id"] for a in list_res.json()["applications"]] == [app_id]

    status_res = client.patch(
        f"/api/student/applications/{app_id}/status",
        json="interviewing",
    )
    assert status_res.status_code == 200, status_res.text

    detail_res = client.patch(
        f"/api/student/applications/{app_id}",
        json={"student_notes": "Updated notes", "cover_letter": "Refined manual cover letter."},
    )
    assert detail_res.status_code == 200, detail_res.text
    assert detail_res.json()["student_notes"] == "Updated notes"
    assert detail_res.json()["cover_letter"] == "Refined manual cover letter."

    del_res = client.delete(f"/api/student/applications/{app_id}")
    assert del_res.status_code == 200, del_res.text


def test_external_application_lazy_applicant_display_name_fallback(env):
    client = env["client"]
    db = env["db"]

    nameless_student = User(
        id=200,
        email="noname@example.com",
        password_hash="x",
        role="student",
        name="   ",
        is_active=True,
        is_verified=True,
    )
    db.add(nameless_student)
    db.commit()
    env["active_user"]["user"] = nameless_student

    res = client.post(
        "/api/student/applications/external",
        json={"external_title": "Product Intern", "external_company": "Linear"},
    )
    assert res.status_code == 201, res.text

    applicant = db.scalars(
        select(Applicant).where(Applicant.user_id == nameless_student.id)
    ).first()
    assert applicant is not None
    assert applicant.display_name == f"Applicant {applicant.applicant_id[:8]}"
