"""Tests for student saved searches and event-driven in-app job alerts."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.api_deps import get_db  # noqa: E402
from app.auth import create_access_token  # noqa: E402
from app.db import (  # noqa: E402
    Base,
    Employer,
    Job,
    JobAlertNotification,
    SavedSearch,
    User,
)
from app.main import app  # noqa: E402
from app.routers.jobs import (  # noqa: E402
    MAX_SAVED_SEARCHES_PER_USER,
    SavedSearchCreate,
    SavedSearchUpdate,
)

STUDENT_1_ID = 101
STUDENT_2_ID = 102
ADMIN_ID = 103
EMPLOYER_USER_ID = 104

engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


def _auth_header(user: User) -> dict[str, str]:
    token = create_access_token({"sub": str(user.id), "email": user.email, "role": user.role})
    return {"Authorization": f"Bearer {token}"}


@pytest.fixture()
def env():
    Base.metadata.drop_all(bind=engine)
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()
    student1 = User(
        id=STUDENT_1_ID,
        email="student1@example.com",
        password_hash="x",
        role="student",
        name="Student One",
        is_active=True,
        is_verified=True,
    )
    student2 = User(
        id=STUDENT_2_ID,
        email="student2@example.com",
        password_hash="x",
        role="student",
        name="Student Two",
        is_active=True,
        is_verified=True,
    )
    admin = User(
        id=ADMIN_ID,
        email="admin@example.com",
        password_hash="x",
        role="admin",
        name="Admin User",
        is_active=True,
        is_verified=True,
    )
    employer_user = User(
        id=EMPLOYER_USER_ID,
        email="employer@example.com",
        password_hash="x",
        role="employer",
        name="Employer User",
        is_active=True,
        is_verified=True,
    )
    db.add_all([student1, student2, admin, employer_user])
    db.flush()

    employer = Employer(
        user_id=employer_user.id,
        company_name="Acme Robotics",
        location_city="Bengaluru",
        location_state="Karnataka",
        is_verified=True,
    )
    db.add(employer)
    db.commit()
    db.refresh(employer)

    def _override_get_db():
        session = TestingSessionLocal()
        try:
            yield session
        finally:
            session.close()

    app.dependency_overrides[get_db] = _override_get_db
    try:
        client = TestClient(app)
        yield {
            "client": client,
            "db": db,
            "student1": student1,
            "student2": student2,
            "admin": admin,
            "employer_user": employer_user,
            "employer": employer,
        }
    finally:
        app.dependency_overrides.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)


def test_saved_search_auth_and_role_guards(env):
    client = env["client"]

    # Anonymous rejected with 401
    assert client.get("/api/student/saved-searches").status_code == 401
    assert client.post("/api/student/saved-searches", json={"name": "Test"}).status_code == 401
    assert client.get("/api/student/notifications").status_code == 401

    # Non-student roles rejected with 403
    for non_student in (env["admin"], env["employer_user"]):
        headers = _auth_header(non_student)
        assert client.get("/api/student/saved-searches", headers=headers).status_code == 403
        assert (
            client.post(
                "/api/student/saved-searches",
                json={"name": "Forbidden"},
                headers=headers,
            ).status_code
            == 403
        )
        assert client.get("/api/student/notifications", headers=headers).status_code == 403


def test_saved_search_crud_ownership_and_limit(env):
    client = env["client"]
    h1 = _auth_header(env["student1"])
    h2 = _auth_header(env["student2"])

    # Create
    res = client.post(
        "/api/student/saved-searches",
        json={
            "name": "Remote React",
            "q": "React",
            "location": "Bengaluru",
            "work_type": "remote",
            "sort": "relevance",
            "alerts_enabled": True,
        },
        headers=h1,
    )
    assert res.status_code == 201, res.text
    created = res.json()["saved_search"]
    search_id = created["id"]
    assert created["name"] == "Remote React"
    assert created["q"] == "React"
    assert created["location"] == "Bengaluru"
    assert created["work_type"] == "remote"
    assert created["sort"] == "relevance"
    assert created["alerts_enabled"] is True

    # List returns only student1's searches
    list1 = client.get("/api/student/saved-searches", headers=h1)
    assert list1.status_code == 200
    assert len(list1.json()["saved_searches"]) == 1
    assert list1.json()["limit"] == MAX_SAVED_SEARCHES_PER_USER

    list2 = client.get("/api/student/saved-searches", headers=h2)
    assert list2.status_code == 200
    assert list2.json()["saved_searches"] == []

    # Cross-user update and delete forbidden (403); missing id is 404
    assert (
        client.patch(
            f"/api/student/saved-searches/{search_id}",
            json={"alerts_enabled": False},
            headers=h2,
        ).status_code
        == 403
    )
    assert client.delete(f"/api/student/saved-searches/{search_id}", headers=h2).status_code == 403
    assert client.delete("/api/student/saved-searches/99999", headers=h1).status_code == 404

    # Owner update
    patch_res = client.patch(
        f"/api/student/saved-searches/{search_id}",
        json={"alerts_enabled": False, "name": "Muted React"},
        headers=h1,
    )
    assert patch_res.status_code == 200
    assert patch_res.json()["saved_search"]["alerts_enabled"] is False
    assert patch_res.json()["saved_search"]["name"] == "Muted React"

    # Enforce per-student limit (10)
    for idx in range(MAX_SAVED_SEARCHES_PER_USER - 1):
        r = client.post(
            "/api/student/saved-searches",
            json={"name": f"Search {idx}"},
            headers=h1,
        )
        assert r.status_code == 201, r.text

    over_limit = client.post(
        "/api/student/saved-searches",
        json={"name": "Too Many"},
        headers=h1,
    )
    assert over_limit.status_code == 400
    assert str(MAX_SAVED_SEARCHES_PER_USER) in over_limit.json()["detail"]

    # Owner delete frees up a slot
    del_res = client.delete(f"/api/student/saved-searches/{search_id}", headers=h1)
    assert del_res.status_code == 200
    assert del_res.json() == {"deleted": True, "id": search_id}


def test_approval_dispatches_alerts_with_matching_parity_and_deduplication(env):
    client = env["client"]
    db = env["db"]
    h1 = _auth_header(env["student1"])
    h2 = _auth_header(env["student2"])
    admin_headers = _auth_header(env["admin"])

    # Student 1 creates TWO overlapping saved searches that will both match the approved job
    # (one matching via required_skills + location_state + work_type, one matching via company name).
    r1 = client.post(
        "/api/student/saved-searches",
        json={
            "name": "Karnataka Rust Remote",
            "q": "Rust",
            "location": "Karnataka",
            "work_type": "remote",
            "alerts_enabled": True,
        },
        headers=h1,
    )
    assert r1.status_code == 201
    r2 = client.post(
        "/api/student/saved-searches",
        json={
            "name": "Acme Roles",
            "q": "Acme Robotics",
            "work_type": "remote",
            "alerts_enabled": True,
        },
        headers=h1,
    )
    assert r2.status_code == 201

    # Student 2 creates a matching search with alerts DISABLED and a non-matching enabled search
    r3 = client.post(
        "/api/student/saved-searches",
        json={
            "name": "Muted Rust",
            "q": "Rust",
            "alerts_enabled": False,
        },
        headers=h2,
    )
    assert r3.status_code == 201
    r4 = client.post(
        "/api/student/saved-searches",
        json={
            "name": "On-site Python",
            "q": "Python",
            "work_type": "on-site",
            "alerts_enabled": True,
        },
        headers=h2,
    )
    assert r4.status_code == 201

    pending_job = Job(
        employer_id=env["employer"].id,
        title="Systems Engineer",
        description="Build low-latency robotics firmware.",
        location_city="Bengaluru",
        location_state="Karnataka",
        work_type="remote",
        required_skills=[{"name": "Rust", "level": "advanced"}],
        status="pending",
    )
    db.add(pending_job)
    db.commit()
    db.refresh(pending_job)

    # Approve via admin endpoint
    approve_res = client.post(f"/api/admin/jobs/{pending_job.id}/approve", headers=admin_headers)
    assert approve_res.status_code == 200, approve_res.text
    assert approve_res.json() == {"id": pending_job.id, "status": "approved"}

    # Parity check: GET /api/jobs with student1's first search criteria returns the approved job
    jobs_res = client.get(
        "/api/jobs",
        params={"q": "Rust", "location": "Karnataka", "work_type": "remote"},
    )
    assert jobs_res.status_code == 200
    assert [j["id"] for j in jobs_res.json()["jobs"]] == [pending_job.id]

    # Student 1 gets exactly ONE deduplicated alert (despite 2 matching searches)
    notif1 = client.get("/api/student/notifications", headers=h1)
    assert notif1.status_code == 200
    payload1 = notif1.json()
    assert payload1["unread_count"] == 1
    assert len(payload1["notifications"]) == 1
    alert = payload1["notifications"][0]
    assert alert["job_id"] == pending_job.id
    assert alert["is_read"] is False
    assert "Systems Engineer" in alert["title"]
    assert "Acme Robotics" in alert["body"]

    # Student 2 gets ZERO alerts (one search muted, one non-matching)
    notif2 = client.get("/api/student/notifications", headers=h2)
    assert notif2.status_code == 200
    assert notif2.json() == {"notifications": [], "unread_count": 0}

    # Student 2 cannot mark Student 1's notification as read
    assert (
        client.post(f"/api/student/notifications/{alert['id']}/read", headers=h2).status_code == 403
    )

    # Student 1 marks notification read
    read_res = client.post(f"/api/student/notifications/{alert['id']}/read", headers=h1)
    assert read_res.status_code == 200
    assert read_res.json()["is_read"] is True
    assert read_res.json()["read_at"] is not None

    # Unread count is now 0
    notif1_after = client.get("/api/student/notifications", headers=h1)
    assert notif1_after.json()["unread_count"] == 0


def test_disabling_or_deleting_saved_search_stops_future_alerts(env):
    client = env["client"]
    db = env["db"]
    h1 = _auth_header(env["student1"])
    admin_headers = _auth_header(env["admin"])

    res = client.post(
        "/api/student/saved-searches",
        json={"name": "Go Backend", "q": "Golang", "alerts_enabled": True},
        headers=h1,
    )
    search_id = res.json()["saved_search"]["id"]

    # Toggle alerts off
    toggle = client.patch(
        f"/api/student/saved-searches/{search_id}",
        json={"alerts_enabled": False},
        headers=h1,
    )
    assert toggle.status_code == 200

    job1 = Job(
        employer_id=env["employer"].id,
        title="Golang Engineer",
        description="Write Go services.",
        location_city="Bengaluru",
        work_type="remote",
        status="pending",
    )
    db.add(job1)
    db.commit()
    db.refresh(job1)

    assert (
        client.post(f"/api/admin/jobs/{job1.id}/approve", headers=admin_headers).status_code == 200
    )
    assert client.get("/api/student/notifications", headers=h1).json()["notifications"] == []

    # Re-enable and then delete search -> still no alerts on subsequent approval
    assert (
        client.patch(
            f"/api/student/saved-searches/{search_id}",
            json={"alerts_enabled": True},
            headers=h1,
        ).status_code
        == 200
    )
    assert client.delete(f"/api/student/saved-searches/{search_id}", headers=h1).status_code == 200

    job2 = Job(
        employer_id=env["employer"].id,
        title="Senior Golang Engineer",
        description="Write distributed Go services.",
        location_city="Bengaluru",
        work_type="remote",
        status="pending",
    )
    db.add(job2)
    db.commit()
    db.refresh(job2)

    assert (
        client.post(f"/api/admin/jobs/{job2.id}/approve", headers=admin_headers).status_code == 200
    )
    assert client.get("/api/student/notifications", headers=h1).json()["notifications"] == []


def test_read_all_marks_all_unread_notifications_read(env):
    client = env["client"]
    db = env["db"]
    h1 = _auth_header(env["student1"])
    admin_headers = _auth_header(env["admin"])

    assert (
        client.post(
            "/api/student/saved-searches",
            json={"name": "All Remote", "work_type": "remote", "alerts_enabled": True},
            headers=h1,
        ).status_code
        == 201
    )

    jobs = [
        Job(
            employer_id=env["employer"].id,
            title=f"Remote Role {i}",
            description="Remote role",
            work_type="remote",
            status="pending",
        )
        for i in range(2)
    ]
    db.add_all(jobs)
    db.commit()
    for job in jobs:
        db.refresh(job)
        assert (
            client.post(f"/api/admin/jobs/{job.id}/approve", headers=admin_headers).status_code
            == 200
        )

    before = client.get("/api/student/notifications", headers=h1).json()
    assert before["unread_count"] == 2

    read_all = client.post("/api/student/notifications/read-all", headers=h1)
    assert read_all.status_code == 200
    assert read_all.json() == {"updated": 2}

    after = client.get("/api/student/notifications", headers=h1).json()
    assert after["unread_count"] == 0
    assert all(n["is_read"] is True for n in after["notifications"])


def test_approval_succeeds_even_if_alert_dispatch_fails(env, monkeypatch):
    client = env["client"]
    db = env["db"]
    admin_headers = _auth_header(env["admin"])

    db.add(SavedSearch(user_id=STUDENT_1_ID, name="Any", alerts_enabled=True))
    pending_job = Job(
        employer_id=env["employer"].id,
        title="Platform Engineer",
        description="Own infrastructure.",
        work_type="remote",
        status="pending",
    )
    db.add(pending_job)
    db.commit()
    db.refresh(pending_job)

    from app.services import job_alerts as job_alerts_service

    def _boom(*_args, **_kwargs):
        raise RuntimeError("simulated alert dispatch failure")

    monkeypatch.setattr(job_alerts_service, "build_job_filter_clauses", _boom)

    # Background task exception must be contained and never fail or roll back job approval.
    approve_res = client.post(f"/api/admin/jobs/{pending_job.id}/approve", headers=admin_headers)
    assert approve_res.status_code == 200, approve_res.text
    assert approve_res.json() == {"id": pending_job.id, "status": "approved"}

    db.expire_all()
    refreshed = db.scalars(select(Job).where(Job.id == pending_job.id)).first()
    assert refreshed is not None
    assert refreshed.status == "approved"
    assert db.scalars(select(JobAlertNotification)).all() == []


def test_saved_search_create_validators():
    # Whitespace trimming on name and optional text fields
    created = SavedSearchCreate(
        name="  Remote React  ",
        q="  React  ",
        location="  Bengaluru  ",
        work_type="  remote  ",
    )
    assert created.name == "Remote React"
    assert created.q == "React"
    assert created.location == "Bengaluru"
    assert created.work_type == "remote"
    assert created.sort == "recent"
    assert created.alerts_enabled is True

    # Blank / whitespace-only optional fields collapse to None before Literal/max_length checks
    blank_optionals = SavedSearchCreate(
        name="Any",
        q="   ",
        location=" " * 150,
        work_type="   ",
    )
    assert blank_optionals.q is None
    assert blank_optionals.location is None
    assert blank_optionals.work_type is None

    # Explicit None optional fields remain None
    none_optionals = SavedSearchCreate(name="Any", q=None, location=None, work_type=None)
    assert none_optionals.q is None
    assert none_optionals.location is None
    assert none_optionals.work_type is None

    # Blank / whitespace-only name rejected with custom error message
    with pytest.raises(ValidationError, match="Saved search name cannot be blank"):
        SavedSearchCreate(name="   ")

    # None name rejected by str type check before _clean_name runs
    with pytest.raises(ValidationError):
        SavedSearchCreate(name=None)  # type: ignore[arg-type]

    # Invalid work_type rejected
    with pytest.raises(ValidationError):
        SavedSearchCreate(name="Any", work_type="contract")  # type: ignore[arg-type]

    # Extra fields forbidden
    with pytest.raises(ValidationError):
        SavedSearchCreate(name="Any", unexpected="value")  # type: ignore[call-arg]


def test_saved_search_update_validators():
    # Whitespace trimming and partial-update model_fields_set semantics
    updated = SavedSearchUpdate(
        name="  Updated Name  ",
        q="  Python  ",
        location="  Hyderabad  ",
        work_type="  hybrid  ",
    )
    assert updated.name == "Updated Name"
    assert updated.q == "Python"
    assert updated.location == "Hyderabad"
    assert updated.work_type == "hybrid"
    assert updated.model_fields_set == {"name", "q", "location", "work_type"}

    # Omitted fields stay unset; explicit None name and blank optional fields normalize to None
    cleared = SavedSearchUpdate(name=None, q="   ", location="", work_type="   ")
    assert cleared.name is None
    assert cleared.q is None
    assert cleared.location is None
    assert cleared.work_type is None
    assert cleared.model_fields_set == {"name", "q", "location", "work_type"}

    # Empty payload leaves all fields unset
    empty = SavedSearchUpdate()
    assert empty.model_fields_set == set()

    # Blank / whitespace-only name rejected with custom error message
    with pytest.raises(ValidationError, match="Saved search name cannot be blank"):
        SavedSearchUpdate(name="   ")

    # Invalid work_type rejected
    with pytest.raises(ValidationError):
        SavedSearchUpdate(work_type="freelance")  # type: ignore[arg-type]

    # Extra fields forbidden
    with pytest.raises(ValidationError):
        SavedSearchUpdate(unexpected="value")  # type: ignore[call-arg]
def test_comma_separated_skills_match_in_jobs_listing_and_alerts(env):
    client = env["client"]
    db = env["db"]
    h1 = _auth_header(env["student1"])
    h2 = _auth_header(env["student2"])
    admin_headers = _auth_header(env["admin"])

    # Student 1 subscribes to a comma-separated multi-skill query
    r1 = client.post(
        "/api/student/saved-searches",
        json={
            "name": "Python + React Remote",
            "q": "Python, React",
            "work_type": "remote",
            "alerts_enabled": True,
        },
        headers=h1,
    )
    assert r1.status_code == 201, r1.text

    # Student 2 subscribes to a query where one required skill is missing from the job
    r2 = client.post(
        "/api/student/saved-searches",
        json={
            "name": "Python + Go Remote",
            "q": "Python, Go",
            "work_type": "remote",
            "alerts_enabled": True,
        },
        headers=h2,
    )
    assert r2.status_code == 201, r2.text

    # Job has React and Python in reverse order in required_skills, and neither in title/description
    pending_job = Job(
        employer_id=env["employer"].id,
        title="Full Stack Engineer",
        description="Build modern web applications and APIs.",
        location_city="Bengaluru",
        location_state="Karnataka",
        work_type="remote",
        required_skills=[
            {"name": "React", "level": "intermediate"},
            {"name": "Python", "level": "advanced"},
        ],
        status="pending",
    )
    db.add(pending_job)
    db.commit()
    db.refresh(pending_job)

    approve_res = client.post(f"/api/admin/jobs/{pending_job.id}/approve", headers=admin_headers)
    assert approve_res.status_code == 200, approve_res.text

    # GET /api/jobs matches regardless of skill order in the query
    for q_val in ("Python, React", "React, Python", "python,react"):
        jobs_res = client.get("/api/jobs", params={"q": q_val, "work_type": "remote"})
        assert jobs_res.status_code == 200
        assert [j["id"] for j in jobs_res.json()["jobs"]] == [pending_job.id]

    # Missing one required skill does not match
    no_match_res = client.get("/api/jobs", params={"q": "Python, Go", "work_type": "remote"})
    assert no_match_res.status_code == 200
    assert no_match_res.json()["jobs"] == []

    # Post-approval alert dispatch matches Student 1 and excludes Student 2
    notif1 = client.get("/api/student/notifications", headers=h1)
    assert notif1.status_code == 200
    assert notif1.json()["unread_count"] == 1
    assert notif1.json()["notifications"][0]["job_id"] == pending_job.id

    notif2 = client.get("/api/student/notifications", headers=h2)
    assert notif2.status_code == 200
    assert notif2.json() == {"notifications": [], "unread_count": 0}


def test_comma_query_union_semantics_single_keyword_and_skill_cap(env):
    from app.routers.jobs import MAX_SKILL_FILTERS

    client = env["client"]
    db = env["db"]

    title_job = Job(
        employer_id=env["employer"].id,
        title="Staff Engineer, Infrastructure",
        description="Own distributed compute clusters.",
        location_city="Bengaluru",
        work_type="remote",
        required_skills=[{"name": "Rust", "level": "advanced"}],
        status="approved",
    )
    many_skills = [{"name": f"Skill{i}", "level": "intermediate"} for i in range(MAX_SKILL_FILTERS)]
    capped_job = Job(
        employer_id=env["employer"].id,
        title="Polyglot Developer",
        description="Work across many stacks.",
        location_city="Bengaluru",
        work_type="remote",
        required_skills=many_skills,
        status="approved",
    )
    db.add_all([title_job, capped_job])
    db.commit()
    db.refresh(title_job)
    db.refresh(capped_job)

    # Union semantics: comma-containing literal title still matches via substring fallback
    comma_title_res = client.get("/api/jobs", params={"q": "Staff Engineer, Infrastructure"})
    assert comma_title_res.status_code == 200
    assert [j["id"] for j in comma_title_res.json()["jobs"]] == [title_job.id]

    # Single-keyword searches for title, description, company, and skill still match
    for q_val in ("Staff", "distributed compute", "Acme Robotics", "Rust"):
        res = client.get("/api/jobs", params={"q": q_val})
        assert res.status_code == 200
        assert title_job.id in [j["id"] for j in res.json()["jobs"]]

    # Punctuation-only comma query must not match arbitrary jobs
    commas_only = client.get("/api/jobs", params={"q": ",,,"})
    assert commas_only.status_code == 200
    assert commas_only.json()["jobs"] == []

    # More than MAX_SKILL_FILTERS tokens in q are capped at MAX_SKILL_FILTERS without error
    over_cap_query = ", ".join([f"Skill{i}" for i in range(MAX_SKILL_FILTERS)] + ["NonExistent11"])
    capped_res = client.get("/api/jobs", params={"q": over_cap_query})
    assert capped_res.status_code == 200
    assert [j["id"] for j in capped_res.json()["jobs"]] == [capped_job.id]
