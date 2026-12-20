"""Tests for external job applications, self-service stage editing, and tracking metadata."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event, select
from sqlalchemy.exc import InvalidRequestError
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.api_deps import get_db
from app.auth import get_current_user
from app.core.time import utcnow
from app.db import (
    Applicant,
    AuditLog,
    Base,
    Employer,
    ExternalJobSource,
    Job,
    JobApplication,
    Upload,
    User,
)
from app.main import app
from app.routers.profile import _student_application_base_select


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


def _extract_select_clause(sql: str) -> str:
    normalized = " ".join(sql.split())
    upper = normalized.upper()
    start = upper.index("SELECT ") + len("SELECT ")
    end = upper.index(" FROM ")
    return normalized[start:end]


def test_student_application_queries_project_only_serialized_columns():
    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)
    Session = sessionmaker(autocommit=False, autoflush=False, bind=engine)

    now = utcnow()
    with Session() as seed_db:
        student = User(
            id=101,
            email="student-proj@example.com",
            password_hash="x",
            role="student",
            name="Projection Student",
            is_active=True,
            is_verified=True,
        )
        employer_user = User(
            id=102,
            email="emp-proj@example.com",
            password_hash="x",
            role="employer",
            name="Employer",
            is_active=True,
            is_verified=True,
        )
        seed_db.add_all([student, employer_user])
        seed_db.flush()

        applicant = Applicant(
            id=201,
            applicant_id="app_proj_101",
            user_id=student.id,
            display_name="Projection Student",
        )
        employer = Employer(
            id=301,
            user_id=employer_user.id,
            company_name="Acme Corp",
            description="E" * 4096,
            website="https://acme.example.com",
            is_verified=True,
        )
        seed_db.add_all([applicant, employer])
        seed_db.flush()

        upload = Upload(
            id=501,
            applicant_id=applicant.id,
            file_name="resume_2026.pdf",
            file_type="resume",
            storage_path="/tmp/resume_2026.pdf",
            file_hash="abc123",
            label="Backend Resume",
            is_primary=True,
        )
        internal_job = Job(
            id=401,
            employer_id=employer.id,
            title="Platform Intern",
            description="D" * 16384,
            location_city="Bengaluru",
            location_state="KA",
            work_type="hybrid",
            required_skills=[{"name": "Python", "level": "advanced"}],
            optional_skills=[{"name": "SQL", "level": "intermediate"}],
            status="approved",
            source_type="internal",
            experience_tier="intern",
        )
        external_job = Job(
            id=402,
            employer_id=employer.id,
            title="Cloud Engineer",
            description="X" * 16384,
            location_city="Remote",
            location_state=None,
            work_type="remote",
            required_skills=[{"name": "Go", "level": "advanced"}],
            status="approved",
            source_type="external",
            experience_tier="fresher",
        )
        seed_db.add_all([upload, internal_job, external_job])
        seed_db.flush()

        ext_source = ExternalJobSource(
            job_id=external_job.id,
            ats_type="greenhouse",
            board_token="acme",
            external_job_id="ext-402",
            apply_url="https://boards.greenhouse.io/acme/jobs/402",
            locations=["Bengaluru, India", "Remote"],
            description_html="<p>" + ("H" * 16384) + "</p>",
            compensation_text="INR 18-24 LPA",
            is_india_eligible=True,
            experience_tier="fresher",
            first_seen_at=now,
            last_seen_at=now,
            content_hash="hash402",
            is_active=True,
        )
        internal_app = JobApplication(
            id=601,
            applicant_id=applicant.id,
            user_id=student.id,
            job_id=internal_job.id,
            upload_id=upload.id,
            cover_letter="Internal cover letter",
            status="applied",
            employer_notes="Private recruiter notes",
            student_notes="Follow up Friday",
            salary_range="15 LPA",
            applied_at=now,
            updated_at=now,
        )
        external_ats_app = JobApplication(
            id=602,
            applicant_id=applicant.id,
            user_id=student.id,
            job_id=external_job.id,
            status="in_progress",
            notes="Clicked through",
            clicked_at=now,
            applied_at=None,
            updated_at=now,
        )
        manual_ext_app = JobApplication(
            id=603,
            applicant_id=applicant.id,
            user_id=student.id,
            job_id=None,
            external_title="Staff SRE",
            external_company="Stripe",
            external_url="https://stripe.com/jobs/sre",
            status="interviewing",
            student_notes="Prep distributed tracing",
            applied_at=now,
            updated_at=now,
        )
        seed_db.add_all([ext_source, internal_app, external_ats_app, manual_ext_app])
        seed_db.commit()

    executed_sql: list[str] = []

    @event.listens_for(engine, "before_cursor_execute")
    def _capture_sql(_conn, _cursor, statement, _parameters, _context, _executemany):
        executed_sql.append(statement)

    def override_db():
        with Session() as req_db:
            yield req_db

    def override_user():
        return User(
            id=101,
            email="student-proj@example.com",
            password_hash="x",
            role="student",
            name="Projection Student",
            is_active=True,
            is_verified=True,
        )

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user

    forbidden_columns = (
        "jobs.description",
        "jobs.required_skills",
        "jobs.optional_skills",
        "jobs.rejection_reason",
        "employers.description",
        "external_job_sources.description_html",
        "external_job_sources.compensation_text",
        "external_job_sources.locations",
        "job_applications.employer_notes",
    )

    try:
        client = TestClient(app)

        for endpoint in ("/api/student/applications/jobs", "/api/me/applications"):
            executed_sql.clear()
            res = client.get(endpoint)
            assert res.status_code == 200, res.text
            payload = res.json()
            assert payload["total"] == 3
            by_id = {item["application_id"]: item for item in payload["applications"]}

            assert by_id[601]["job_title"] == "Platform Intern"
            assert by_id[601]["company"] == "Acme Corp"
            assert by_id[601]["company_id"] == 301
            assert by_id[601]["source_type"] == "internal"
            assert by_id[601]["job_is_active"] is True
            assert by_id[601]["location_city"] == "Bengaluru"
            assert by_id[601]["location_state"] == "KA"
            assert by_id[601]["work_type"] == "hybrid"
            assert by_id[601]["experience_tier"] == "intern"
            assert by_id[601]["resume_label"] == "Backend Resume"
            assert by_id[601]["resume_filename"] == "resume_2026.pdf"

            assert by_id[602]["job_title"] == "Cloud Engineer"
            assert by_id[602]["source_type"] == "external"
            assert by_id[602]["is_external"] is False
            assert by_id[602]["apply_url"] == "https://boards.greenhouse.io/acme/jobs/402"
            assert by_id[602]["job_is_active"] is True
            assert by_id[602]["resume_label"] is None

            assert by_id[603]["is_external"] is True
            assert by_id[603]["job_id"] is None
            assert by_id[603]["job_title"] == "Staff SRE"
            assert by_id[603]["company"] == "Stripe"
            assert by_id[603]["apply_url"] == "https://stripe.com/jobs/sre"
            assert by_id[603]["job_is_active"] is None

            app_selects = [
                sql for sql in executed_sql if "FROM job_applications" in sql and "JOIN jobs" in sql
            ]
            assert len(app_selects) == 1
            select_clause = _extract_select_clause(app_selects[0])
            selected_cols = [col.strip() for col in select_clause.split(",")]
            assert len(selected_cols) == 34
            for forbidden in forbidden_columns:
                assert forbidden not in select_clause, f"{forbidden} unexpectedly selected"

        # PATCH must also project columns and must not lazily reload joined tables after commit.
        executed_sql.clear()
        patch_res = client.patch(
            "/api/student/applications/602",
            json={"status": "applied", "student_notes": "Submitted via Greenhouse"},
        )
        assert patch_res.status_code == 200, patch_res.text
        patched = patch_res.json()
        assert patched["status"] == "applied"
        assert patched["student_notes"] == "Submitted via Greenhouse"
        assert patched["job_title"] == "Cloud Engineer"
        assert patched["company"] == "Acme Corp"
        assert patched["apply_url"] == "https://boards.greenhouse.io/acme/jobs/402"
        assert patched["job_is_active"] is True

        patch_join_selects = [
            sql for sql in executed_sql if "FROM job_applications" in sql and "JOIN jobs" in sql
        ]
        assert len(patch_join_selects) == 1
        patch_select_clause = _extract_select_clause(patch_join_selects[0])
        assert len([col.strip() for col in patch_select_clause.split(",")]) == 34
        for forbidden in forbidden_columns:
            assert forbidden not in patch_select_clause

        # No post-commit lazy reload queries against joined read-only tables.
        for joined_table in (
            "FROM jobs ",
            "FROM employers ",
            "FROM uploads ",
            "FROM external_job_sources ",
        ):
            assert not any(joined_table in sql for sql in executed_sql), (
                f"Unexpected lazy reload on {joined_table.strip()}: {executed_sql}"
            )
        # Refresh on job_applications itself must also omit employer_notes.
        refresh_selects = [
            sql for sql in executed_sql if "FROM job_applications" in sql and "JOIN jobs" not in sql
        ]
        for refresh_sql in refresh_selects:
            assert "employer_notes" not in _extract_select_clause(refresh_sql)

        # Verify raiseload=True prevents accidental access to deferred blobs.
        with Session() as check_db:
            _, loaded_job, _, _, loaded_ext = check_db.execute(
                _student_application_base_select().where(JobApplication.id == 602)
            ).first()
            with pytest.raises(InvalidRequestError):
                _ = loaded_job.description
            with pytest.raises(InvalidRequestError):
                _ = loaded_ext.description_html
    finally:
        app.dependency_overrides.clear()
        engine.dispose()
