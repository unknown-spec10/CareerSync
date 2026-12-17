"""Tests for standalone learning path generation (manual goal and job skill-gap modes)."""

from __future__ import annotations

import datetime
import sys
from pathlib import Path
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import app.api_deps as api_deps  # noqa: E402
import app.learning.generator as gen_mod  # noqa: E402
from app.auth import get_current_user, get_current_user_optional  # noqa: E402
from app.core.credit_service import CreditService  # noqa: E402
from app.core.time import utcnow  # noqa: E402
from app.db import (  # noqa: E402
    Applicant,
    Base,
    CreditAccount,
    Employer,
    Job,
    LearningPath,
    LLMParsedRecord,
    User,
)
from app.learning.paths import soft_delete  # noqa: E402
from app.learning.prompts import ProviderOutputUnavailable  # noqa: E402
from app.main import app, get_db  # noqa: E402

STUDENT_USER_ID = 9101
EMPLOYER_USER_ID = 9102

engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


def _fake_assemble_curriculum(
    *,
    objectives,
    video_candidates,
    problem_candidates,
    target_role,
    experience_level,
    repair_feedback=None,
):
    """Build a valid grounded assembly payload referencing real candidate P-refs."""
    stages = []
    used_p = 0
    for idx, obj in enumerate(objectives):
        problems = []
        if used_p < len(problem_candidates):
            problems.append(
                {
                    "problem_ref": problem_candidates[used_p]["ref"],
                    "practice_focus": f"Practice {obj['title']}",
                }
            )
            used_p += 1
        stages.append(
            {
                "week": f"Week {idx + 1}",
                "objective_ref": obj["id"],
                "title": f"Stage {idx + 1}: {obj['title'][:32]}",
                "skill_focus": obj["title"],
                "action": f"Study and implement {obj['title']}",
                "why_recommended": f"Targets {target_role} ({experience_level}) readiness.",
                "what_it_achieves": f"Builds confidence in {obj['title']}.",
                "video_ref": None,
                "problems": problems,
            }
        )
    return {
        "roadmap_stages": stages,
        "recommended_projects": [
            {
                "title": f"{target_role} Capstone",
                "description": "Build a small service with unit tests and clear acceptance criteria.",
                "skills_practiced": [obj["title"] for obj in objectives[:2]],
            }
        ],
    }


@pytest.fixture()
def env(monkeypatch):
    Base.metadata.drop_all(bind=engine)
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()

    student_user = User(
        id=STUDENT_USER_ID,
        email="standalone.student@example.com",
        password_hash="not-a-real-hash",
        role="student",
        is_active=True,
        is_verified=True,
    )
    employer_user = User(
        id=EMPLOYER_USER_ID,
        email="standalone.employer@example.com",
        password_hash="not-a-real-hash",
        role="employer",
        is_active=True,
        is_verified=True,
    )
    db.add_all([student_user, employer_user])
    db.flush()

    applicant = Applicant(
        user_id=STUDENT_USER_ID,
        applicant_id="app_standalone_test_0001",
    )
    db.add(applicant)
    db.flush()

    parsed = LLMParsedRecord(
        applicant_id=applicant.id,
        raw_llm_output="{}",
        normalized={
            "personal": {"name": "Standalone Student"},
            "skills": [{"name": "Python"}, {"name": "Git"}],
            "experience": [],
        },
    )
    db.add(parsed)

    account = CreditAccount(
        applicant_id=applicant.id,
        current_credits=60,
        next_refill_at=utcnow() + datetime.timedelta(days=7),
        is_premium=False,
    )
    db.add(account)

    employer = Employer(
        user_id=EMPLOYER_USER_ID,
        company_name="Acme Systems",
    )
    db.add(employer)
    db.flush()

    approved_job = Job(
        employer_id=employer.id,
        title="Backend Developer",
        description="Build reliable backend APIs.",
        required_skills=[
            {"name": "Python", "level": "Intermediate"},
            {"name": "SQL", "level": "Intermediate"},
            {"name": "Docker", "level": "Beginner"},
        ],
        status="approved",
        expires_at=utcnow() + datetime.timedelta(days=30),
    )
    expired_job = Job(
        employer_id=employer.id,
        title="Expired Role",
        description="Old listing.",
        required_skills=[{"name": "SQL"}],
        status="approved",
        expires_at=utcnow() - datetime.timedelta(days=1),
    )
    pending_job = Job(
        employer_id=employer.id,
        title="Pending Role",
        description="Not approved yet.",
        required_skills=[{"name": "SQL"}],
        status="pending",
    )
    matched_job = Job(
        employer_id=employer.id,
        title="Python Developer",
        description="Already matched.",
        required_skills=[{"name": "Python"}, {"name": "Git"}],
        status="approved",
        expires_at=utcnow() + datetime.timedelta(days=30),
    )
    db.add_all([approved_job, expired_job, pending_job, matched_job])
    db.commit()
    db.refresh(applicant)
    db.refresh(approved_job)
    db.refresh(expired_job)
    db.refresh(pending_job)
    db.refresh(matched_job)

    def _override_db():
        s = TestingSessionLocal()
        try:
            yield s
        finally:
            s.close()

    def _override_user():
        return student_user

    app.dependency_overrides[get_db] = _override_db
    app.dependency_overrides[api_deps.get_db] = _override_db
    app.dependency_overrides[get_current_user] = _override_user
    app.dependency_overrides[get_current_user_optional] = _override_user
    monkeypatch.setattr(gen_mod, "_YOUTUBE_MEMORY_CACHE", {})
    monkeypatch.setattr(gen_mod, "get_youtube_keys", lambda: [])

    client = TestClient(app)
    yield {
        "client": client,
        "db": db,
        "applicant": applicant,
        "approved_job": approved_job,
        "expired_job": expired_job,
        "pending_job": pending_job,
        "matched_job": matched_job,
    }

    app.dependency_overrides.clear()
    db.close()


