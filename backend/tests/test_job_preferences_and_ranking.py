"""Tests for student job preferences persistence, profile_view, and preference-aware ranking."""

from unittest.mock import MagicMock

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.auth import get_current_user, get_current_user_optional
from app.core.time import utcnow
from app.db import Applicant, Base, LLMParsedRecord, User
from app.main import app, get_db
from app.recommendation.aggregator import (
    aggregate_scores,
    compute_experience_fit,
    compute_location_match,
    compute_role_match,
)
from app.recommendation.ranking import RankingContext, score_pair
from app.recommendation.retrieval import passes_hard_filters, retrieve_candidate_jobs
from app.resume import profile_view
from app.resume.uploads import _apply_contact_fields, _contact_fields
from app.routers.deps import rate_limiting_storage

engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autoflush=False, bind=engine)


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
                id=4001,
                email="prefs_student@example.com",
                password_hash="fakehash",
                role="student",
                name="Aarav Sharma",
                is_active=True,
                is_verified=True,
            )
        )
        db.commit()
        yield db
    finally:
        db.close()
        Base.metadata.drop_all(bind=engine)


@pytest.fixture(name="client")
def fixture_client(db_session):
    def override_get_db():
        yield db_session

    def override_get_current_user():
        return db_session.scalars(select(User).where(User.id == 4001)).first()

    app.dependency_overrides[get_db] = override_get_db
    app.dependency_overrides[get_current_user] = override_get_current_user
    app.dependency_overrides[get_current_user_optional] = override_get_current_user
    yield TestClient(app)
    app.dependency_overrides.clear()


class _StubJob:
    def __init__(
        self,
        id,
        title="Backend Developer",
        description="Python FastAPI SQL",
        required_skills=None,
        location_city="Bengaluru",
        location_state="Karnataka",
        work_type="on-site",
        min_experience_years=0.0,
        experience_tier="fresher",
    ):
        self.id = id
        self.title = title
        self.description = description
        self.required_skills = required_skills or [{"name": "Python"}]
        self.optional_skills = []
        self.location_city = location_city
        self.location_state = location_state
        self.work_type = work_type
        self.min_experience_years = min_experience_years
        self.experience_tier = experience_tier
        self.min_cgpa = None
        self.created_at = utcnow()
        self.status = "approved"
        self.expires_at = None
        self.employer_id = 1
        self.applications = []
        self.meta = MagicMock()
        self.meta.tags = []


def test_patch_and_get_student_profile_persists_job_preferences_and_syncs_locations(
    client, db_session
):
    applicant = Applicant(
        user_id=4001,
        applicant_id="app_prefs_0001",
        display_name="Aarav Sharma",
        candidate_profile={"ai_guru_notes": "keep-me"},
    )
    db_session.add(applicant)
    db_session.commit()

    payload = {
        "job_preferences": {
            "target_roles": ["Software Engineer", "Backend Developer", "backend developer"],
            "preferred_locations": ["Bengaluru, KA", "Hyderabad, TS", "bengaluru, ka"],
            "work_types": ["Remote", "Hybrid"],
            "experience_tiers": ["Intern", "Fresher"],
            "visa_sponsorship": True,
            "min_salary": "12 LPA",
        }
    }
    resp = client.patch("/api/student/profile", json=payload)
    assert resp.status_code == 200
    body = resp.json()
    assert body["job_preferences"] == {
        "target_roles": ["Software Engineer", "Backend Developer"],
        "preferred_locations": ["Bengaluru, KA", "Hyderabad, TS"],
        "work_types": ["remote", "hybrid"],
        "experience_tiers": ["intern", "fresher"],
        "visa_sponsorship": True,
        "min_salary": "12 LPA",
    }
    assert "recommendations_refresh_needed" in body

    db_session.refresh(applicant)
    assert applicant.preferred_locations == ["Bengaluru, KA", "Hyderabad, TS"]
    assert applicant.job_preferences == body["job_preferences"]
    assert applicant.candidate_profile == {"ai_guru_notes": "keep-me"}

    # Reload via GET /api/student/profile
    get_resp = client.get("/api/student/profile")
    assert get_resp.status_code == 200
    assert get_resp.json()["job_preferences"] == body["job_preferences"]

    # Clearing preferred_locations also clears Applicant.preferred_locations
    # without resetting the other preferences omitted from this partial PATCH.
    clear_resp = client.patch(
        "/api/student/profile",
        json={"job_preferences": {"preferred_locations": []}},
    )
    assert clear_resp.status_code == 200
    assert clear_resp.json()["job_preferences"] == {
        "target_roles": ["Software Engineer", "Backend Developer"],
        "preferred_locations": [],
        "work_types": ["remote", "hybrid"],
        "experience_tiers": ["intern", "fresher"],
        "visa_sponsorship": True,
        "min_salary": "12 LPA",
    }
    db_session.refresh(applicant)
    assert applicant.preferred_locations == []
    assert applicant.job_preferences["target_roles"] == ["Software Engineer", "Backend Developer"]

    # A later partial PATCH only changes the supplied field.
    partial_resp = client.patch(
        "/api/student/profile",
        json={"job_preferences": {"visa_sponsorship": False}},
    )
    assert partial_resp.status_code == 200
    assert partial_resp.json()["job_preferences"] == {
        "target_roles": ["Software Engineer", "Backend Developer"],
        "preferred_locations": [],
        "work_types": ["remote", "hybrid"],
        "experience_tiers": ["intern", "fresher"],
        "visa_sponsorship": False,
        "min_salary": "12 LPA",
    }
    db_session.refresh(applicant)
    assert applicant.job_preferences["work_types"] == ["remote", "hybrid"]
    assert applicant.preferred_locations == []


