"""Tests for recommendation save/dismiss triage, feedback sync, and refresh preservation."""

from __future__ import annotations

import datetime
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.auth import get_current_user  # noqa: E402
from app.core.time import utcnow  # noqa: E402
from app.db import (  # noqa: E402
    Applicant,
    Base,
    Employer,
    Job,
    JobMetadata,
    JobRecommendation,
    LLMParsedRecord,
    User,
    UserFeedback,
)
from app.main import app, get_current_user_optional, get_db  # noqa: E402
from app.recommendation.reranking import persist_recommendations  # noqa: E402
from app.recommendation.scorers.personalization_scorer import PersonalizationScorer  # noqa: E402

STUDENT_A_ID = 101
STUDENT_B_ID = 102
EMPLOYER_USER_ID = 103

engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


def _make_job(
    db, employer_id: int, title: str, *, status: str = "approved", expires_at=None, tags=None
) -> Job:
    job = Job(
        employer_id=employer_id,
        title=title,
        description=f"Role for {title}",
        location_city="San Francisco",
        location_state="CA",
        work_type="remote",
        status=status,
        expires_at=expires_at,
    )
    db.add(job)
    db.commit()
    db.refresh(job)
    if tags is not None:
        db.add(JobMetadata(job_id=job.id, tags=tags))
        db.commit()
    return job


@pytest.fixture()
def env():
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()

    db.add_all(
        [
            User(
                id=STUDENT_A_ID,
                email="a@example.com",
                password_hash="x",
                role="student",
                name="Student A",
                is_active=True,
                is_verified=True,
            ),
            User(
                id=STUDENT_B_ID,
                email="b@example.com",
                password_hash="x",
                role="student",
                name="Student B",
                is_active=True,
                is_verified=True,
            ),
            User(
                id=EMPLOYER_USER_ID,
                email="emp@example.com",
                password_hash="x",
                role="employer",
                name="Employer",
                is_active=True,
                is_verified=True,
            ),
        ]
    )
    db.commit()

    app_a = Applicant(user_id=STUDENT_A_ID, applicant_id="app_triage_a", display_name="Student A")
    app_b = Applicant(user_id=STUDENT_B_ID, applicant_id="app_triage_b", display_name="Student B")
    employer = Employer(user_id=EMPLOYER_USER_ID, company_name="Acme Corp")
    db.add_all([app_a, app_b, employer])
    db.commit()
    db.refresh(app_a)
    db.refresh(app_b)
    db.refresh(employer)

    db.add(
        LLMParsedRecord(
            applicant_id=app_a.id,
            raw_llm_output={"skills": ["Python", "React"]},
            normalized={"skills": [{"name": "Python"}, {"name": "React"}]},
        )
    )
    db.commit()

    future = utcnow() + datetime.timedelta(days=30)
    past = utcnow() - datetime.timedelta(days=1)

    job_1 = _make_job(
        db, employer.id, "Frontend Engineer", expires_at=future, tags=["frontend", "react"]
    )
    job_2 = _make_job(
        db, employer.id, "Backend Engineer", expires_at=future, tags=["backend", "python"]
    )
    job_3 = _make_job(db, employer.id, "Unranked Active Role", expires_at=future, tags=["ml"])
    job_expired = _make_job(db, employer.id, "Expired Role", expires_at=past)
    job_pending = _make_job(db, employer.id, "Pending Role", status="pending", expires_at=future)

    initial_computed = utcnow() - datetime.timedelta(hours=30)
    db.add_all(
        [
            JobRecommendation(
                applicant_id=app_a.id,
                job_id=job_1.id,
                score=88.0,
                status="recommended",
                is_saved=False,
                computed_at=initial_computed,
                engine_version="v2",
            ),
            JobRecommendation(
                applicant_id=app_a.id,
                job_id=job_2.id,
                score=76.0,
                status="recommended",
                is_saved=False,
                computed_at=initial_computed,
                engine_version="v2",
            ),
        ]
    )
    db.commit()

    auth_state = {"user_id": STUDENT_A_ID}

    def override_db():
        yield db

    def override_user():
        if auth_state["user_id"] is None:
            from fastapi import HTTPException

            raise HTTPException(status_code=401, detail="Not authenticated")
        return db.scalars(select(User).where(User.id == auth_state["user_id"])).first()

    def override_user_optional():
        if auth_state["user_id"] is None:
            return None
        return db.scalars(select(User).where(User.id == auth_state["user_id"])).first()

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user
    app.dependency_overrides[get_current_user_optional] = override_user_optional
    client = TestClient(app)

    try:
        yield {
            "db": db,
            "client": client,
            "auth_state": auth_state,
            "app_a": app_a,
            "app_b": app_b,
            "employer": employer,
            "job_1": job_1,
            "job_2": job_2,
            "job_3": job_3,
            "job_expired": job_expired,
            "job_pending": job_pending,
            "initial_computed": initial_computed,
        }
    finally:
        app.dependency_overrides.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)