def test_manual_learning_path_generation_without_mock_interview(env):
    """A student with >=10 credits and zero mock interviews can create a manual path."""
    captured_roles: list[str] = []

    def _capture_diagnose(focus_skills, target_role, experience_level, *, source="manual"):
        captured_roles.append(target_role)
        return gen_mod.deterministic_goal_objectives(focus_skills, target_role, experience_level)

    with (
        patch.object(gen_mod, "diagnose_goal_objectives", side_effect=_capture_diagnose),
        patch.object(gen_mod, "assemble_curriculum", side_effect=_fake_assemble_curriculum),
    ):
        res = env["client"].post(
            "/api/learning-paths/generate",
            json={
                # Includes employer/PII text that must be classified by resolve_role
                "target_role": "Senior Backend Developer at SecretCorp (john@secret.com)",
                "experience_level": "mid-level",
                "focus_skills": ["Dynamic Programming", "SQL", "System Design"],
            },
        )

    assert res.status_code == 200, res.text
    body = res.json()
    assert body["already_exists"] is False
    assert body["generation_source"] == "llm_generated"
    assert isinstance(body["path_id"], int)

    # Role was classified through resolve_role before reaching the prompt
    assert captured_roles == ["Backend Developer"]

    db = env["db"]
    db.expire_all()
    path = db.get(LearningPath, body["path_id"])
    assert path is not None
    assert path.generated_from == "manual"
    assert path.source_session_id is None
    assert path.job_id is None
    assert set(path.skill_gaps.keys()) == {"Dynamic Programming", "SQL", "System Design"}
    assert len(path.topics_outline) == 3

    account = db.query(CreditAccount).filter_by(applicant_id=env["applicant"].id).first()
    assert account.current_credits == 50  # 60 - 10


