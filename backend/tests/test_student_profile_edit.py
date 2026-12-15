"""Tests for PATCH /api/student/profile (manual onboarding and inline editing)."""

from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.auth import get_current_user, get_current_user_optional
from app.db import Applicant, Base, CreditAccount, LLMParsedRecord, User
from app.main import app, get_db

DATABASE_URL = "sqlite:///:memory:"
engine = create_engine(
    DATABASE_URL,
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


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
            return db_session.query(User).filter(User.id == user_id).first()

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

    # Synchronous refresh helpers were called inside the request lifecycle.
    mock_embed.assert_called_once()
    mock_recs.assert_called_once_with(None, body["id"])

    # Verify DB rows in a fresh session (confirms commit).
    fresh = TestingSessionLocal()
    try:
        applicant = fresh.query(Applicant).filter(Applicant.user_id == 2001).one()
        assert applicant.applicant_id == body["applicant_id"]
        assert applicant.location_city == "Bengaluru"
        assert applicant.location_state == "Karnataka"
        assert applicant.candidate_profile is None

        credit_account = (
            fresh.query(CreditAccount).filter(CreditAccount.applicant_id == applicant.id).one()
        )
        assert credit_account is not None

        parsed = (
            fresh.query(LLMParsedRecord).filter(LLMParsedRecord.applicant_id == applicant.id).one()
        )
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
    refreshed_applicant = db_session.query(Applicant).filter(Applicant.id == applicant.id).one()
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


def test_patch_student_profile_succeeds_when_refresh_helpers_raise(make_client):
    client = make_client(2001)
    with (
        patch(
            "app.recommendation.precompute.ensure_applicant_embeddings",
            side_effect=RuntimeError("encoder offline"),
        ),
        patch(
            "app.embedding_tasks.generate_recommendations_task",
            side_effect=RuntimeError("scoring error"),
        ),
    ):
        response = client.patch(
            "/api/student/profile",
            json={"skills": ["SQL", "TypeScript"]},
        )

    assert response.status_code == 200
    assert response.json()["skills"] == ["SQL", "TypeScript"]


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