def test_resume_reupload_preserves_saved_job_preferences(db_session):
    applicant = Applicant(
        user_id=4001,
        applicant_id="app_prefs_reupload",
        display_name="Aarav Sharma",
        preferred_locations=["Bengaluru, KA", "Hyderabad, TS"],
        job_preferences={
            "target_roles": ["Backend Developer"],
            "preferred_locations": ["Bengaluru, KA", "Hyderabad, TS"],
            "work_types": ["remote", "hybrid"],
            "experience_tiers": ["fresher"],
            "visa_sponsorship": True,
            "min_salary": "14 LPA",
        },
    )
    db_session.add(applicant)
    db_session.commit()

    # Omitted upload preferences must leave saved preferences untouched
    _apply_contact_fields(applicant, _contact_fields(location=None, preferences=None))
    assert applicant.preferred_locations == ["Bengaluru, KA", "Hyderabad, TS"]
    assert applicant.job_preferences["target_roles"] == ["Backend Developer"]
    assert applicant.job_preferences["work_types"] == ["remote", "hybrid"]
    assert applicant.job_preferences["visa_sponsorship"] is True

    # Explicit legacy upload preferences syncs preferred_locations without losing other fields
    _apply_contact_fields(
        applicant, _contact_fields(location="Pune, MH", preferences="Pune, Mumbai")
    )
    assert applicant.preferred_locations == ["Pune", "Mumbai"]
    assert applicant.job_preferences["preferred_locations"] == ["Pune", "Mumbai"]
    assert applicant.job_preferences["target_roles"] == ["Backend Developer"]


def test_profile_view_explicit_target_roles_override_inferred_resume_title():
    applicant = MagicMock(spec=Applicant)
    applicant.location_city = "Bengaluru"
    applicant.location_state = "Karnataka"
    applicant.preferred_locations = ["Hyderabad, TS"]
    applicant.job_preferences = {
        "target_roles": ["Data Scientist"],
        "preferred_locations": ["Bengaluru, KA", "Hyderabad, TS"],
        "work_types": ["remote", "hybrid"],
        "experience_tiers": ["intern", "fresher"],
        "visa_sponsorship": True,
        "min_salary": "15 LPA",
    }
    rec = MagicMock(spec=LLMParsedRecord)
    rec.normalized = {
        "personal": {"name": "Aarav", "location": "Bengaluru, KA"},
        "experience": [{"title": "Frontend React Intern"}],
        "skills": [{"name": "Python"}],
    }
    applicant.parsed_record = rec

    assert profile_view.target_role(applicant) == "Data Scientist"
    assert profile_view.preferred_locations(applicant) == ["Bengaluru, KA", "Hyderabad, TS"]
    assert profile_view.work_types(applicant) == ["remote", "hybrid"]
    assert profile_view.experience_tiers(applicant) == ["intern", "fresher"]
    assert profile_view.visa_sponsorship(applicant) is True

    summary = profile_view.summary_fields(applicant)
    assert summary["target_role"] == "Data Scientist"
    assert summary["target_roles"] == ["Data Scientist"]
    assert summary["preferred_locations"] == ["Bengaluru, KA", "Hyderabad, TS"]
    assert summary["work_types"] == ["remote", "hybrid"]
    assert summary["experience_tiers"] == ["intern", "fresher"]
    assert summary["visa_sponsorship"] is True