def test_job_learning_path_computes_missing_skills_and_is_idempotent(env):
    """Job mode computes missing required skills and never charges twice for the same job."""
    job = env["approved_job"]
    captured_skills: list[list[str]] = []

    def _capture_diagnose(focus_skills, target_role, experience_level, *, source="manual"):
        captured_skills.append(list(focus_skills))
        assert source == "job"
        return gen_mod.deterministic_goal_objectives(focus_skills, target_role, experience_level)

    with (
        patch.object(gen_mod, "diagnose_goal_objectives", side_effect=_capture_diagnose),
        patch.object(gen_mod, "assemble_curriculum", side_effect=_fake_assemble_curriculum),
    ):
        first = env["client"].post("/api/learning-paths/generate", json={"job_id": job.id})
        assert first.status_code == 200, first.text
        first_body = first.json()
        assert first_body["already_exists"] is False

        # Python is on the student's profile; only SQL and Docker are missing
        assert captured_skills == [["SQL", "Docker"]]

        db = env["db"]
        db.expire_all()
        path = db.get(LearningPath, first_body["path_id"])
        assert path.generated_from == "job"
        assert path.job_id == job.id
        assert path.source_session_id is None

        account = db.query(CreditAccount).filter_by(applicant_id=env["applicant"].id).first()
        assert account.current_credits == 50

        # Even if the student now has 0 credits, repeat click returns existing path for free
        account.current_credits = 0
        db.commit()

        second = env["client"].post("/api/learning-paths/generate", json={"job_id": job.id})
        assert second.status_code == 200, second.text
        second_body = second.json()
        assert second_body["already_exists"] is True
        assert second_body["path_id"] == first_body["path_id"]
        assert len(captured_skills) == 1  # Pipeline did not re-run

        # Soft-deleting and calling again restores in place for free
        db.expire_all()
        path = db.get(LearningPath, first_body["path_id"])
        soft_delete(path)
        db.commit()

        third = env["client"].post("/api/learning-paths/generate", json={"job_id": job.id})
        assert third.status_code == 200, third.text
        assert third.json()["already_exists"] is True
        assert third.json()["path_id"] == first_body["path_id"]

        db.expire_all()
        restored = db.get(LearningPath, first_body["path_id"])
        assert restored.is_deleted is False


def test_validation_and_error_status_codes(env):
    """Route enforces 400, 402, 404, 422, and 502 contracts."""
    client = env["client"]

    # Manual mode with empty skills -> 400
    r_empty = client.post(
        "/api/learning-paths/generate",
        json={"target_role": "Backend Developer", "focus_skills": []},
    )
    assert r_empty.status_code == 400

    # Manual mode with >5 skills -> 422
    r_too_many = client.post(
        "/api/learning-paths/generate",
        json={"focus_skills": ["A", "B", "C", "D", "E", "F"]},
    )
    assert r_too_many.status_code == 422

    # Nonexistent, expired, or pending jobs -> 404
    assert client.post("/api/learning-paths/generate", json={"job_id": 999999}).status_code == 404
    assert (
        client.post(
            "/api/learning-paths/generate", json={"job_id": env["expired_job"].id}
        ).status_code
        == 404
    )
    assert (
        client.post(
            "/api/learning-paths/generate", json={"job_id": env["pending_job"].id}
        ).status_code
        == 404
    )

    # Job with zero missing required skills -> 400
    r_matched = client.post("/api/learning-paths/generate", json={"job_id": env["matched_job"].id})
    assert r_matched.status_code == 400

    # Provider unavailable -> 502 without persisting or charging
    with (
        patch.object(
            gen_mod,
            "diagnose_goal_objectives",
            side_effect=lambda focus_skills, target_role, experience_level, **kw: (
                gen_mod.deterministic_goal_objectives(focus_skills, target_role, experience_level)
            ),
        ),
        patch.object(
            gen_mod,
            "assemble_curriculum",
            side_effect=ProviderOutputUnavailable("The learning path could not be generated."),
        ),
    ):
        r_502 = client.post(
            "/api/learning-paths/generate",
            json={"target_role": "Backend Developer", "focus_skills": ["SQL"]},
        )
    assert r_502.status_code == 502

    # Insufficient credits -> 402
    db = env["db"]
    account = db.query(CreditAccount).filter_by(applicant_id=env["applicant"].id).first()
    account.current_credits = 5
    db.commit()
    r_402 = client.post(
        "/api/learning-paths/generate",
        json={"target_role": "Backend Developer", "focus_skills": ["SQL"]},
    )
    assert r_402.status_code == 402