def test_save_unsave_syncs_feedback_and_get_recommendations(env):
    client = env["client"]
    db = env["db"]
    app_a = env["app_a"]
    job_1 = env["job_1"]

    # Save twice: feedback must stay deduplicated at 1 row
    r1 = client.patch(
        f"/api/recommendations/{app_a.id}/jobs/{job_1.id}/save", json={"is_saved": True}
    )
    assert r1.status_code == 200, r1.text
    assert r1.json() == {
        "job_id": job_1.id,
        "is_saved": True,
        "status": "recommended",
        "is_dismissed": False,
        "saved_count": 1,
    }

    r2 = client.patch(
        f"/api/recommendations/{app_a.id}/jobs/{job_1.id}/save", json={"is_saved": True}
    )
    assert r2.status_code == 200
    fb_rows = db.scalars(
        select(UserFeedback).where(
            UserFeedback.applicant_id == app_a.id,
            UserFeedback.job_id == job_1.id,
            UserFeedback.action_type == "save",
        )
    ).all()
    assert len(fb_rows) == 1

    # GET returns is_saved, saved_count, and saved_only filters down to bookmarked roles
    get_all = client.get(f"/api/recommendations/{app_a.id}").json()
    assert get_all["saved_count"] == 1
    by_id = {item["job"]["id"]: item for item in get_all["recommended"]}
    assert by_id[job_1.id]["is_saved"] is True
    assert by_id[env["job_2"].id]["is_saved"] is False

    get_saved = client.get(f"/api/recommendations/{app_a.id}?saved_only=true").json()
    assert get_saved["saved_count"] == 1
    assert [item["job"]["id"] for item in get_saved["recommended"]] == [job_1.id]

    # GET /api/job/{id} reflects recommendation_state for student
    detail = client.get(f"/api/job/{job_1.id}").json()
    assert detail["recommendation_state"]["is_saved"] is True
    assert detail["recommendation_state"]["is_dismissed"] is False

    # Unsave removes UserFeedback row and decrements saved_count
    r3 = client.patch(
        f"/api/recommendations/{app_a.id}/jobs/{job_1.id}/save", json={"is_saved": False}
    )
    assert r3.status_code == 200
    assert r3.json()["is_saved"] is False
    assert r3.json()["saved_count"] == 0
    assert (
        db.scalar(
            select(func.count())
            .select_from(UserFeedback)
            .where(
                UserFeedback.applicant_id == app_a.id,
                UserFeedback.job_id == job_1.id,
                UserFeedback.action_type == "save",
            )
        )
        == 0
    )


def test_dismiss_and_undo_dismiss_syncs_feedback_and_excludes_from_get(env):
    client = env["client"]
    db = env["db"]
    app_a = env["app_a"]
    job_2 = env["job_2"]

    r1 = client.patch(
        f"/api/recommendations/{app_a.id}/jobs/{job_2.id}/dismiss", json={"dismissed": True}
    )
    assert r1.status_code == 200
    assert r1.json()["is_dismissed"] is True
    assert r1.json()["status"] == "dismissed"

    assert (
        db.scalar(
            select(func.count())
            .select_from(UserFeedback)
            .where(
                UserFeedback.applicant_id == app_a.id,
                UserFeedback.job_id == job_2.id,
                UserFeedback.action_type == "dismiss",
            )
        )
        == 1
    )

    # Excluded from GET /api/recommendations
    get_res = client.get(f"/api/recommendations/{app_a.id}").json()
    returned_ids = [item["job"]["id"] for item in get_res["recommended"]]
    assert job_2.id not in returned_ids
    assert env["job_1"].id in returned_ids

    # Undo dismiss restores recommendation and removes negative feedback
    r2 = client.patch(
        f"/api/recommendations/{app_a.id}/jobs/{job_2.id}/dismiss", json={"dismissed": False}
    )
    assert r2.status_code == 200
    assert r2.json()["is_dismissed"] is False
    assert r2.json()["status"] == "recommended"
    assert (
        db.scalar(
            select(func.count())
            .select_from(UserFeedback)
            .where(
                UserFeedback.applicant_id == app_a.id,
                UserFeedback.job_id == job_2.id,
                UserFeedback.action_type == "dismiss",
            )
        )
        == 0
    )

    get_after = client.get(f"/api/recommendations/{app_a.id}").json()
    assert job_2.id in [item["job"]["id"] for item in get_after["recommended"]]