def test_passes_hard_filters_evaluates_locations_work_types_and_experience_tiers():
    profile = {
        "effective_experience_years": 0.5,
        "location": "Pune, Maharashtra",
        "preferred_locations": ["Bengaluru, Karnataka", "Hyderabad, Telangana"],
        "work_types": ["remote", "hybrid"],
        "experience_tiers": ["intern", "fresher"],
    }

    hyd_hybrid_fresher = _StubJob(
        1,
        location_city="Hyderabad",
        location_state="Telangana",
        work_type="hybrid",
        experience_tier="fresher",
    )
    blr_onsite_fresher = _StubJob(
        2,
        location_city="Bengaluru",
        location_state="Karnataka",
        work_type="on-site",
        experience_tier="fresher",
    )
    remote_experienced = _StubJob(
        3,
        location_city=None,
        location_state=None,
        work_type="remote",
        experience_tier="experienced",
    )
    remote_unknown = _StubJob(
        4,
        location_city=None,
        location_state=None,
        work_type="remote",
        experience_tier="unknown",
        min_experience_years=0.0,
    )
    mumbai_hybrid_fresher = _StubJob(
        5,
        location_city="Mumbai",
        location_state="Maharashtra",
        work_type="hybrid",
        experience_tier="fresher",
    )

    assert passes_hard_filters(profile, hyd_hybrid_fresher) is True
    assert passes_hard_filters(profile, blr_onsite_fresher) is False
    assert passes_hard_filters(profile, remote_experienced) is False
    assert passes_hard_filters(profile, remote_unknown) is True
    assert passes_hard_filters(profile, mumbai_hybrid_fresher) is False


def test_retrieve_candidate_jobs_tops_up_when_strict_preferences_match_too_few():
    applicant = MagicMock(spec=Applicant)
    applicant.id = 101
    applicant.location_city = "Bengaluru"
    applicant.location_state = "Karnataka"
    applicant.preferred_locations = ["Bengaluru, Karnataka"]
    applicant.job_preferences = {
        "preferred_locations": ["Bengaluru, Karnataka"],
        "work_types": ["remote"],
        "experience_tiers": ["intern"],
        "target_roles": ["Backend Developer"],
    }
    rec = MagicMock(spec=LLMParsedRecord)
    rec.normalized = {
        "personal": {"location": "Bengaluru, Karnataka"},
        "skills": [{"name": "Python"}],
        "experience": [],
    }
    applicant.parsed_record = rec

    jobs = [
        _StubJob(
            1,
            "Experienced On-Site Engineer",
            "Python",
            location_city="Mumbai",
            location_state="Maharashtra",
            work_type="on-site",
            experience_tier="experienced",
            min_experience_years=5.0,
        ),
        _StubJob(
            2,
            "Experienced Hybrid Engineer",
            "Python",
            location_city="Delhi",
            location_state="Delhi",
            work_type="hybrid",
            experience_tier="experienced",
            min_experience_years=4.0,
        ),
    ]
    results = retrieve_candidate_jobs(applicant, jobs, top_k=2)
    assert len(results) == 2