def test_credit_deduction_failure_rolls_back_learning_path_row(env):
    """If credit deduction fails, the newly inserted LearningPath row is deleted and 402 returned."""
    with (
        patch.object(
            gen_mod,
            "diagnose_goal_objectives",
            side_effect=lambda focus_skills, target_role, experience_level, **kw: (
                gen_mod.deterministic_goal_objectives(focus_skills, target_role, experience_level)
            ),
        ),
        patch.object(gen_mod, "assemble_curriculum", side_effect=_fake_assemble_curriculum),
        patch.object(CreditService, "charge_for_success", side_effect=RuntimeError("ledger error")),
    ):
        res = env["client"].post(
            "/api/learning-paths/generate",
            json={"target_role": "Backend Developer", "focus_skills": ["SQL", "Redis"]},
        )

    assert res.status_code == 402
    db = env["db"]
    db.expire_all()
    assert db.query(LearningPath).filter_by(applicant_id=env["applicant"].id).count() == 0


def test_manual_learning_path_retry_is_idempotent(env):
    """A retried manual request with the same key must not double-charge or re-run the pipeline."""
    calls = {"diagnose": 0, "assemble": 0}

    def _diagnose(focus_skills, target_role, experience_level, *, source="manual"):
        calls["diagnose"] += 1
        return gen_mod.deterministic_goal_objectives(focus_skills, target_role, experience_level)

    def _assemble(**kwargs):
        calls["assemble"] += 1
        return _fake_assemble_curriculum(**kwargs)

    payload = {
        "target_role": "Backend Developer",
        "experience_level": "mid-level",
        "focus_skills": ["SQL", "Redis"],
        "idempotency_key": "retry-key-1",
    }
    with (
        patch.object(gen_mod, "diagnose_goal_objectives", side_effect=_diagnose),
        patch.object(gen_mod, "assemble_curriculum", side_effect=_assemble),
    ):
        first = env["client"].post("/api/learning-paths/generate", json=payload)
        assert first.status_code == 200, first.text
        second = env["client"].post("/api/learning-paths/generate", json=payload)
        assert second.status_code == 200, second.text

    assert first.json()["already_exists"] is False
    assert second.json()["already_exists"] is True
    assert second.json()["path_id"] == first.json()["path_id"]
    assert calls == {"diagnose": 1, "assemble": 1}

    db = env["db"]
    db.expire_all()
    assert db.query(LearningPath).filter_by(applicant_id=env["applicant"].id).count() == 1
    account = db.query(CreditAccount).filter_by(applicant_id=env["applicant"].id).first()
    assert account.current_credits == 50


def test_manual_learning_path_rejects_mixed_job_and_manual_fields(env):
    res = env["client"].post(
        "/api/learning-paths/generate",
        json={"job_id": env["approved_job"].id, "target_role": "Backend Developer"},
    )
    assert res.status_code == 422


def test_manual_learning_path_rejects_contact_details_in_focus_skills(env):
    res = env["client"].post(
        "/api/learning-paths/generate",
        json={"focus_skills": ["SQL", "john@secret.com"]},
    )
    assert res.status_code == 422


def test_manual_learning_path_auto_provisions_applicant_and_credits_without_resume(env):
    """A newly signed-up student with no Applicant row can create a manual learning path."""
    db = env["db"]
    new_user = User(
        id=9199,
        email="brand.new.student@example.com",
        name="Aarav Sharma",
        password_hash="not-a-real-hash",
        role="student",
        is_active=True,
        is_verified=True,
    )
    db.add(new_user)
    db.commit()

    app.dependency_overrides[get_current_user] = lambda: new_user
    app.dependency_overrides[get_current_user_optional] = lambda: new_user

    with (
        patch.object(
            gen_mod,
            "diagnose_goal_objectives",
            side_effect=lambda focus_skills, target_role, experience_level, **kw: (
                gen_mod.deterministic_goal_objectives(focus_skills, target_role, experience_level)
            ),
        ),
        patch.object(gen_mod, "assemble_curriculum", side_effect=_fake_assemble_curriculum),
    ):
        res = env["client"].post(
            "/api/learning-paths/generate",
            json={
                "target_role": "Backend Developer",
                "experience_level": "junior",
                "focus_skills": ["SQL", "REST APIs"],
            },
        )

    assert res.status_code == 200, res.text
    body = res.json()
    assert isinstance(body["path_id"], int)
    assert isinstance(body["applicant_id"], int)
    assert body["already_exists"] is False

    db.expire_all()
    applicants = db.query(Applicant).filter_by(user_id=new_user.id).all()
    assert len(applicants) == 1
    assert applicants[0].id == body["applicant_id"]
    assert applicants[0].parsed_record is None

    accounts = db.query(CreditAccount).filter_by(applicant_id=applicants[0].id).all()
    assert len(accounts) == 1
    assert accounts[0].current_credits == 50  # 60 default - 10 cost

    path = db.get(LearningPath, body["path_id"])
    assert path is not None
    assert path.applicant_id == applicants[0].id
    assert path.generated_from == "manual"

    # GET /api/student/applicant reflects that no parsed resume exists yet
    applicant_res = env["client"].get("/api/student/applicant")
    assert applicant_res.status_code == 200
    assert applicant_res.json()["id"] == applicants[0].id
    assert applicant_res.json()["has_parsed_resume"] is False

    # Job mode still requires a parsed resume even after manual auto-provisioning
    job_res = env["client"].post(
        "/api/learning-paths/generate",
        json={"job_id": env["approved_job"].id},
    )
    assert job_res.status_code == 404
    assert "upload your resume" in job_res.json()["detail"].lower()


