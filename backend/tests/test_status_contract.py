"""The HTTP status vocabulary, pinned route by route.

``AGENTS.md`` fixes one vocabulary — 401 auth, 402 credit/eligibility, 403 ownership,
404 missing row, 409 state conflict, 429 throttled — and the audit found routes that
disagreed with it. This module is the table that stops them drifting apart again:

* ``POST /api/jobs/{job_id}/apply`` — missing profile 404 (was 400), duplicate 409 (was 400);
  a lost unique-index race answers the same 409 with one row left, not a 500
* ``POST /api/live-interview/{id}/turn`` — a ready/abandoned session answers 409
  (the retired written-flow answer case, converted at cutover)
* ``PATCH /api/student/applications/{id}/status`` — missing profile 404 (was 403),
  illegal transition 409 (was 400); a malformed status value stays 400
* ``POST /api/interview/generate-learning-path/{session_id}`` — the generator's
  ``ValueError`` channel is mapped: 404 missing, 409 not-completed, 402 eligibility,
  anything unrecognised 400
* ``/api/learning-paths`` — genuine ownership stays 403, a row the caller cannot see is 404
* ``/api/credits`` — a missing profile row is 404

The fixture shape follows ``test_remaining_routes.py``: a private in-memory database
with ``StaticPool``, every identity/database dependency overridden, and ``TestClient(app)``
built without a context manager so the application's startup event never fires.
"""

from __future__ import annotations

import datetime as dt
import importlib
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

import app.api_deps as api_deps  # noqa: E402
import app.recommendation.ranking as ranking_module  # noqa: E402
from app.auth import (  # noqa: E402
    get_current_user,
    get_current_user_optional,
    get_password_hash,
)
from app.core.time import utcnow
from app.db import (  # noqa: E402
    Applicant,
    Base,
    CreditAccount,
    Employer,
    Job,
    JobApplication,
    LearningPath,
    LiveProblem,
    LiveSession,
    User,
)
from app.main import app, get_db  # noqa: E402

STUDENT_ID = 401
NO_PROFILE_ID = 402
OTHER_STUDENT_ID = 403
EMPLOYER_USER_ID = 404

PASSWORD_HASH = get_password_hash("correct-horse-battery-staple")

engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


def _job(db, employer_id: int, title: str, *, days_until_expiry: int = 30) -> Job:
    job = Job(
        employer_id=employer_id,
        title=title,
        description=f"Description for {title}",
        location_city="Pune",
        location_state="MH",
        work_type="remote",
        required_skills=[{"name": "Python", "level": "required"}],
        status="approved",
        expires_at=utcnow() + dt.timedelta(days=days_until_expiry),
    )
    db.add(job)
    db.commit()
    db.refresh(job)
    return job


