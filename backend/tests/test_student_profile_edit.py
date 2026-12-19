"""Tests for PATCH /api/student/profile (manual onboarding and inline editing)."""

import concurrent.futures
import datetime as dt
import tempfile
import threading
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import QueuePool, StaticPool

import app.api_deps as api_deps
import app.db as app_db
import app.embedding_tasks as embedding_tasks
from app.auth import create_access_token, get_current_user, get_current_user_optional
from app.core.time import utcnow
from app.db import (
    Applicant,
    Base,
    CreditAccount,
    Employer,
    Job,
    JobRecommendation,
    LLMParsedRecord,
    User,
)
from app.main import app, get_db
from app.routers.deps import rate_limiting_storage

DATABASE_URL = "sqlite:///:memory:"
engine = create_engine(
    DATABASE_URL,
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


@pytest.fixture(autouse=True)
def _reset_rate_limits():
    rate_limiting_storage.clear()
    yield
    rate_limiting_storage.clear()


@pytest.fixture(name="db_session")
def fixture_db_session():
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()
    try:
        db.add(
            User(
                id=2001,
                email="new_student@example.com",
                password_hash="fakehash",
                role="student",
                name="New Student",
                is_active=True,
                is_verified=True,
            )
        )
        db.add(
            User(
                id=2002,
                email="employer@example.com",
                password_hash="fakehash",
                role="employer",
                name="Hiring Manager",
                is_active=True,
                is_verified=True,
            )
        )
        db.commit()
        yield db
    finally:
        db.close()
        Base.metadata.drop_all(bind=engine)


@pytest.fixture(name="make_client")
def fixture_make_client(db_session):
    def _factory(user_id: int = 2001):
        def override_get_db():
            yield db_session

        def override_get_current_user():
            return db_session.scalars(select(User).where(User.id == user_id)).first()

        app.dependency_overrides[get_db] = override_get_db
        app.dependency_overrides[get_current_user] = override_get_current_user
        app.dependency_overrides[get_current_user_optional] = override_get_current_user
        return TestClient(app)

    yield _factory
    app.dependency_overrides.clear()


def test_manual_profile_creation_upserts_applicant_credits_and_parsed_record(
    make_client, db_session
):
    client = make_client(2001)
    mock_embed = MagicMock()
    mock_recs = MagicMock()

    with (
        patch("app.recommendation.precompute.ensure_applicant_embeddings", mock_embed),
        patch("app.embedding_tasks.generate_recommendations_task", mock_recs),
    ):
        response = client.patch(
            "/api/student/profile",
            json={
                "personal": {
                    "name": "Aarav Sharma",
                    "phone": "+919876543210",
                    "location": "Bengaluru, Karnataka",
                },
                "skills": ["Python", "FastAPI", "React", "python"],
                "education": [
                    {
                        "institution": "IIT Delhi",
                        "degree": "B.Tech",
                        "field": "Computer Science",
                        "start_date": "2022",
                        "end_date": "2026",
                    }
                ],
                "experience": [
                    {
                        "title": "Software Engineering Intern",
                        "company": "FinStack Labs",
                        "start_date": "May 2025",
                        "end_date": "Aug 2025",
                        "description": "Built FastAPI services.",
                    }
                ],
                "summary": "CS undergraduate building backend systems.",
            },
        )

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["applicant_id"].startswith("app_")
    assert len(body["applicant_id"]) == 36
    assert body["skills"] == ["Python", "FastAPI", "React"]
    assert body["education"][0]["institution"] == "IIT Delhi"
    assert body["experience"][0]["company"] == "FinStack Labs"
    assert body["personal_info"]["name"] == "Aarav Sharma"
    assert body["personal_info"]["location"] == "Bengaluru, Karnataka"
    assert body["parse_status"] == "accepted"
    assert body["needs_review"] is False
    assert body["llm_provenance"]["manual_edit"] is True
    assert body["llm_provenance"]["source"] == "manual"
    assert body["recommendations_refresh_needed"] is True

    # Embedding precompute and recommendation generation are decoupled from PATCH.
    mock_embed.assert_not_called()
    mock_recs.assert_not_called()

    # Verify DB rows in a fresh session (confirms commit).
    fresh = TestingSessionLocal()
    try:
        applicant = fresh.scalars(select(Applicant).where(Applicant.user_id == 2001)).one()
        assert applicant.applicant_id == body["applicant_id"]
        assert applicant.location_city == "Bengaluru"
        assert applicant.location_state == "Karnataka"
        assert applicant.candidate_profile is None

        credit_account = fresh.scalars(
            select(CreditAccount).where(CreditAccount.applicant_id == applicant.id)
        ).one()
        assert credit_account is not None

        parsed = fresh.scalars(
            select(LLMParsedRecord).where(LLMParsedRecord.applicant_id == applicant.id)
        ).one()
        assert parsed.raw_llm_output == {"source": "manual"}
        assert parsed.parse_status == "accepted"
        assert parsed.needs_review is False
    finally:
        fresh.close()

    # Follow-up GETs return 200 with the created applicant and saved sections.
    applicant_res = client.get("/api/student/applicant")
    assert applicant_res.status_code == 200
    assert applicant_res.json()["applicant_id"] == body["applicant_id"]

    profile_res = client.get("/api/student/profile")
    assert profile_res.status_code == 200
    assert profile_res.json()["skills"] == ["Python", "FastAPI", "React"]
    assert profile_res.json()["llm_provenance"]["manual_edit"] is True


def test_inline_edit_clears_needs_review_and_preserves_candidate_profile(make_client, db_session):
    ai_guru_profile = {"strengths": ["graphs"], "weaknesses": ["dp"]}
    applicant = Applicant(
        user_id=2001,
        applicant_id="app_" + "a" * 32,
        display_name="New Student",
        candidate_profile=ai_guru_profile,
    )
    db_session.add(applicant)
    db_session.flush()
    parsed = LLMParsedRecord(
        applicant_id=applicant.id,
        raw_llm_output={"source": "rule_parser"},
        normalized={
            "personal": {"name": "New Student", "email": "new_student@example.com"},
            "skills": ["Python"],
            "education": [{"institution": "Old College", "degree": "BSc"}],
            "experience": [],
            "jee_rank": 1234,
        },
        parse_status="pending_review",
        needs_review=True,
    )
    db_session.add(parsed)
    db_session.commit()

    client = make_client(2001)
    with (
        patch("app.recommendation.precompute.ensure_applicant_embeddings"),
        patch("app.embedding_tasks.generate_recommendations_task"),
    ):
        response = client.patch(
            "/api/student/profile",
            json={
                "skills": ["Python", "Docker"],
                "education": [{"institution": "IIT Bombay", "degree": "B.Tech", "field": "CS"}],
            },
        )

    assert response.status_code == 200
    data = response.json()
    assert data["skills"] == ["Python", "Docker"]
    assert data["education"] == [{"institution": "IIT Bombay", "degree": "B.Tech", "field": "CS"}]
    assert data["jee_rank"] == 1234
    assert data["needs_review"] is False
    assert data["parse_status"] == "accepted"

    db_session.expire_all()
    refreshed_applicant = db_session.scalars(
        select(Applicant).where(Applicant.id == applicant.id)
    ).one()
    assert refreshed_applicant.candidate_profile == ai_guru_profile


def test_inline_save_preserves_legacy_parsed_entries_with_missing_fields(make_client, db_session):
    applicant = Applicant(
        user_id=2001,
        applicant_id="app_" + "b" * 32,
        display_name="New Student",
    )
    db_session.add(applicant)
    db_session.flush()
    legacy_education = [
        {"institution": None, "degree": "BCA", "start_year": "2022", "end_year": "2026"}
    ]
    legacy_experience = [
        {
            "title": "Backend Developer Intern",
            "company": None,
            "start_date": "Aug 2026",
            "end_date": "Present",
            "responsibilities": ["Maintained client backends."],
        }
    ]
    parsed = LLMParsedRecord(
        applicant_id=applicant.id,
        raw_llm_output={"source": "rule_parser"},
        normalized={
            "personal": {"name": "New Student"},
            "skills": ["Python"],
            "education": legacy_education,
            "experience": legacy_experience,
        },
        parse_status="accepted",
    )
    db_session.add(parsed)
    db_session.commit()

    client = make_client(2001)
    with (
        patch("app.recommendation.precompute.ensure_applicant_embeddings"),
        patch("app.embedding_tasks.generate_recommendations_task"),
    ):
        response = client.patch(
            "/api/student/profile",
            json={
                "personal": {"name": "Updated Student", "location": "Kolkata"},
                "skills": ["Python", "FastAPI"],
                "education": legacy_education,
                "experience": legacy_experience,
            },
        )

    assert response.status_code == 200, response.text
    data = response.json()
    assert data["skills"] == ["Python", "FastAPI"]
    assert data["personal_info"]["location"] == "Kolkata"
    assert data["education"][0]["degree"] == "BCA"
    assert data["experience"][0]["title"] == "Backend Developer Intern"
    assert data["experience"][0]["company"] is None


def test_patch_student_profile_rejects_non_student_and_invalid_payloads(make_client):
    employer_client = make_client(2002)
    forbidden = employer_client.patch("/api/student/profile", json={"skills": ["Python"]})
    assert forbidden.status_code == 403

    student_client = make_client(2001)
    bad_payload = student_client.patch("/api/student/profile", json={"skills": "not-a-list"})
    assert bad_payload.status_code == 422

    blank_institution = student_client.patch(
        "/api/student/profile",
        json={"education": [{"institution": "   "}]},
    )
    assert blank_institution.status_code == 422

    blank_experience = student_client.patch(
        "/api/student/profile",
        json={"experience": [{"title": "Intern", "company": "   "}]},
    )
    assert blank_experience.status_code == 422

    script_payload = student_client.patch(
        "/api/student/profile",
        json={"summary": "<script>alert(1)</script>"},
    )
    assert script_payload.status_code == 400


def test_patch_student_profile_succeeds_when_cooldown_check_raises(make_client):
    client = make_client(2001)
    with patch(
        "app.routers.recommendations.cooldown_state",
        side_effect=RuntimeError("cooldown query error"),
    ):
        response = client.patch(
            "/api/student/profile",
            json={"skills": ["SQL", "TypeScript"]},
        )

    assert response.status_code == 200
    body = response.json()
    assert body["skills"] == ["SQL", "TypeScript"]
    assert body["recommendations_refresh_needed"] is False


def test_manual_profile_with_empty_skills_omits_parsed_resume_fallback_summary(make_client):
    client = make_client(2001)
    with (
        patch("app.recommendation.precompute.ensure_applicant_embeddings"),
        patch("app.embedding_tasks.generate_recommendations_task"),
    ):
        response = client.patch(
            "/api/student/profile",
            json={
                "personal": {"name": "New Student", "location": "Pune"},
                "skills": [],
                "education": [],
                "experience": [],
            },
        )

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["resume_filename"] is None
    assert body["summary"] is None

    # Even when name is blank and skills are empty, never synthesize "Resume parsed successfully."
    with (
        patch("app.recommendation.precompute.ensure_applicant_embeddings"),
        patch("app.embedding_tasks.generate_recommendations_task"),
    ):
        blank_name_res = client.patch(
            "/api/student/profile",
            json={
                "personal": {"name": ""},
                "skills": [],
            },
        )

    assert blank_name_res.status_code == 200, blank_name_res.text
    assert blank_name_res.json()["summary"] is None


def test_patch_student_profile_skips_recommendation_refresh_during_active_cooldown(
    make_client, db_session
):
    applicant = Applicant(
        user_id=2001,
        applicant_id="app_" + "c" * 32,
        display_name="Cooldown Student",
    )
    db_session.add(applicant)
    db_session.flush()
    db_session.add(
        LLMParsedRecord(
            applicant_id=applicant.id,
            raw_llm_output={"source": "manual"},
            normalized={"personal": {"name": "Cooldown Student"}, "skills": ["Python"]},
            parse_status="accepted",
            needs_review=False,
        )
    )
    employer = Employer(user_id=2002, company_name="Acme Corp")
    db_session.add(employer)
    db_session.flush()
    job = Job(
        employer_id=employer.id,
        title="Backend Engineer",
        description="Build APIs",
        status="approved",
    )
    db_session.add(job)
    db_session.flush()
    computed_at = utcnow() - dt.timedelta(minutes=5)
    db_session.add(
        JobRecommendation(
            applicant_id=applicant.id,
            job_id=job.id,
            score=85.0,
            computed_at=computed_at,
            engine_version="v2",
        )
    )
    db_session.commit()

    client = make_client(2001)
    cd0 = client.post(f"/api/applicant/{applicant.id}/generate-recommendations")
    assert cd0.status_code == 400
    assert cd0.json()["status"] == "cooldown"
    t0 = cd0.json()["last_computed_at"]

    mock_embed = MagicMock()
    mock_recs = MagicMock()
    with (
        patch("app.recommendation.precompute.ensure_applicant_embeddings", mock_embed),
        patch("app.embedding_tasks.generate_recommendations_task", mock_recs),
    ):
        response = client.patch(
            "/api/student/profile",
            json={"summary": "Updated summary during active cooldown"},
        )

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["summary"] == "Updated summary during active cooldown"
    assert body["recommendations_refresh_needed"] is False
    mock_embed.assert_not_called()
    mock_recs.assert_not_called()

    cd1 = client.post(f"/api/applicant/{applicant.id}/generate-recommendations")
    assert cd1.status_code == 400
    assert cd1.json()["status"] == "cooldown"
    assert cd1.json()["last_computed_at"] == t0


def test_patch_student_profile_refreshes_recommendations_after_cooldown_expires(
    make_client, db_session
):
    applicant = Applicant(
        user_id=2001,
        applicant_id="app_" + "d" * 32,
        display_name="Expired Cooldown Student",
    )
    db_session.add(applicant)
    db_session.flush()
    db_session.add(
        LLMParsedRecord(
            applicant_id=applicant.id,
            raw_llm_output={"source": "manual"},
            normalized={"personal": {"name": "Expired Cooldown Student"}, "skills": ["Python"]},
            parse_status="accepted",
            needs_review=False,
        )
    )
    employer = Employer(user_id=2002, company_name="Beta Corp")
    db_session.add(employer)
    db_session.flush()
    job = Job(
        employer_id=employer.id,
        title="Platform Engineer",
        description="Maintain infra",
        status="approved",
    )
    db_session.add(job)
    db_session.flush()
    db_session.add(
        JobRecommendation(
            applicant_id=applicant.id,
            job_id=job.id,
            score=80.0,
            computed_at=utcnow() - dt.timedelta(hours=25),
            engine_version="v2",
        )
    )
    db_session.commit()

    client = make_client(2001)
    mock_embed = MagicMock()
    mock_recs = MagicMock()
    with (
        patch("app.recommendation.precompute.ensure_applicant_embeddings", mock_embed),
        patch("app.embedding_tasks.generate_recommendations_task", mock_recs),
    ):
        response = client.patch(
            "/api/student/profile",
            json={"summary": "Updated after cooldown window"},
        )

    assert response.status_code == 200, response.text
    assert response.json()["recommendations_refresh_needed"] is True
    mock_embed.assert_not_called()
    mock_recs.assert_not_called()


def test_patch_student_profile_enforces_per_user_rate_limit(make_client):
    client = make_client(2001)
    with (
        patch("app.recommendation.precompute.ensure_applicant_embeddings"),
        patch("app.embedding_tasks.generate_recommendations_task"),
    ):
        statuses = [
            client.patch(
                "/api/student/profile",
                json={"summary": f"marker-{i}"},
            ).status_code
            for i in range(1, 12)
        ]

    assert statuses[:10] == [200] * 10
    assert statuses[10] == 429

    # The rate-limited 11th request must not have mutated the saved profile.
    profile = client.get("/api/student/profile")
    assert profile.status_code == 200
    assert profile.json()["summary"] == "marker-10"


@pytest.mark.parametrize(
    "payload",
    [
        {"skills": [f"Skill-{i}" for i in range(101)]},
        {"skills": [f"Skill-{i}" for i in range(200)]},
        {"education": [{"institution": f"School-{i}"} for i in range(21)]},
        {"experience": [{"title": f"Role-{i}", "company": f"Co-{i}"} for i in range(31)]},
        {"projects": [{"name": f"Proj-{i}"} for i in range(31)]},
        {"certifications": [f"Cert-{i}" for i in range(31)]},
        {
            "experience": [
                {
                    "title": "Engineer",
                    "company": "Acme",
                    "responsibilities": [f"Bullet-{i}" for i in range(31)],
                }
            ]
        },
    ],
)
def test_patch_student_profile_enforces_list_size_caps(make_client, payload):
    client = make_client(2001)
    response = client.patch("/api/student/profile", json=payload)
    assert response.status_code == 422, response.text


def test_patch_student_profile_checks_out_at_most_one_session(db_session):
    """Regression test: PATCH /api/student/profile must hold at most 1 simultaneous SessionLocal."""
    lock = threading.Lock()
    state = {"active": 0, "peak": 0, "total": 0}

    def instrumented_session_local():
        session = TestingSessionLocal()
        with lock:
            state["active"] += 1
            state["total"] += 1
            state["peak"] = max(state["peak"], state["active"])

        original_close = session.close
        closed = False

        def tracked_close():
            nonlocal closed
            if not closed:
                closed = True
                with lock:
                    state["active"] = max(0, state["active"] - 1)
            return original_close()

        session.close = tracked_close
        return session

    def override_get_current_user():
        return db_session.scalars(select(User).where(User.id == 2001)).first()

    app.dependency_overrides.clear()
    app.dependency_overrides[get_current_user] = override_get_current_user
    app.dependency_overrides[get_current_user_optional] = override_get_current_user

    try:
        with (
            patch.object(app_db, "SessionLocal", instrumented_session_local),
            patch.object(api_deps, "SessionLocal", instrumented_session_local),
            patch.object(embedding_tasks, "SessionLocal", instrumented_session_local),
        ):
            client = TestClient(app)
            response = client.patch(
                "/api/student/profile",
                json={"skills": ["Python", "FastAPI"], "summary": "Single-session save"},
            )
    finally:
        app.dependency_overrides.clear()

    assert response.status_code == 200, response.text
    assert response.json()["recommendations_refresh_needed"] is True
    assert state["peak"] <= 1, f"Peak simultaneous SessionLocal sessions exceeded 1: {state}"
    assert state["total"] == 1, f"Expected exactly 1 SessionLocal checkout per request: {state}"


def test_four_concurrent_profile_patches_succeed_within_seven_connection_pool():
    """Four concurrent PATCH requests must succeed without exhausting a 7-connection pool."""
    with tempfile.TemporaryDirectory(prefix="careersync_pool_test_") as tmpdir:
        db_path = Path(tmpdir) / "pool_test.db"
        pool_engine = create_engine(
            f"sqlite:///{db_path}",
            connect_args={"check_same_thread": False, "timeout": 5.0},
            poolclass=QueuePool,
            pool_size=3,
            max_overflow=4,
            pool_timeout=2.0,
        )
        Base.metadata.create_all(bind=pool_engine)
        pool_session_local = sessionmaker(autocommit=False, autoflush=False, bind=pool_engine)

        tokens: list[str] = []
        seed_db = pool_session_local()
        try:
            for idx in range(4):
                user = User(
                    id=3100 + idx,
                    email=f"pool-student-{idx}@example.com",
                    password_hash="fakehash",
                    role="student",
                    name=f"Pool Student {idx}",
                    is_active=True,
                    is_verified=True,
                )
                seed_db.add(user)
                seed_db.flush()
                applicant = Applicant(
                    user_id=user.id,
                    applicant_id=f"app_{idx + 1:032x}",
                    display_name=user.name,
                )
                seed_db.add(applicant)
                seed_db.flush()
                seed_db.add(
                    LLMParsedRecord(
                        applicant_id=applicant.id,
                        raw_llm_output={"source": "manual"},
                        normalized={"personal": {"name": user.name}, "skills": ["Python"]},
                        parse_status="accepted",
                        needs_review=False,
                    )
                )
                tokens.append(create_access_token({"sub": str(user.id), "role": "student"}))
            seed_db.commit()
        finally:
            seed_db.close()

        conn_lock = threading.Lock()
        conn_state = {"active": 0, "peak": 0}

        @event.listens_for(pool_engine, "checkout")
        def _on_checkout(*_args):
            with conn_lock:
                conn_state["active"] += 1
                conn_state["peak"] = max(conn_state["peak"], conn_state["active"])

        @event.listens_for(pool_engine, "checkin")
        def _on_checkin(*_args):
            with conn_lock:
                conn_state["active"] = max(0, conn_state["active"] - 1)

        barrier = threading.Barrier(4)

        def send_patch(idx: int) -> tuple[int, bool]:
            client = TestClient(app, raise_server_exceptions=False)
            barrier.wait()
            resp = client.patch(
                "/api/student/profile",
                headers={"Authorization": f"Bearer {tokens[idx]}"},
                json={"summary": f"Concurrent edit {idx}"},
            )
            return resp.status_code, resp.json().get("recommendations_refresh_needed", False)

        app.dependency_overrides.clear()
        try:
            with (
                patch.object(app_db, "SessionLocal", pool_session_local),
                patch.object(api_deps, "SessionLocal", pool_session_local),
                patch.object(embedding_tasks, "SessionLocal", pool_session_local),
            ):
                with concurrent.futures.ThreadPoolExecutor(max_workers=4) as executor:
                    results = list(executor.map(send_patch, range(4)))
        finally:
            pool_engine.dispose()

        assert results == [(200, True)] * 4
        assert conn_state["peak"] <= 4, f"Expected <=4 checked-out connections, got {conn_state}"
