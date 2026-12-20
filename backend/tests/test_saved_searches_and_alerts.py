"""Tests for student saved searches and event-driven in-app job alerts."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError
from sqlalchemy import create_engine, event, select
from sqlalchemy.orm import Session, joinedload, sessionmaker
from sqlalchemy.pool import QueuePool, StaticPool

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

    monkeypatch.setattr(job_alerts_service, "job_matches_search_criteria", _boom)

    # Alert dispatch exception must be contained and never fail or roll back job approval.
    approve_res = client.post(f"/api/admin/jobs/{pending_job.id}/approve", headers=admin_headers)
    assert approve_res.status_code == 200, approve_res.text
    assert approve_res.json() == {"id": pending_job.id, "status": "approved"}

    db.expire_all()
    refreshed = db.scalars(select(Job).where(Job.id == pending_job.id)).first()
    assert refreshed is not None
    assert refreshed.status == "approved"
    assert db.scalars(select(JobAlertNotification)).all() == []


def test_approval_succeeds_even_if_notification_insert_fails(env, monkeypatch):
    client = env["client"]
    db = env["db"]
    admin_headers = _auth_header(env["admin"])

    db.add(SavedSearch(user_id=STUDENT_1_ID, name="Any", alerts_enabled=True))
    pending_job = Job(
        employer_id=env["employer"].id,
        title="Infrastructure Engineer",
        description="Own cloud infrastructure.",
        work_type="remote",
        status="pending",
    )
    db.add(pending_job)
    db.commit()
    db.refresh(pending_job)

    from app.services import job_alerts as job_alerts_service

    def _boom_copy(*_args, **_kwargs):
        raise RuntimeError("simulated notification insert failure")

    monkeypatch.setattr(job_alerts_service, "_format_alert_copy", _boom_copy)

    approve_res = client.post(f"/api/admin/jobs/{pending_job.id}/approve", headers=admin_headers)
    assert approve_res.status_code == 200, approve_res.text
    assert approve_res.json() == {"id": pending_job.id, "status": "approved"}

    db.expire_all()
    refreshed = db.scalars(select(Job).where(Job.id == pending_job.id)).first()
    assert refreshed is not None
    assert refreshed.status == "approved"
    assert db.scalars(select(JobAlertNotification)).all() == []


def test_approval_query_count_is_constant_with_50_distinct_saved_searches(env):
    client = env["client"]
    db = env["db"]
    admin_headers = _auth_header(env["admin"])

    def _approve_and_count_queries(job: Job) -> int:
        executed: list[str] = []

        def _before_cursor_execute(_conn, _cursor, statement, _params, _context, _executemany):
            executed.append(statement)

        event.listen(engine, "before_cursor_execute", _before_cursor_execute)
        try:
            res = client.post(f"/api/admin/jobs/{job.id}/approve", headers=admin_headers)
            assert res.status_code == 200, res.text
        finally:
            event.remove(engine, "before_cursor_execute", _before_cursor_execute)
        return len(executed)

    # Baseline: 1 active saved search that matches the job
    db.add(
        SavedSearch(
            user_id=STUDENT_1_ID,
            name="Search 0",
            q="Rust",
            location="Karnataka",
            work_type="remote",
            alerts_enabled=True,
        )
    )
    job1 = Job(
        employer_id=env["employer"].id,
        title="Rust Systems Engineer 1",
        description="Build robotics firmware.",
        location_city="Bengaluru",
        location_state="Karnataka",
        work_type="remote",
        required_skills=[{"name": "Rust", "level": "advanced"}],
        status="pending",
    )
    db.add(job1)
    db.commit()
    db.refresh(job1)

    queries_with_1 = _approve_and_count_queries(job1)

    # Add 49 more distinct active saved searches (50 distinct criteria tuples total)
    for idx in range(1, 50):
        db.add(
            SavedSearch(
                user_id=STUDENT_2_ID if idx % 2 else STUDENT_1_ID,
                name=f"Search {idx}",
                q=f"NonMatchingSkill{idx}",
                location=f"City{idx}",
                work_type="hybrid" if idx % 2 else "on-site",
                alerts_enabled=True,
            )
        )
    job2 = Job(
        employer_id=env["employer"].id,
        title="Rust Systems Engineer 2",
        description="Build robotics firmware.",
        location_city="Bengaluru",
        location_state="Karnataka",
        work_type="remote",
        required_skills=[{"name": "Rust", "level": "advanced"}],
        status="pending",
    )
    db.add(job2)
    db.commit()
    db.refresh(job2)

    queries_with_50 = _approve_and_count_queries(job2)

    assert queries_with_50 == queries_with_1
    assert queries_with_50 <= 12

    # Verify the matching student still received an alert for job2
    notifs = db.scalars(
        select(JobAlertNotification).where(JobAlertNotification.job_id == job2.id)
    ).all()
    assert len(notifs) == 1
    assert notifs[0].user_id == STUDENT_1_ID


def test_approval_uses_single_database_session_and_connection(tmp_path, monkeypatch):
    # Use a real file-backed SQLite QueuePool with pool_size=1, max_overflow=0 so a second
    # concurrent connection checkout immediately raises TimeoutError.
    db_file = tmp_path / "single_conn.db"
    pool_engine = create_engine(
        f"sqlite:///{db_file}",
        connect_args={"check_same_thread": False},
        poolclass=QueuePool,
        pool_size=1,
        max_overflow=0,
        pool_timeout=1,
    )
    PoolSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=pool_engine)
    Base.metadata.create_all(bind=pool_engine)

    try:
        setup_db = PoolSessionLocal()
        try:
            student = User(
                id=STUDENT_1_ID,
                email="student1@example.com",
                password_hash="x",
                role="student",
                name="Student One",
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
            setup_db.add_all([student, admin, employer_user])
            setup_db.flush()

            employer = Employer(
                user_id=employer_user.id,
                company_name="Acme Robotics",
                location_city="Bengaluru",
                location_state="Karnataka",
                is_verified=True,
            )
            setup_db.add(employer)
            setup_db.flush()

            setup_db.add(
                SavedSearch(
                    user_id=student.id,
                    name="Remote Rust",
                    q="Rust",
                    work_type="remote",
                    alerts_enabled=True,
                )
            )
            pending_job = Job(
                employer_id=employer.id,
                title="Rust Engineer",
                description="Write fast systems.",
                work_type="remote",
                status="pending",
            )
            setup_db.add(pending_job)
            setup_db.commit()
            job_id = pending_job.id
            admin_headers = _auth_header(admin)
        finally:
            setup_db.close()

        def _override_get_db():
            session = PoolSessionLocal()
            try:
                yield session
            finally:
                session.close()

        app.dependency_overrides[get_db] = _override_get_db
        sessions_created = 0
        orig_session_init = Session.__init__

        def _counting_session_init(self, *args, **kwargs):
            nonlocal sessions_created
            sessions_created += 1
            return orig_session_init(self, *args, **kwargs)

        monkeypatch.setattr(Session, "__init__", _counting_session_init)
        try:
            client = TestClient(app)
            res = client.post(f"/api/admin/jobs/{job_id}/approve", headers=admin_headers)
            assert res.status_code == 200, res.text
            assert res.json() == {"id": job_id, "status": "approved"}
        finally:
            monkeypatch.setattr(Session, "__init__", orig_session_init)
            app.dependency_overrides.clear()

        assert sessions_created == 1

        verify_db = PoolSessionLocal()
        try:
            alerts = verify_db.scalars(
                select(JobAlertNotification).where(JobAlertNotification.job_id == job_id)
            ).all()
            assert len(alerts) == 1
            assert alerts[0].user_id == STUDENT_1_ID
        finally:
            verify_db.close()
    finally:
        pool_engine.dispose()


def test_in_memory_matcher_parity_with_get_jobs(env):
    from app.services.job_alerts import job_matches_search_criteria

    client = env["client"]
    db = env["db"]

    job_normal = Job(
        employer_id=env["employer"].id,
        title="Systems Engineer",
        description="Build low-latency robotics firmware.",
        location_city="Bengaluru",
        location_state="Karnataka",
        work_type="remote",
        required_skills=[{"name": "Rust", "level": "advanced"}],
        status="approved",
    )
    job_wildcards = Job(
        employer_id=env["employer"].id,
        title="100% C_Sharp\\Core Engineer",
        description="50_percent growth \\ fast",
        location_city="New_York",
        location_state="NY%",
        work_type="hybrid",
        required_skills=[{"name": "C_Sharp\\Core", "level": "100%"}],
        status="approved",
    )
    job_nulls = Job(
        employer_id=env["employer"].id,
        title="Generalist",
        description=None,
        location_city=None,
        location_state=None,
        work_type="on-site",
        status="approved",
    )
    db.add_all([job_normal, job_wildcards, job_nulls])
    db.commit()

    loaded_jobs = db.scalars(select(Job).options(joinedload(Job.employer))).all()
    assert len(loaded_jobs) == 3

    cases: list[tuple[str | None, str | None, str | None]] = [
        # Empty and whitespace-only filters
        (None, None, None),
        ("", "", ""),
        ("   ", "   ", "   "),
        ("  rust  ", "  karnataka  ", "  remote  "),
        # Case-insensitive matching across title, description, company, skills, location
        ("rUsT", None, None),
        ("robotics firmware", None, None),
        ("acme robotics", None, None),
        ("ACME", None, None),
        ("advanced", None, None),
        ("null", None, None),  # Must NOT match job_nulls (required_skills=None)
        (None, "bEnGaLuRu", None),
        (None, "karnataka", None),
        (None, "Mumbai", None),
        # SQL wildcard characters treated literally
        ("%", None, None),
        ("_", None, None),
        ("\\", None, None),
        ("100%", None, None),
        ("C_Sharp\\Core", None, None),
        (None, "%", None),
        (None, "_", None),
        (None, "New_York", None),
        (None, "NY%", None),
        # work_type exact matching (case-sensitive)
        (None, None, "remote"),
        (None, None, "hybrid"),
        (None, None, "on-site"),
        (None, None, "REMOTE"),
        # Combined filters
        ("Rust", "Karnataka", "remote"),
        ("Rust", "Karnataka", "on-site"),
        ("C_Sharp\\Core", "NY%", "hybrid"),
        ("Acme Robotics", "New_York", "hybrid"),
    ]

    for q, location, work_type in cases:
        params = {}
        if q is not None:
            params["q"] = q
        if location is not None:
            params["location"] = location
        if work_type is not None:
            params["work_type"] = work_type

        res = client.get("/api/jobs", params=params)
        assert res.status_code == 200, res.text
        api_ids = {j["id"] for j in res.json()["jobs"]}
        mem_ids = {
            j.id
            for j in loaded_jobs
            if job_matches_search_criteria(j, q=q, location=location, work_type=work_type)
        }
        assert mem_ids == api_ids, (
            f"Parity mismatch for q={q!r}, location={location!r}, work_type={work_type!r}: "
            f"in-memory={mem_ids} vs GET /api/jobs={api_ids}"
        )


def test_dispatch_direct_call_with_session_factory_compat(env):
    from app.services.job_alerts import dispatch_job_alerts_for_approved_job

    db = env["db"]
    db.add(
        SavedSearch(
            user_id=STUDENT_1_ID,
            name="Direct Call Rust",
            q="Rust",
            work_type="remote",
            alerts_enabled=True,
        )
    )
    job = Job(
        employer_id=env["employer"].id,
        title="Rust Engineer",
        description="Build Rust services.",
        work_type="remote",
        status="approved",
    )
    db.add(job)
    db.commit()
    db.refresh(job)

    created = dispatch_job_alerts_for_approved_job(job.id, TestingSessionLocal)
    assert created == 1

    # Second call deduplicates cleanly
    created_again = dispatch_job_alerts_for_approved_job(job.id, TestingSessionLocal)
    assert created_again == 0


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
        SavedSearchCreate(name="Any", unexpected="value")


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
        SavedSearchUpdate(unexpected="value")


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


def test_comma_skill_token_parsing_and_in_memory_filter_parity(env):
    """SQL ``GET /api/jobs`` and in-memory approval matching agree on comma-token edge cases."""
    from app.services.job_alerts import (
        MAX_SKILL_FILTERS,
        _parse_skill_tokens,
        job_matches_search_criteria,
    )

    client = env["client"]
    db = env["db"]

    assert _parse_skill_tokens(" Python, react , python,, REACT ") == ["python", "react"]
    over = ", ".join(f"Skill{i}" for i in range(MAX_SKILL_FILTERS + 3))
    parsed_over = _parse_skill_tokens(over)
    assert len(parsed_over) == MAX_SKILL_FILTERS
    assert parsed_over[0] == "skill0"
    assert _parse_skill_tokens(",,, ,") == []

    python_react = Job(
        employer_id=env["employer"].id,
        title="Full Stack Engineer",
        description="Build modern web applications.",
        location_city="Bengaluru",
        location_state="Karnataka",
        work_type="remote",
        required_skills=[
            {"name": "React", "level": "intermediate"},
            {"name": "Python", "level": "advanced"},
        ],
        status="approved",
    )
    comma_title = Job(
        employer_id=env["employer"].id,
        title="Staff Engineer, Infrastructure",
        description="Own distributed compute clusters.",
        location_city="Pune",
        location_state="Maharashtra",
        work_type="hybrid",
        required_skills=[{"name": "Rust", "level": "advanced"}],
        status="approved",
    )
    capped = Job(
        employer_id=env["employer"].id,
        title="Polyglot Developer",
        description="Work across stacks.",
        location_city="Bengaluru",
        location_state="Karnataka",
        work_type="remote",
        required_skills=[
            {"name": f"Skill{i}", "level": "intermediate"} for i in range(MAX_SKILL_FILTERS)
        ],
        status="approved",
    )
    db.add_all([python_react, comma_title, capped])
    db.commit()
    for job in (python_react, comma_title, capped):
        db.refresh(job)

    jobs = [python_react, comma_title, capped]
    cases = [
        {"q": "Python, React", "work_type": "remote"},
        {"q": "react, PYTHON", "work_type": "remote"},
        {"q": "Python, Go", "work_type": "remote"},
        {"q": "Staff Engineer, Infrastructure"},
        {"q": ",,,"},
        {"q": ", ".join([f"Skill{i}" for i in range(MAX_SKILL_FILTERS)] + ["NonExistent11"])},
        {"location": "Karnataka", "work_type": "remote"},
        {"q": "Python, React", "location": "Karnataka", "work_type": "hybrid"},
    ]
    for criteria in cases:
        resp = client.get("/api/jobs", params=criteria)
        assert resp.status_code == 200, resp.text
        sql_ids = sorted(job["id"] for job in resp.json()["jobs"])
        memory_ids = sorted(
            job.id
            for job in jobs
            if job_matches_search_criteria(
                job,
                q=criteria.get("q"),
                location=criteria.get("location"),
                work_type=criteria.get("work_type"),
            )
        )
        assert sql_ids == memory_ids, criteria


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


def test_saved_search_tier_and_company_validation_and_crud(env):
    client = env["client"]
    h1 = _auth_header(env["student1"])
    employer = env["employer"]

    # Schema normalization & validation
    created_model = SavedSearchCreate(
        name="Internships",
        experience_tiers=["Intern", " fresher ", "intern"],
        company_id=employer.id,
    )
    assert created_model.experience_tiers == ["intern", "fresher"]
    assert created_model.company_id == employer.id

    empty_model = SavedSearchCreate(name="Any", experience_tiers=[], company_id="")
    assert empty_model.experience_tiers is None
    assert empty_model.company_id is None

    with pytest.raises(ValidationError):
        SavedSearchCreate(name="Bad tier", experience_tiers=["principal"])
    with pytest.raises(ValidationError):
        SavedSearchCreate(name="Bad company", company_id=0)
    with pytest.raises(ValidationError):
        SavedSearchUpdate(experience_tiers=["invalid_tier"])

    # API rejects non-existent company_id with 400
    bad_company = client.post(
        "/api/student/saved-searches",
        json={"name": "Ghost Co", "company_id": 999999},
        headers=h1,
    )
    assert bad_company.status_code == 400

    # Create with experience_tiers + company_id
    res = client.post(
        "/api/student/saved-searches",
        json={
            "name": "Acme Internships",
            "q": "React",
            "location": "Bengaluru",
            "work_type": "remote",
            "experience_tiers": ["Intern", "fresher"],
            "company_id": employer.id,
            "sort": "relevance",
            "alerts_enabled": True,
        },
        headers=h1,
    )
    assert res.status_code == 201, res.text
    saved = res.json()["saved_search"]
    assert saved["experience_tiers"] == ["intern", "fresher"]
    assert saved["company_id"] == employer.id
    assert saved["company_name"] == "Acme Robotics"

    # List resolves company_name and preserves experience_tiers
    listed = client.get("/api/student/saved-searches", headers=h1)
    assert listed.status_code == 200
    assert listed.json()["saved_searches"][0]["experience_tiers"] == ["intern", "fresher"]
    assert listed.json()["saved_searches"][0]["company_id"] == employer.id
    assert listed.json()["saved_searches"][0]["company_name"] == "Acme Robotics"

    # Patch clears tiers and company cleanly
    patched = client.patch(
        f"/api/student/saved-searches/{saved['id']}",
        json={"experience_tiers": [], "company_id": None},
        headers=h1,
    )
    assert patched.status_code == 200, patched.text
    updated = patched.json()["saved_search"]
    assert updated["experience_tiers"] == []
    assert updated["company_id"] is None
    assert updated["company_name"] is None


def test_saved_search_company_on_delete_set_null(env):
    from sqlalchemy import text

    client = env["client"]
    db = env["db"]
    h1 = _auth_header(env["student1"])

    other_user = User(
        id=205,
        email="temp_employer@example.com",
        password_hash="x",
        role="employer",
        name="Temp Employer",
        is_active=True,
        is_verified=True,
    )
    db.add(other_user)
    db.flush()
    temp_employer = Employer(
        user_id=other_user.id,
        company_name="Temp Corp",
        location_city="Pune",
        location_state="Maharashtra",
        is_verified=True,
    )
    db.add(temp_employer)
    db.commit()
    db.refresh(temp_employer)

    res = client.post(
        "/api/student/saved-searches",
        json={
            "name": "Temp Interns",
            "experience_tiers": ["intern"],
            "company_id": temp_employer.id,
        },
        headers=h1,
    )
    assert res.status_code == 201, res.text
    search_id = res.json()["saved_search"]["id"]

    # Enforce SQLite FK constraints and delete the employer record
    db.execute(text("PRAGMA foreign_keys = ON"))
    db.execute(text("DELETE FROM employers WHERE id = :eid"), {"eid": temp_employer.id})
    db.commit()

    listed = client.get("/api/student/saved-searches", headers=h1)
    assert listed.status_code == 200
    row = next(item for item in listed.json()["saved_searches"] if item["id"] == search_id)
    assert row["company_id"] is None
    assert row["company_name"] is None
    assert row["experience_tiers"] == ["intern"]


def test_approval_alerts_and_sql_parity_for_experience_tiers_and_company(env):
    from app.services.job_alerts import job_matches_search_criteria

    client = env["client"]
    db = env["db"]
    h1 = _auth_header(env["student1"])
    h2 = _auth_header(env["student2"])
    admin_headers = _auth_header(env["admin"])

    other_emp_user = User(
        id=206,
        email="beta_employer@example.com",
        password_hash="x",
        role="employer",
        name="Beta Employer",
        is_active=True,
        is_verified=True,
    )
    db.add(other_emp_user)
    db.flush()
    beta_employer = Employer(
        user_id=other_emp_user.id,
        company_name="Beta Labs",
        location_city="Bengaluru",
        location_state="Karnataka",
        is_verified=True,
    )
    db.add(beta_employer)
    db.commit()
    db.refresh(beta_employer)

    acme_intern = Job(
        employer_id=env["employer"].id,
        title="Frontend Intern",
        description="React internship at Acme.",
        location_city="Bengaluru",
        work_type="remote",
        experience_tier="intern",
        status="approved",
    )
    acme_exp = Job(
        employer_id=env["employer"].id,
        title="Staff Frontend Engineer",
        description="Senior React role at Acme.",
        location_city="Bengaluru",
        work_type="remote",
        experience_tier="experienced",
        status="approved",
    )
    beta_intern = Job(
        employer_id=beta_employer.id,
        title="Frontend Intern",
        description="React internship at Beta.",
        location_city="Bengaluru",
        work_type="remote",
        experience_tier="intern",
        status="approved",
    )
    db.add_all([acme_intern, acme_exp, beta_intern])
    db.commit()
    for j in (acme_intern, acme_exp, beta_intern):
        db.refresh(j)

    # SQL / in-memory parity across tier and company combinations
    jobs = [acme_intern, acme_exp, beta_intern]
    parity_cases = [
        {"tier": ["intern"]},
        {"tier": ["intern", "fresher"], "company_id": env["employer"].id},
        {"company_id": beta_employer.id},
        {"tier": ["experienced"], "company_id": beta_employer.id},
    ]
    for params in parity_cases:
        resp = client.get("/api/jobs", params=params)
        assert resp.status_code == 200, resp.text
        sql_ids = sorted(j["id"] for j in resp.json()["jobs"])
        memory_ids = sorted(
            j.id
            for j in jobs
            if job_matches_search_criteria(
                j,
                experience_tiers=params.get("tier"),
                company_id=params.get("company_id"),
            )
        )
        assert sql_ids == memory_ids, params

    # Student 1 subscribes to Intern at Acme Robotics; Student 2 subscribes to Intern at Beta Labs
    # and Experienced at Acme Robotics.
    assert (
        client.post(
            "/api/student/saved-searches",
            json={
                "name": "Acme Interns",
                "experience_tiers": ["intern"],
                "company_id": env["employer"].id,
                "alerts_enabled": True,
            },
            headers=h1,
        ).status_code
        == 201
    )
    assert (
        client.post(
            "/api/student/saved-searches",
            json={
                "name": "Beta Interns",
                "experience_tiers": ["intern"],
                "company_id": beta_employer.id,
                "alerts_enabled": True,
            },
            headers=h2,
        ).status_code
        == 201
    )
    assert (
        client.post(
            "/api/student/saved-searches",
            json={
                "name": "Acme Experienced",
                "experience_tiers": ["experienced"],
                "company_id": env["employer"].id,
                "alerts_enabled": True,
            },
            headers=h2,
        ).status_code
        == 201
    )

    pending_acme_intern = Job(
        employer_id=env["employer"].id,
        title="Summer React Intern",
        description="Build UI components.",
        location_city="Bengaluru",
        work_type="remote",
        experience_tier="intern",
        status="pending",
    )
    db.add(pending_acme_intern)
    db.commit()
    db.refresh(pending_acme_intern)

    approve = client.post(
        f"/api/admin/jobs/{pending_acme_intern.id}/approve",
        headers=admin_headers,
    )
    assert approve.status_code == 200, approve.text

    n1 = client.get("/api/student/notifications", headers=h1).json()
    n2 = client.get("/api/student/notifications", headers=h2).json()
    assert len(n1["notifications"]) == 1
    assert n1["notifications"][0]["job_id"] == pending_acme_intern.id
    assert n2["notifications"] == []