@pytest.fixture()
def env():
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()

    db.add_all(
        [
            User(
                id=STUDENT_ID,
                email="contract.student@example.com",
                password_hash=PASSWORD_HASH,
                role="student",
                name="Ada Student",
                is_active=True,
                is_verified=True,
            ),
            User(
                id=NO_PROFILE_ID,
                email="contract.noprofile@example.com",
                password_hash=PASSWORD_HASH,
                role="student",
                name="No Profile",
                is_active=True,
                is_verified=True,
            ),
            User(
                id=OTHER_STUDENT_ID,
                email="contract.other@example.com",
                password_hash=PASSWORD_HASH,
                role="student",
                name="Other Student",
                is_active=True,
                is_verified=True,
            ),
            User(
                id=EMPLOYER_USER_ID,
                email="contract.employer@example.com",
                password_hash=PASSWORD_HASH,
                role="employer",
                name="Employer",
                is_active=True,
                is_verified=True,
            ),
        ]
    )
    db.commit()

    employer = Employer(user_id=EMPLOYER_USER_ID, company_name="Acme Corp")
    db.add(employer)
    db.commit()
    db.refresh(employer)

    student = Applicant(
        user_id=STUDENT_ID,
        applicant_id="app_" + "c" * 32,
        display_name="Ada Student",
        location_city="Pune",
        location_state="MH",
    )
    other = Applicant(
        user_id=OTHER_STUDENT_ID,
        applicant_id="app_" + "d" * 32,
        display_name="Other Student",
        location_city="Pune",
        location_state="MH",
    )
    db.add_all([student, other])
    db.commit()
    db.refresh(student)
    db.refresh(other)

    db.add(
        CreditAccount(
            applicant_id=student.id,
            current_credits=42,
            total_earned=52,
            total_spent=10,
            last_refill_at=utcnow(),
            next_refill_at=utcnow() + dt.timedelta(days=5),
            weekly_credit_limit=60,
            is_premium=False,
        )
    )
    db.commit()

    active_job = _job(db, employer.id, "Backend Engineer")
    other_job = _job(db, employer.id, "Data Engineer")
    expired_job = _job(db, employer.id, "Expired Role", days_until_expiry=-1)

    application = JobApplication(
        applicant_id=student.id,
        job_id=active_job.id,
        status="applied",
        cover_letter="Hire me",
    )
    db.add(application)
    db.commit()
    db.refresh(application)

    db.add(LiveProblem(id="rate-limiter", title="Rate Limiter", statement="s"))
    db.commit()
    session = LiveSession(
        applicant_id=student.id,
        problem_id="rate-limiter",
        status="ready",
        overall_score=0.8,
        completed_at=utcnow(),
    )
    other_session = LiveSession(
        applicant_id=other.id,
        problem_id="rate-limiter",
        status="ready",
        overall_score=0.8,
        completed_at=utcnow(),
    )
    db.add_all([session, other_session])
    db.commit()
    db.refresh(session)
    db.refresh(other_session)

    own_path = LearningPath(applicant_id=student.id, skill_gaps={"DBMS": "weak"})
    other_path = LearningPath(applicant_id=other.id, skill_gaps={"DBMS": "weak"})
    db.add_all([own_path, other_path])
    db.commit()
    db.refresh(own_path)
    db.refresh(other_path)

    state = {"user_id": STUDENT_ID}

    def override_db():
        yield db

    def override_user():
        return db.query(User).filter(User.id == state["user_id"]).first()

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[api_deps.get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user
    app.dependency_overrides[get_current_user_optional] = override_user

    client = TestClient(app)
    try:
        yield {
            "client": client,
            "db": db,
            "state": state,
            "student": student,
            "other": other,
            "active_job": active_job,
            "other_job": other_job,
            "expired_job": expired_job,
            "application": application,
            "session": session,
            "other_session": other_session,
            "own_path": own_path,
            "other_path": other_path,
        }
    finally:
        app.dependency_overrides.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)


def _call(env, method: str, path: str, user_id: int, body):
    env["state"]["user_id"] = user_id
    kwargs = {"json": body} if body is not None else {}
    return getattr(env["client"], method)(path, **kwargs)


# ------------------------------------------------------------------ the table


def _status_cases(env):
    """``(method, path, user, body, expected, detail)`` for every static rejection."""
    return [
        # POST /api/jobs/{job_id}/apply
        (
            "post",
            f"/api/jobs/{env['expired_job'].id}/apply",
            STUDENT_ID,
            {"job_id": env["expired_job"].id},
            404,
            "Job not found or not available",
        ),
        (
            "post",
            "/api/jobs/999999/apply",
            STUDENT_ID,
            {"job_id": 999999},
            404,
            "Job not found or not available",
        ),
        (
            "post",
            f"/api/jobs/{env['active_job'].id}/apply",
            NO_PROFILE_ID,
            {"job_id": env["active_job"].id},
            404,
            "Please upload your resume first",
        ),
        (
            "post",
            f"/api/jobs/{env['active_job'].id}/apply",
            STUDENT_ID,
            {"job_id": env["active_job"].id},
            409,
            "You have already applied to this job",
        ),
        # POST /api/live-interview/{id}/turn on a session that is no longer active
        # (the live equivalent of the retired written-flow answer case)
        (
            "post",
            f"/api/live-interview/{env['session'].id}/turn",
            STUDENT_ID,
            {"trigger": "USER_MESSAGE", "text": "Too late."},
            409,
            "Live session is ready, not active.",
        ),
        # PATCH /api/student/applications/{application_id}/status
        (
            "patch",
            "/api/student/applications/999999/status",
            STUDENT_ID,
            "withdrawn",
            404,
            "Application not found",
        ),
        (
            "patch",
            f"/api/student/applications/{env['application'].id}/status",
            STUDENT_ID,
            "pending",
            400,
            "Invalid status. Students can only update status to: accepted, declined, or withdrawn",
        ),
        (
            "patch",
            f"/api/student/applications/{env['application'].id}/status",
            STUDENT_ID,
            "rejected",
            400,
            "Invalid status. Students can only update status to: accepted, declined, or withdrawn",
        ),
        (
            "patch",
            f"/api/student/applications/{env['application'].id}/status",
            STUDENT_ID,
            "accepted",
            409,
            "Can only accept or decline when an offer is active",
        ),
        (
            "patch",
            f"/api/student/applications/{env['application'].id}/status",
            STUDENT_ID,
            "declined",
            409,
            "Can only accept or decline when an offer is active",
        ),
        (
            "patch",
            f"/api/student/applications/{env['application'].id}/status",
            NO_PROFILE_ID,
            "withdrawn",
            404,
            "Applicant profile not found",
        ),
        # POST /api/interview/generate-learning-path/{session_id}
        (
            "post",
            "/api/interview/generate-learning-path/does-not-exist",
            STUDENT_ID,
            None,
            404,
            "Interview session not found.",
        ),
        (
            "post",
            f"/api/interview/generate-learning-path/{env['other_session'].id}",
            STUDENT_ID,
            None,
            403,
            "Not your session.",
        ),
        (
            "post",
            f"/api/interview/generate-learning-path/{env['session'].id}",
            NO_PROFILE_ID,
            None,
            404,
            "Applicant profile not found.",
        ),
        # /api/learning-paths
        ("get", "/api/learning-paths/999999", STUDENT_ID, None, 404, "Learning path not found."),
        (
            "get",
            f"/api/learning-paths/{env['other_path'].id}",
            STUDENT_ID,
            None,
            404,
            "Learning path not found.",
        ),
        (
            "get",
            f"/api/learning-paths/applicant/{env['other'].id}",
            STUDENT_ID,
            None,
            403,
            "Unauthorized access to applicant learning paths.",
        ),
        # /api/credits
        ("get", "/api/credits/balance", NO_PROFILE_ID, None, 404, "Applicant profile not found"),
        ("post", "/api/credits/upgrade", NO_PROFILE_ID, None, 404, "Applicant profile not found"),
        ("post", "/api/credits/downgrade", NO_PROFILE_ID, None, 404, "Applicant profile not found"),
    ]