def test_upsert_for_unranked_active_job_does_not_reset_cooldown(env):
    client = env["client"]
    app_a = env["app_a"]
    job_3 = env["job_3"]

    # Initially not in cooldown (computed 30h ago)
    before = client.get(f"/api/recommendations/{app_a.id}").json()
    assert before["cooldown_active"] is False

    # Saving an active job outside job_recommendations upserts a row with computed_at=None
    r = client.patch(
        f"/api/recommendations/{app_a.applicant_id}/jobs/{job_3.id}/save", json={"is_saved": True}
    )
    assert r.status_code == 200
    assert r.json()["is_saved"] is True
    assert r.json()["saved_count"] == 1

    after = client.get(f"/api/recommendations/{app_a.id}?saved_only=true").json()
    assert after["cooldown_active"] is False
    assert [item["job"]["id"] for item in after["recommended"]] == [job_3.id]


def test_rejects_expired_and_pending_jobs(env):
    client = env["client"]
    app_a = env["app_a"]

    for bad_job in (env["job_expired"], env["job_pending"]):
        r_save = client.patch(
            f"/api/recommendations/{app_a.id}/jobs/{bad_job.id}/save", json={"is_saved": True}
        )
        assert r_save.status_code == 404
        r_dismiss = client.patch(
            f"/api/recommendations/{app_a.id}/jobs/{bad_job.id}/dismiss", json={"dismissed": True}
        )
        assert r_dismiss.status_code == 404


def test_authorization_rejects_unauth_employer_and_other_student(env):
    client = env["client"]
    app_a = env["app_a"]
    job_1 = env["job_1"]

    # Unauthenticated -> 401
    env["auth_state"]["user_id"] = None
    assert (
        client.patch(
            f"/api/recommendations/{app_a.id}/jobs/{job_1.id}/save", json={"is_saved": True}
        ).status_code
        == 401
    )

    # Employer -> 403
    env["auth_state"]["user_id"] = EMPLOYER_USER_ID
    assert (
        client.patch(
            f"/api/recommendations/{app_a.id}/jobs/{job_1.id}/save", json={"is_saved": True}
        ).status_code
        == 403
    )
    assert (
        client.patch(
            f"/api/recommendations/{app_a.id}/jobs/{job_1.id}/dismiss", json={"dismissed": True}
        ).status_code
        == 403
    )

    # Other student -> 403
    env["auth_state"]["user_id"] = STUDENT_B_ID
    assert (
        client.patch(
            f"/api/recommendations/{app_a.id}/jobs/{job_1.id}/save", json={"is_saved": True}
        ).status_code
        == 403
    )
    assert (
        client.patch(
            f"/api/recommendations/{app_a.id}/jobs/{job_1.id}/dismiss", json={"dismissed": True}
        ).status_code
        == 403
    )