def test_job_learning_path_returns_404_when_no_applicant_exists(env):
    """Job mode rejects a student with no Applicant row with a clear 404 resume prompt."""
    db = env["db"]
    new_user = User(
        id=9198,
        email="no.applicant.job@example.com",
        name="New Student",
        password_hash="not-a-real-hash",
        role="student",
        is_active=True,
        is_verified=True,
    )
    db.add(new_user)
    db.commit()

    app.dependency_overrides[get_current_user] = lambda: new_user
    app.dependency_overrides[get_current_user_optional] = lambda: new_user

    res = env["client"].post(
        "/api/learning-paths/generate",
        json={"job_id": env["approved_job"].id},
    )
    assert res.status_code == 404
    assert "upload your resume" in res.json()["detail"].lower()
    db.expire_all()
    assert db.query(Applicant).filter_by(user_id=new_user.id).count() == 0


def test_manual_applicant_provisioning_handles_concurrent_integrity_error(env):
    """Concurrent IntegrityError on uq_applicants_user_id rolls back and re-selects the row."""
    from sqlalchemy.exc import IntegrityError

    from app.learning.router import _get_or_create_manual_applicant

    db = env["db"]
    race_user = User(
        id=9197,
        email="race.student@example.com",
        name="Race Student",
        password_hash="not-a-real-hash",
        role="student",
        is_active=True,
        is_verified=True,
    )
    db.add(race_user)
    db.commit()

    # Pre-insert the winning row in a separate session so rollback + re-select finds it.
    other_session = TestingSessionLocal()
    try:
        winning_applicant = Applicant(
            user_id=race_user.id,
            applicant_id="app_winner_concurrent_01",
            display_name="Race Student",
        )
        other_session.add(winning_applicant)
        other_session.commit()
        other_session.refresh(winning_applicant)
        winner_id = winning_applicant.id
    finally:
        other_session.close()

    real_latest = __import__(
        "app.db.helpers", fromlist=["latest_applicant_for_user"]
    ).latest_applicant_for_user
    lookups = {"count": 0}

    def _stale_then_real(session, user_id, **kwargs):
        lookups["count"] += 1
        if lookups["count"] == 1:
            return None  # Simulate stale pre-race read
        return real_latest(session, user_id, **kwargs)

    real_flush = db.flush

    def _fail_first_flush():
        raise IntegrityError("INSERT INTO applicants", {}, Exception("UNIQUE constraint failed"))

    with (
        patch("app.learning.router.latest_applicant_for_user", side_effect=_stale_then_real),
        patch.object(db, "flush", side_effect=_fail_first_flush) as flush_mock,
    ):
        # After rollback, CreditService.get_or_create_account calls db.flush() -> restore it
        def _fail_once_then_real():
            flush_mock.side_effect = real_flush
            raise IntegrityError(
                "INSERT INTO applicants", {}, Exception("UNIQUE constraint failed")
            )

        flush_mock.side_effect = _fail_once_then_real
        resolved = _get_or_create_manual_applicant(race_user, db)

    assert resolved.id == winner_id
    db.expire_all()
    assert db.query(Applicant).filter_by(user_id=race_user.id).count() == 1
    assert db.query(CreditAccount).filter_by(applicant_id=winner_id).count() == 1