def test_status_vocabulary(env, monkeypatch):
    from app.config import settings
    from app.routers.deps import rate_limiting_storage

    monkeypatch.setattr(settings, "ALLOW_DEMO_PLAN_SWITCHING", True)
    rate_limiting_storage.clear()
    for method, path, user_id, body, expected, detail in _status_cases(env):
        response = _call(env, method, path, user_id, body)
        assert response.status_code == expected, (
            f"{method.upper()} {path} as user {user_id}: "
            f"expected {expected}, got {response.status_code}: {response.text}"
        )
        assert response.json()["detail"] == detail, (
            f"{method.upper()} {path}: detail changed — {response.json()['detail']!r}"
        )


def test_learning_generation_maps_the_generator_value_error_channel(env, monkeypatch):
    """``generate_learning_path`` raises bare ``ValueError``; the route maps the message."""
    learning_router = importlib.import_module("app.learning.router")

    cases = [
        ("Interview session is not completed yet.", 409),
        ("Insufficient credits. Need 10, have 0. Refill in 3 days.", 402),
        ("Daily usage limit reached (50/50 credits used today). Remaining today: 0", 402),
        ("Daily limit reached. You can only generate up to 2 learning paths per day.", 402),
        ("Interview session not found.", 404),
        ("Applicant profile not found.", 404),
        ("A validation problem the table does not know", 400),
    ]
    for message, expected in cases:

        def _reject(session_id, db, _message=message):
            raise ValueError(_message)

        monkeypatch.setattr(learning_router, "generate_learning_path", _reject)
        response = env["client"].post(f"/api/interview/generate-learning-path/{env['session'].id}")
        assert response.status_code == expected, (
            f"{message!r}: expected {expected}, got {response.status_code}"
        )
        # The detail is the generator's message, preserved verbatim.
        assert response.json()["detail"] == message


def test_learning_generation_charge_failure_is_402(env, monkeypatch):
    learning_router = importlib.import_module("app.learning.router")
    message = "Could not charge credits for this learning path. Please try again."

    def _reject(session_id, db):
        raise learning_router.CreditChargeFailed(message)

    monkeypatch.setattr(learning_router, "generate_learning_path", _reject)
    response = env["client"].post(f"/api/interview/generate-learning-path/{env['session'].id}")
    assert response.status_code == 402
    assert response.json()["detail"] == message


# ------------------------------------------------------------------ success paths


def test_apply_success_is_200_and_writes_the_rows(env, monkeypatch):
    monkeypatch.setattr(ranking_module, "ensure_applicant_job_recommendation", lambda *a, **k: None)
    response = _call(
        env,
        "post",
        f"/api/jobs/{env['other_job'].id}/apply",
        STUDENT_ID,
        {"job_id": env["other_job"].id},
    )
    assert response.status_code == 200, response.text
    assert response.json()["status"] == "applied"