def test_persist_recommendations_preserves_saved_dismissed_and_offlist_saved_jobs(env):
    client = env["client"]
    db = env["db"]
    app_a = env["app_a"]
    job_1 = env["job_1"]
    job_2 = env["job_2"]
    job_3 = env["job_3"]

    # Save job_1 (in fresh set), dismiss job_2 (in fresh set), and save job_3 (off-list active job)
    assert (
        client.patch(
            f"/api/recommendations/{app_a.id}/jobs/{job_1.id}/save", json={"is_saved": True}
        ).status_code
        == 200
    )
    assert (
        client.patch(
            f"/api/recommendations/{app_a.id}/jobs/{job_2.id}/dismiss", json={"dismissed": True}
        ).status_code
        == 200
    )
    assert (
        client.patch(
            f"/api/recommendations/{app_a.id}/jobs/{job_3.id}/save", json={"is_saved": True}
        ).status_code
        == 200
    )

    # Refresh only outputs job_1 and job_2 (job_3 fell outside top-N)
    fresh_reranked = [
        {"job": job_1, "score": 92.0, "breakdown": {}, "explanation": "Great fit"},
        {"job": job_2, "score": 81.0, "breakdown": {}, "explanation": "Good fit"},
    ]
    persist_recommendations(app_a, fresh_reranked, db)

    rows = {
        row.job_id: row
        for row in db.scalars(
            select(JobRecommendation).where(JobRecommendation.applicant_id == app_a.id)
        ).all()
    }
    assert set(rows.keys()) == {job_1.id, job_2.id, job_3.id}
    assert rows[job_1.id].is_saved is True
    assert rows[job_1.id].status == "recommended"
    assert rows[job_2.id].status == "dismissed"
    assert rows[job_2.id].is_saved is False
    assert rows[job_3.id].is_saved is True
    assert rows[job_3.id].status == "recommended"


def test_personalization_scorer_reads_save_and_dismiss_feedback(env):
    client = env["client"]
    db = env["db"]
    app_a = env["app_a"]
    job_1 = env["job_1"]
    job_2 = env["job_2"]

    assert (
        client.patch(
            f"/api/recommendations/{app_a.id}/jobs/{job_1.id}/save", json={"is_saved": True}
        ).status_code
        == 200
    )
    assert (
        client.patch(
            f"/api/recommendations/{app_a.id}/jobs/{job_2.id}/dismiss", json={"dismissed": True}
        ).status_code
        == 200
    )

    scorer = PersonalizationScorer(db)
    scorer.preload_preferences(app_a.id)

    # Save (+0.10 per tag/title word) boosts job_1; dismiss (-0.10) penalizes job_2
    assert scorer.get_multiplier(app_a.id, job_1) > 1.0
    assert scorer.get_multiplier(app_a.id, job_2) < 1.0


def test_cross_toggle_save_and_dismiss_are_mutually_exclusive(env):
    client = env["client"]
    db = env["db"]
    app_a = env["app_a"]
    job_1 = env["job_1"]

    def _feedback_actions() -> list[str]:
        return [
            row.action_type
            for row in db.scalars(
                select(UserFeedback).where(
                    UserFeedback.applicant_id == app_a.id, UserFeedback.job_id == job_1.id
                )
            ).all()
        ]

    # Dismiss first, then save: saving must restore status to "recommended" and clear dismiss feedback
    r_dismiss = client.patch(
        f"/api/recommendations/{app_a.id}/jobs/{job_1.id}/dismiss", json={"dismissed": True}
    )
    assert r_dismiss.status_code == 200
    assert r_dismiss.json() == {
        "job_id": job_1.id,
        "is_saved": False,
        "status": "dismissed",
        "is_dismissed": True,
        "saved_count": 0,
    }
    assert _feedback_actions() == ["dismiss"]

    r_save = client.patch(
        f"/api/recommendations/{app_a.id}/jobs/{job_1.id}/save", json={"is_saved": True}
    )
    assert r_save.status_code == 200
    assert r_save.json() == {
        "job_id": job_1.id,
        "is_saved": True,
        "status": "recommended",
        "is_dismissed": False,
        "saved_count": 1,
    }
    assert _feedback_actions() == ["save"]

    # Dismissing a saved job must clear is_saved, remove save feedback, and decrement saved_count
    r_dismiss_again = client.patch(
        f"/api/recommendations/{app_a.id}/jobs/{job_1.id}/dismiss", json={"dismissed": True}
    )
    assert r_dismiss_again.status_code == 200
    assert r_dismiss_again.json() == {
        "job_id": job_1.id,
        "is_saved": False,
        "status": "dismissed",
        "is_dismissed": True,
        "saved_count": 0,
    }
    assert _feedback_actions() == ["dismiss"]