def test_scoring_functions_respect_preferences_and_keep_neutral_fallback():
    job_hyd_onsite = _StubJob(
        1,
        title="Backend Developer Intern",
        location_city="Hyderabad",
        location_state="Telangana",
        work_type="on-site",
        min_experience_years=0.0,
        experience_tier="intern",
    )
    job_remote_exp = _StubJob(
        2,
        title="Senior Frontend Engineer",
        location_city=None,
        location_state=None,
        work_type="remote",
        min_experience_years=0.0,
        experience_tier="experienced",
    )

    # Neutral fallback when no preferences set
    assert compute_location_match("Pune, MH", job_remote_exp) == 1.0
    assert compute_experience_fit(1.0, job_remote_exp) == 1.0
    assert compute_role_match([], job_hyd_onsite) is None

    # Multi-location and work_type scoring
    assert (
        compute_location_match(
            "Pune, MH",
            job_hyd_onsite,
            preferred_locations=["Bengaluru, KA", "Hyderabad, TS"],
            work_types=["on-site", "hybrid"],
        )
        == 1.0
    )
    assert (
        compute_location_match(
            "Pune, MH",
            job_remote_exp,
            preferred_locations=["Bengaluru, KA"],
            work_types=["on-site"],
        )
        == 0.3
    )

    # Experience tier fit
    assert compute_experience_fit(0.0, job_hyd_onsite, experience_tiers=["intern"]) >= 0.9
    assert compute_experience_fit(1.0, job_remote_exp, experience_tiers=["intern"]) <= 0.3

    # Role match
    assert compute_role_match(["Backend Developer"], job_hyd_onsite) == 1.0
    assert compute_role_match(["Backend Developer"], job_remote_exp) == 0.2

    # Aggregate score unchanged when role_match_score is None, boosted when matched
    neutral_score, neutral_breakdown = aggregate_scores(
        0.7, 0.7, 0.7, 0.8, 0.8, 0.8, None, 1.0, 1.0
    )
    boosted_score, boosted_breakdown = aggregate_scores(
        0.7, 0.7, 0.7, 0.8, 0.8, 0.8, None, 1.0, 1.0, role_match_score=1.0
    )
    penalized_score, _ = aggregate_scores(
        0.7, 0.7, 0.7, 0.8, 0.8, 0.8, None, 1.0, 1.0, role_match_score=0.2
    )
    assert "role_match_score" not in neutral_breakdown
    assert boosted_breakdown["role_match_score"] == 1.0
    assert boosted_score > neutral_score > penalized_score


def test_score_pair_wires_job_preferences():
    applicant = MagicMock(spec=Applicant)
    applicant.id = 55
    applicant.location_city = "Pune"
    applicant.location_state = "Maharashtra"
    applicant.preferred_locations = ["Hyderabad, Telangana"]
    applicant.job_preferences = {
        "target_roles": ["Backend Developer"],
        "preferred_locations": ["Bengaluru, Karnataka", "Hyderabad, Telangana"],
        "work_types": ["hybrid"],
        "experience_tiers": ["intern"],
        "visa_sponsorship": False,
        "min_salary": None,
    }
    rec = MagicMock(spec=LLMParsedRecord)
    rec.normalized = {
        "personal": {"location": "Pune, Maharashtra"},
        "skills": [{"name": "Python"}],
        "education": [{"degree": "B.Tech", "cgpa": 8.5}],
        "experience": [],
    }
    applicant.parsed_record = rec

    ctx = RankingContext.__new__(RankingContext)
    ctx.semantic_scorer = MagicMock()
    ctx.semantic_scorer.score.return_value = 0.8
    ctx.document_scorer = MagicMock()
    ctx.document_scorer.score.return_value = 0.8
    ctx.personalization_scorer = MagicMock()
    ctx.personalization_scorer.get_multiplier.return_value = 1.0
    ctx.temporal_scorer = MagicMock()
    ctx.temporal_scorer.opportunity_multiplier.return_value = 1.0
    ctx.application_counts = {}

    matching_job = _StubJob(
        10,
        title="Backend Developer Intern",
        location_city="Hyderabad",
        location_state="Telangana",
        work_type="hybrid",
        experience_tier="intern",
    )
    mismatch_job = _StubJob(
        11,
        title="Senior Frontend Developer",
        location_city="Mumbai",
        location_state="Maharashtra",
        work_type="on-site",
        experience_tier="experienced",
    )

    match_breakdown = score_pair(
        applicant, matching_job, MagicMock(), ctx, 0.8, interview_score=None
    )
    mismatch_breakdown = score_pair(
        applicant, mismatch_job, MagicMock(), ctx, 0.8, interview_score=None
    )
    assert match_breakdown["location_score"] == 1.0
    assert match_breakdown["experience_fit"] >= 0.9
    assert match_breakdown["role_match_score"] == 1.0
    assert match_breakdown["final_score"] > mismatch_breakdown["final_score"]