def test_lost_apply_insert_race_returns_409_and_leaves_one_row(env, monkeypatch):
    """The duplicate pre-check is not atomic; the unique index is the real guard.

    A concurrent apply commits its row between our check and our insert, so the
    losing insert raises ``IntegrityError``. The route must translate that into the
    same 409 as the pre-check (and roll back), not let it escape as a 500.
    """
    db = env["db"]
    original_add = db.add
    winner = {}

    def add_after_a_concurrent_winner(instance):
        # The competing request wins at the exact instant the unique index exists
        # to catch: after our duplicate check, before our commit.
        if isinstance(instance, JobApplication) and "row" not in winner:
            competing = JobApplication(
                applicant_id=instance.applicant_id,
                job_id=instance.job_id,
                status="applied",
            )
            original_add(competing)
            db.commit()
            db.refresh(competing)
            winner["row"] = competing
        original_add(instance)

    monkeypatch.setattr(db, "add", add_after_a_concurrent_winner)

    # Observed as the client sees it: pre-fix this was an uncaught IntegrityError → 500.
    client = TestClient(app, raise_server_exceptions=False)
    response = client.post(
        f"/api/jobs/{env['other_job'].id}/apply",
        json={"job_id": env["other_job"].id},
    )
    assert response.status_code == 409, response.text
    assert response.json()["detail"] == "You have already applied to this job"

    rows = (
        db.query(JobApplication)
        .filter_by(applicant_id=env["student"].id, job_id=env["other_job"].id)
        .all()
    )
    assert len(rows) == 1, "the losing insert must roll back, leaving the winner's row"
    assert rows[0].id == winner["row"].id


@pytest.mark.parametrize("terminal_status", ["accepted", "declined", "rejected"])
def test_withdrawal_after_a_terminal_decision_is_409(env, terminal_status):
    """An accepted/declined/rejected decision is terminal and cannot be withdrawn."""
    application = env["application"]
    application.status = terminal_status
    env["db"].commit()

    response = _call(
        env,
        "patch",
        f"/api/student/applications/{application.id}/status",
        STUDENT_ID,
        "withdrawn",
    )
    assert response.status_code == 409, response.text
    assert response.json()["detail"] == (
        "Cannot withdraw an application that is already accepted, declined, or rejected"
    )
    env["db"].refresh(application)
    assert application.status == terminal_status


def test_declining_an_active_offer_is_200_and_terminal(env):
    """Students can decline an active offer, and declined is terminal thereafter."""
    application = env["application"]
    application.status = "offered"
    env["db"].commit()

    response = _call(
        env,
        "patch",
        f"/api/student/applications/{application.id}/status",
        STUDENT_ID,
        "declined",
    )
    assert response.status_code == 200, response.text
    assert response.json()["message"] == "Application status updated to declined"
    env["db"].refresh(application)
    assert application.status == "declined"

    for next_status in ("accepted", "declined", "withdrawn"):
        blocked = _call(
            env,
            "patch",
            f"/api/student/applications/{application.id}/status",
            STUDENT_ID,
            next_status,
        )
        assert blocked.status_code == 409, f"{next_status}: {blocked.text}"
        env["db"].refresh(application)
        assert application.status == "declined"


def test_application_status_legal_transition_is_200(env):
    response = _call(
        env,
        "patch",
        f"/api/student/applications/{env['application'].id}/status",
        STUDENT_ID,
        "withdrawn",
    )
    assert response.status_code == 200, response.text
    assert response.json()["message"] == "Application status updated to withdrawn"


def test_learning_generation_success_is_200(env, monkeypatch):
    learning_router = importlib.import_module("app.learning.router")

    monkeypatch.setattr(
        learning_router,
        "generate_learning_path",
        lambda session_id, db: {"path_id": 4242, "already_exists": False},
    )
    response = env["client"].post(f"/api/interview/generate-learning-path/{env['session'].id}")
    assert response.status_code == 200
    assert response.json() == {"path_id": 4242, "already_exists": False}


def test_credit_balance_and_learning_list_succeed_for_the_owner(env):
    balance = _call(env, "get", "/api/credits/balance", STUDENT_ID, None)
    assert balance.status_code == 200, balance.text
    assert balance.json()["current_credits"] == 42

    paths = _call(
        env, "get", f"/api/learning-paths/applicant/{env['student'].id}", STUDENT_ID, None
    )
    assert paths.status_code == 200, paths.text
    assert [item["id"] for item in paths.json()] == [env["own_path"].id]