def test_noop_unsave_and_undo_dismiss_on_missing_row_do_not_insert(env):
    client = env["client"]
    db = env["db"]
    app_a = env["app_a"]
    job_3 = env["job_3"]

    r_unsave = client.patch(
        f"/api/recommendations/{app_a.id}/jobs/{job_3.id}/save", json={"is_saved": False}
    )
    assert r_unsave.status_code == 200
    assert r_unsave.json() == {
        "job_id": job_3.id,
        "is_saved": False,
        "status": None,
        "is_dismissed": False,
        "saved_count": 0,
    }

    r_undo = client.patch(
        f"/api/recommendations/{app_a.id}/jobs/{job_3.id}/dismiss", json={"dismissed": False}
    )
    assert r_undo.status_code == 200
    assert r_undo.json() == {
        "job_id": job_3.id,
        "is_saved": False,
        "status": None,
        "is_dismissed": False,
        "saved_count": 0,
    }

    assert (
        db.scalar(
            select(func.count())
            .select_from(JobRecommendation)
            .where(JobRecommendation.applicant_id == app_a.id, JobRecommendation.job_id == job_3.id)
        )
        == 0
    )


@pytest.mark.parametrize(
    ("endpoint", "payload", "expected_saved", "expected_status", "expected_dismissed"),
    [
        ("save", {"is_saved": True}, True, "recommended", False),
        ("dismiss", {"dismissed": True}, False, "dismissed", True),
    ],
)
def test_integrity_error_retries_once_and_recovers(
    env,
    monkeypatch,
    endpoint,
    payload,
    expected_saved,
    expected_status,
    expected_dismissed,
):
    client = env["client"]
    db = env["db"]
    app_a = env["app_a"]
    job_3 = env["job_3"]

    orig_commit = db.commit
    orig_rollback = db.rollback
    commit_calls = 0
    rollback_calls = 0

    def flaky_commit():
        nonlocal commit_calls
        commit_calls += 1
        if commit_calls == 1:
            raise IntegrityError("INSERT INTO job_recommendations", {}, Exception("unique"))
        return orig_commit()

    def tracking_rollback():
        nonlocal rollback_calls
        rollback_calls += 1
        orig_rollback()
        # Simulate the concurrent transaction that won the insert race before our retry
        other_db = TestingSessionLocal()
        try:
            other_db.add(
                JobRecommendation(
                    applicant_id=app_a.id,
                    job_id=job_3.id,
                    score=0.0,
                    status="recommended",
                    is_saved=False,
                    engine_version="v2",
                    is_fallback=False,
                )
            )
            other_db.commit()
        finally:
            other_db.close()

    monkeypatch.setattr(db, "commit", flaky_commit)
    monkeypatch.setattr(db, "rollback", tracking_rollback)

    res = client.patch(f"/api/recommendations/{app_a.id}/jobs/{job_3.id}/{endpoint}", json=payload)
    assert res.status_code == 200, res.text
    assert commit_calls == 2
    assert rollback_calls == 1
    assert res.json() == {
        "job_id": job_3.id,
        "is_saved": expected_saved,
        "status": expected_status,
        "is_dismissed": expected_dismissed,
        "saved_count": 1 if expected_saved else 0,
    }

    rows = db.scalars(
        select(JobRecommendation).where(
            JobRecommendation.applicant_id == app_a.id, JobRecommendation.job_id == job_3.id
        )
    ).all()
    assert len(rows) == 1
    assert rows[0].is_saved is expected_saved
    assert rows[0].status == expected_status
    assert (
        db.scalar(
            select(func.count())
            .select_from(UserFeedback)
            .where(
                UserFeedback.applicant_id == app_a.id,
                UserFeedback.job_id == job_3.id,
                UserFeedback.action_type == endpoint,
            )
        )
        == 1
    )


def test_integrity_error_propagates_after_single_retry(env, monkeypatch):
    client = env["client"]
    db = env["db"]
    app_a = env["app_a"]
    job_3 = env["job_3"]

    orig_rollback = db.rollback
    commit_calls = 0
    rollback_calls = 0

    def always_failing_commit():
        nonlocal commit_calls
        commit_calls += 1
        raise IntegrityError("INSERT INTO job_recommendations", {}, Exception("unique"))

    def tracking_rollback():
        nonlocal rollback_calls
        rollback_calls += 1
        return orig_rollback()

    monkeypatch.setattr(db, "commit", always_failing_commit)
    monkeypatch.setattr(db, "rollback", tracking_rollback)

    with pytest.raises(IntegrityError):
        client.patch(
            f"/api/recommendations/{app_a.id}/jobs/{job_3.id}/save", json={"is_saved": True}
        )

    assert commit_calls == 2
    assert rollback_calls == 1
