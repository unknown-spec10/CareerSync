"""HTTP coverage of the last eight unexercised routes (P1-21, remainder).

The nineteen routes that had no test were covered by ``test_http_journey.py``
(eleven) and this module (eight):

* ``GET /api/health`` and ``GET /api/health/deep`` (aliases of the un-prefixed probes)
* ``GET /api/student/resume/scorecard``
* ``PATCH /api/auth/deactivate``
* ``PATCH /api/student/applications/{application_id}/status``
* ``POST /api/applicant/{applicant_id}/generate-recommendations``
* ``POST /api/auth/verify-email``
* ``POST /api/credits/downgrade``

The shape follows ``test_http_journey.py``: one private in-memory database with
``StaticPool``, every session- and identity-producing dependency overridden, and
``TestClient(app)`` built without a context manager so the application's startup
event (which mutates process-wide SQLite state) never fires.

Assertions follow the handler code, not prose docs. The one place they disagree
is called out in the downgrade test: ``docs/reference/engineering-audit.md`` says
the route writes ``transaction_type='charge'``; the code now writes ``'spend'``
with a negative amount.
"""

from __future__ import annotations

import datetime as dt
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, delete, func, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

import app.api_deps as api_deps  # noqa: E402
import app.main as main_module  # noqa: E402
import app.recommendation.service as reco_service_module  # noqa: E402
from app.auth import get_current_user, get_current_user_optional, get_password_hash  # noqa: E402
from app.core.time import utcnow
from app.db import (  # noqa: E402
    Applicant,
    AuditLog,
    Base,
    CreditAccount,
    CreditTransaction,
    Employer,
    Job,
    JobApplication,
    JobRecommendation,
    LLMParsedRecord,
    User,
)
from app.main import app, get_db  # noqa: E402

STUDENT_ID = 201
EMPLOYER_USER_ID = 202
UNVERIFIED_ID = 203

STUDENT_EMAIL = "scorecard.student@example.com"
PASSWORD_HASH = get_password_hash("correct-horse-battery-staple")

engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


def _job(db, employer_id: int, title: str, *, skills=None, status: str = "approved") -> Job:
    job = Job(
        employer_id=employer_id,
        title=title,
        description=f"Description for {title}",
        location_city="Pune",
        location_state="MH",
        work_type="remote",
        required_skills=skills,
        status=status,
        expires_at=utcnow() + dt.timedelta(days=30),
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
                email=STUDENT_EMAIL,
                password_hash=PASSWORD_HASH,
                role="student",
                name="Ada Student",
                phone="9999999999",
                is_active=True,
                is_verified=True,
            ),
            User(
                id=EMPLOYER_USER_ID,
                email="employer@example.com",
                password_hash=PASSWORD_HASH,
                role="employer",
                name="Employer",
                is_active=True,
                is_verified=True,
            ),
            User(
                id=UNVERIFIED_ID,
                email="unverified@example.com",
                password_hash=PASSWORD_HASH,
                role="student",
                name="Unverified",
                is_active=True,
                is_verified=False,
                verification_token="123456-deadbeef",
                verification_token_created_at=utcnow(),
            ),
        ]
    )
    db.commit()

    employer = Employer(user_id=EMPLOYER_USER_ID, company_name="Acme Corp")
    db.add(employer)
    db.commit()
    db.refresh(employer)

    applicant = Applicant(
        user_id=STUDENT_ID,
        applicant_id="app_" + "b" * 32,
        display_name="Ada Student",
        location_city="Pune",
        location_state="MH",
        country="India",
    )
    db.add(applicant)
    db.commit()
    db.refresh(applicant)

    db.add(
        LLMParsedRecord(
            applicant_id=applicant.id,
            raw_llm_output={"canned": True},
            normalized={
                "skills": [{"name": "Python", "level": "advanced"}, {"name": "SQL"}],
                "education": [{"degree": "B.Tech", "field": "Computer Science"}],
                "experience": [],
                "projects": [],
                "certifications": [],
                "jee_rank": 1234,
            },
            parse_status="accepted",
            needs_review=False,
        )
    )

    account = CreditAccount(
        applicant_id=applicant.id,
        current_credits=42,
        total_earned=52,
        total_spent=10,
        last_refill_at=utcnow(),
        next_refill_at=utcnow() + dt.timedelta(days=5),
        weekly_credit_limit=60,
        is_premium=False,
    )
    db.add(account)
    db.commit()
    db.refresh(account)

    target_job = _job(
        db,
        employer.id,
        "Backend Engineer",
        skills=[{"name": "Python", "level": "required"}, {"name": "Go"}],
    )
    other_job = _job(
        db,
        employer.id,
        "Data Engineer",
        skills=[{"name": "Python", "level": "required"}, {"name": "SQL"}],
    )

    application = JobApplication(
        applicant_id=applicant.id,
        job_id=target_job.id,
        status="applied",
        cover_letter="Hire me",
    )
    db.add(application)
    db.commit()
    db.refresh(application)

    # A recent recommendation row is the cooldown clock for the generate route.
    rec = JobRecommendation(
        applicant_id=applicant.id,
        job_id=target_job.id,
        score=0.75,
        computed_at=utcnow(),
    )
    db.add(rec)
    db.commit()

    state = {"user_id": STUDENT_ID}

    def override_db():
        yield db

    def override_user():
        return db.scalars(select(User).where(User.id == state["user_id"])).first()

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user
    app.dependency_overrides[get_current_user_optional] = override_user
    # Interview/learning routes depend on app.api_deps.get_db, which is a
    # different function from the routers' get_db, so override both.
    app.dependency_overrides[api_deps.get_db] = override_db

    client = TestClient(app)
    try:
        yield {
            "client": client,
            "db": db,
            "state": state,
            "applicant": applicant,
            "account": account,
            "target_job": target_job,
            "other_job": other_job,
            "application": application,
        }
    finally:
        app.dependency_overrides.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)


# ------------------------------------------------------------------ health aliases


def _clear_deep_health_cache() -> None:
    main_module._deep_health_cache.update(at=0.0, payload=None, status=200)


def test_api_health_is_the_same_static_probe_as_health():
    client = TestClient(app)
    plain = client.get("/health")
    aliased = client.get("/api/health")
    assert plain.status_code == 200
    assert aliased.status_code == 200
    assert plain.json() == aliased.json() == {"status": "ok"}


def test_api_health_deep_is_the_same_payload_as_health_deep(monkeypatch):
    client = TestClient(app)
    monkeypatch.setattr(main_module, "_probe_database", lambda: (True, "ok"))
    monkeypatch.setattr(main_module, "_probe_storage", lambda: (True, "ok"))
    # The 30 s process-wide cache would otherwise leak whichever probe result ran before.
    _clear_deep_health_cache()
    try:
        plain = client.get("/health/deep")
        _clear_deep_health_cache()
        aliased = client.get("/api/health/deep")
    finally:
        _clear_deep_health_cache()
    assert plain.status_code == aliased.status_code == 200
    assert plain.json() == aliased.json()
    body = aliased.json()
    assert body["status"] == "ok"
    assert body["checks"]["database"] == {"ok": True, "detail": "ok"}
    assert body["checks"]["storage"] == {"ok": True, "detail": "ok"}


def test_api_health_deep_redacts_sqlite_schema_and_db_diagnostics(monkeypatch, tmp_path, caplog):
    import logging
    import shutil
    from collections import namedtuple

    import app.db as db_module
    import app.db.helpers as db_helpers
    from app.db.schema_version import SCHEMA_HEAD

    DiskUsage = namedtuple("DiskUsage", ["total", "used", "free"])
    client = TestClient(app)
    db_file = tmp_path / "private_dir" / "careersync.db"
    db_file.parent.mkdir()

    monkeypatch.setenv("CI_SKIP_DB_VALIDATION", "false")
    monkeypatch.setattr(main_module.settings, "DB_BACKEND", "sqlite")
    monkeypatch.setattr(main_module.settings, "SQLITE_PATH", str(db_file))
    monkeypatch.setattr(main_module, "_probe_storage", lambda: (True, "ok"))

    class _FakeScalarResult:
        def __init__(self, value):
            self._value = value

        def scalar(self):
            return self._value

    class _FakeSession:
        def __init__(self, journal_mode="wal", fail_db=False):
            self._journal_mode = journal_mode
            self._fail_db = fail_db

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def execute(self, stmt):
            sql = str(stmt)
            if "SELECT 1" in sql and self._fail_db:
                raise RuntimeError("sqlite3.OperationalError: unable to open /secret/db.sqlite")
            return _FakeScalarResult(self._journal_mode)

    # 1. Healthy: 200 with generic details; never leaks revision, MiB free, or path.
    monkeypatch.setattr(db_module, "SessionLocal", lambda: _FakeSession(journal_mode="wal"))
    monkeypatch.setattr(shutil, "disk_usage", lambda _p: DiskUsage(1024**3, 0, 512 * 1024 * 1024))
    monkeypatch.setattr(db_helpers, "current_schema_revision", lambda: SCHEMA_HEAD)
    _clear_deep_health_cache()
    try:
        healthy = client.get("/api/health/deep")
    finally:
        _clear_deep_health_cache()

    assert healthy.status_code == 200
    assert healthy.json() == {
        "status": "ok",
        "checks": {
            "database": {"ok": True, "detail": "ok"},
            "storage": {"ok": True, "detail": "ok"},
            "schema": {"ok": True, "detail": "ok"},
            "sqlite": {"ok": True, "detail": "ok"},
        },
    }
    for forbidden in (SCHEMA_HEAD, "MiB", "wal", str(db_file.parent)):
        assert forbidden not in healthy.text

    # 2. Degraded: DB exception + non-WAL SQLite + mismatched Alembic revision -> 503, redacted.
    monkeypatch.setattr(
        db_module, "SessionLocal", lambda: _FakeSession(journal_mode="delete", fail_db=True)
    )
    monkeypatch.setattr(db_helpers, "current_schema_revision", lambda: "20240101_stale_rev")
    _clear_deep_health_cache()
    try:
        with caplog.at_level(logging.WARNING, logger="app.main"):
            degraded = client.get("/api/health/deep")
    finally:
        _clear_deep_health_cache()

    assert degraded.status_code == 503
    assert degraded.json() == {
        "status": "degraded",
        "checks": {
            "database": {"ok": False, "detail": "unavailable"},
            "storage": {"ok": True, "detail": "ok"},
            "schema": {"ok": False, "detail": "unavailable"},
            "sqlite": {"ok": False, "detail": "unavailable"},
        },
    }
    for forbidden in (
        "/secret/db.sqlite",
        "OperationalError",
        "journal_mode",
        "delete",
        "20240101_stale_rev",
        SCHEMA_HEAD,
        str(db_file.parent),
    ):
        assert forbidden not in degraded.text
    assert "/secret/db.sqlite" in caplog.text
    assert "journal_mode='delete'" in caplog.text
    assert "20240101_stale_rev" in caplog.text

    # 3. Low disk space on SQLite + missing alembic_version -> 503, redacted, logged.
    caplog.clear()
    monkeypatch.setattr(db_module, "SessionLocal", lambda: _FakeSession(journal_mode="wal"))
    monkeypatch.setattr(shutil, "disk_usage", lambda _p: DiskUsage(1024**3, 0, 12 * 1024 * 1024))
    monkeypatch.setattr(db_helpers, "current_schema_revision", lambda: None)
    _clear_deep_health_cache()
    try:
        with caplog.at_level(logging.WARNING, logger="app.main"):
            low_disk = client.get("/api/health/deep")
    finally:
        _clear_deep_health_cache()

    assert low_disk.status_code == 503
    assert low_disk.json()["checks"]["sqlite"] == {"ok": False, "detail": "unavailable"}
    assert low_disk.json()["checks"]["schema"] == {"ok": False, "detail": "unavailable"}
    for forbidden in ("12 MiB", "MiB", str(db_file.parent), "alembic_version", SCHEMA_HEAD):
        assert forbidden not in low_disk.text
    assert "only 12 MiB free" in caplog.text
    assert str(db_file.parent) in caplog.text
    assert "alembic_version missing" in caplog.text


# ------------------------------------------------------------------ ATS scorecard


def _weighted_total(breakdown: dict) -> int:
    total = round(
        breakdown["keyword_match"] * 0.35
        + breakdown["completeness"] * 0.20
        + breakdown["formatting"] * 0.15
        + breakdown["experience_depth"] * 0.20
        + breakdown["contact_info"] * 0.10
    )
    return min(100, max(0, total))


def test_scorecard_scores_the_parsed_record(env):
    client = env["client"]
    response = client.get("/api/student/resume/scorecard")
    assert response.status_code == 200, response.text
    body = response.json()
    assert set(body["breakdown"]) == {
        "keyword_match",
        "completeness",
        "formatting",
        "experience_depth",
        "contact_info",
    }
    for value in body["breakdown"].values():
        assert isinstance(value, int)
        assert 0 <= value <= 100
    # Recomputing the documented weights pins the aggregation, not just a range.
    assert body["total"] == _weighted_total(body["breakdown"])
    assert 0 <= body["total"] <= 100
    assert isinstance(body["suggestions"], list)
    assert len(body["suggestions"]) <= 6
    assert body["target_job_title"] == "General Market Demand"
    assert body["job_id"] is None

    targeted = client.get("/api/student/resume/scorecard", params={"job_id": env["other_job"].id})
    assert targeted.status_code == 200, targeted.text
    targeted_body = targeted.json()
    assert targeted_body["target_job_title"] == "Data Engineer"
    assert targeted_body["job_id"] == env["other_job"].id
    assert targeted_body["total"] == _weighted_total(targeted_body["breakdown"])
    # The job's two required skills are Python and SQL; both are on the parsed record.
    assert targeted_body["breakdown"]["keyword_match"] == 100


def test_scorecard_404s_for_a_job_the_public_cannot_see(env):
    """``?job_id=`` uses active_job_criteria, never a bare id lookup.

    A pending or expired job's required skills must not leak through the
    scorecard of a student who guessed the id — the detail and apply routes
    already hide those jobs.
    """
    db = env["db"]
    employer_id = env["target_job"].employer_id
    pending = _job(
        db, employer_id, "Hidden Pending", skills=[{"name": "SecretSkill"}], status="pending"
    )
    expired = _job(db, employer_id, "Hidden Expired", skills=[{"name": "SecretSkill"}])
    expired.expires_at = utcnow() - dt.timedelta(days=1)
    db.commit()

    for job in (pending, expired):
        response = env["client"].get("/api/student/resume/scorecard", params={"job_id": job.id})
        assert response.status_code == 404, response.text
        assert response.json()["detail"] == "Job not found or not available"


def test_scorecard_accepts_list_valued_experience_descriptions(env):
    """The parser writes bullets as a list; the route must normalise, not 500."""
    db = env["db"]
    record = db.scalars(
        select(LLMParsedRecord).where(LLMParsedRecord.applicant_id == env["applicant"].id)
    ).first()
    normalized = dict(record.normalized)
    normalized["experience"] = [
        {
            "company": "Acme",
            "title": "Engineer",
            "start_date": "2021",
            "end_date": "2023",
            "responsibilities": ["Built the API serving 20000 users", "cut latency 40%"],
        }
    ]
    record.normalized = normalized
    db.commit()

    response = env["client"].get("/api/student/resume/scorecard")
    assert response.status_code == 200, response.text
    assert response.json()["breakdown"]["experience_depth"] == 100


def test_scorecard_404s_without_a_parsed_record(env):
    db = env["db"]
    db.execute(delete(LLMParsedRecord).where(LLMParsedRecord.applicant_id == env["applicant"].id))
    db.commit()

    response = env["client"].get("/api/student/resume/scorecard")
    assert response.status_code == 404
    assert response.json()["detail"] == (
        "No parsed resume data found. Please parse your resume first."
    )


# ------------------------------------------------------------------ deactivate


def test_deactivate_flips_is_active_and_refuses_the_next_read(env):
    client = env["client"]
    db = env["db"]

    response = client.patch("/api/auth/deactivate")
    assert response.status_code == 200, response.text
    assert response.json() == {
        "status": "success",
        "message": "Account deactivated successfully",
    }

    db.expire_all()
    user = db.scalars(select(User).where(User.id == STUDENT_ID)).one()
    assert user.is_active is False

    # The next authenticated read reaches the application's own is_active guard
    # (api_deps._get_applicant) and is refused. The auth dependency itself is stubbed
    # by the fixture, so this guard is the real code under test here.
    refused = client.get(f"/api/learning-paths/applicant/{env['applicant'].id}")
    assert refused.status_code == 403
    assert refused.json()["detail"] == "Account is deactivated"

    repeated = client.patch("/api/auth/deactivate")
    assert repeated.status_code == 200
    assert repeated.json() == {
        "status": "success",
        "message": "Account already deactivated",
    }


# ------------------------------------------------------------------ application status


def test_application_status_legal_transition_writes_the_row(env):
    client = env["client"]
    db = env["db"]
    application_id = env["application"].id

    response = client.patch(f"/api/student/applications/{application_id}/status", json="withdrawn")
    assert response.status_code == 200, response.text
    assert response.json() == {
        "status": "success",
        "message": "Application status updated to withdrawn",
    }

    db.expire_all()
    application = db.scalars(
        select(JobApplication).where(JobApplication.id == application_id)
    ).one()
    assert application.status == "withdrawn"
    assert application.updated_at is not None

    audit = db.scalars(
        select(AuditLog).filter_by(
            action="student_application_status_update", target_id=application_id
        )
    ).one()
    assert audit.target_type == "JobApplication"
    assert audit.user_id == STUDENT_ID
    assert audit.details == {
        "old_status": "applied",
        "new_status": "withdrawn",
        "applicant_id": env["applicant"].id,
    }


def test_application_status_refuses_illegal_transitions(env):
    client = env["client"]
    db = env["db"]
    application_id = env["application"].id

    # Unknown status value: rejected by the vocabulary check.
    invalid = client.patch(f"/api/student/applications/{application_id}/status", json="pending")
    assert invalid.status_code == 400
    assert invalid.json()["detail"] == (
        "Invalid status. Allowed values: applied, under_review, shortlisted, "
        "interviewing, offered, accepted, declined, rejected, withdrawn"
    )

    # Legal vocabulary, illegal transition: an offer was never made. The request is
    # well-formed but conflicts with the row's state, so the contract says 409.
    too_early = client.patch(f"/api/student/applications/{application_id}/status", json="accepted")
    assert too_early.status_code == 409
    assert too_early.json()["detail"] == ("Can only accept or decline when an offer is active")

    db.expire_all()
    application = db.scalars(
        select(JobApplication).where(JobApplication.id == application_id)
    ).one()
    assert application.status == "applied"
    assert (
        db.scalar(
            select(func.count())
            .select_from(AuditLog)
            .filter_by(action="student_application_status_update", target_id=application_id)
        )
        == 0
    )


# ------------------------------------------------------------------ generate recommendations


class _FakeRecommendationService:
    """Stand-in facade: records calls and never touches TF-IDF or embeddings."""

    calls: list[int] = []

    def __init__(self, db):
        self.db = db

    def get_recommendations(self, applicant_id: int):
        type(self).calls.append(applicant_id)
        return {"total": 2, "recommended": [{"id": 1}, {"id": 2}], "more_matches": []}


def test_generate_recommendations_cooldown_then_paid_bypass(env, monkeypatch):
    _FakeRecommendationService.calls = []
    monkeypatch.setattr(reco_service_module, "RecommendationService", _FakeRecommendationService)
    client = env["client"]
    db = env["db"]
    applicant_id = env["applicant"].id

    refused = client.post(f"/api/applicant/{applicant_id}/generate-recommendations")
    assert refused.status_code == 400, refused.text
    assert refused.json()["status"] == "cooldown"
    assert refused.json()["bypass_cost"] == 5
    assert refused.json()["cooldown_expires_at"]
    assert refused.json()["last_computed_at"]
    assert _FakeRecommendationService.calls == []
    db.expire_all()
    assert (
        db.scalars(select(CreditAccount).filter_by(applicant_id=applicant_id)).one().current_credits
        == 42
    )

    paid = client.post(
        f"/api/applicant/{applicant_id}/generate-recommendations",
        params={"bypass_cooldown": "true"},
    )
    assert paid.status_code == 200, paid.text
    body = paid.json()
    assert body["status"] == "success"
    assert body["job_recommendations_count"] == 2
    assert body["credits_spent"] == 5
    assert body["credits_left"] == 37
    assert body["cooldown_active"] is True
    assert _FakeRecommendationService.calls == [applicant_id]

    db.expire_all()
    account = db.scalars(select(CreditAccount).filter_by(applicant_id=applicant_id)).one()
    assert account.current_credits == 37
    assert account.total_spent == 15
    # The route itself no longer clears rows: the stand-in persisted nothing, so the
    # pre-existing row survives. Replacing it is `persist_recommendations`' job.
    assert (
        db.scalar(
            select(func.count()).select_from(JobRecommendation).filter_by(applicant_id=applicant_id)
        )
        == 1
    )
    charge = db.scalars(
        select(CreditTransaction).filter_by(
            account_id=account.id, activity_type="recommendation_refresh"
        )
    ).one()
    assert charge.transaction_type == "spend"
    assert charge.amount == -5
    assert charge.balance_after == 37


class _EmptyRecommendationService:
    """A legitimate no-candidate result: success, nothing persisted."""

    def __init__(self, db):
        self.db = db

    def get_recommendations(self, applicant_id: int):
        return {"total": 0, "recommended": [], "more_matches": []}


def test_an_empty_generation_keeps_the_previous_recommendations(env, monkeypatch):
    """C4: a non-error refresh that finds nothing must not empty the user's list.

    The old route committed a delete before generating; a no-candidate run then
    answered 200 with zero rows and the previous list was gone. Generation now
    replaces rows only when it persists something, so a no-op keeps them.
    """
    monkeypatch.setattr(reco_service_module, "RecommendationService", _EmptyRecommendationService)
    db = env["db"]
    applicant_id = env["applicant"].id

    response = env["client"].post(
        f"/api/applicant/{applicant_id}/generate-recommendations",
        params={"bypass_cooldown": "true"},
    )

    assert response.status_code == 200, response.text
    assert response.json()["job_recommendations_count"] == 0
    db.expire_all()
    assert (
        db.scalar(
            select(func.count()).select_from(JobRecommendation).filter_by(applicant_id=applicant_id)
        )
        == 1
    )


# ------------------------------------------------------------------ verify-email


def test_verify_email_is_always_gone_and_changes_nothing(env):
    db = env["db"]
    before = db.scalars(select(User).where(User.id == UNVERIFIED_ID)).one()
    before_token = before.verification_token
    before_created = before.verification_token_created_at

    response = env["client"].post("/api/auth/verify-email", json={"token": "any-token"})
    assert response.status_code == 410
    assert response.json() == {
        "detail": "Link-based verification is disabled; use /api/auth/verify-code"
    }

    db.expire_all()
    after = db.scalars(select(User).where(User.id == UNVERIFIED_ID)).one()
    assert after.is_verified is False
    assert after.verification_token == before_token
    assert after.verification_token_created_at == before_created
    assert db.scalar(select(func.count()).select_from(AuditLog)) == 0


# ------------------------------------------------------------------ credits downgrade


def test_credits_downgrade_caps_balance_and_logs_a_negative_spend(env, monkeypatch):
    from app.config import settings
    from app.routers.deps import rate_limiting_storage

    monkeypatch.setattr(settings, "ALLOW_DEMO_PLAN_SWITCHING", True)
    rate_limiting_storage.clear()
    db = env["db"]
    account = env["account"]
    account.is_premium = True
    account.current_credits = 100
    account.weekly_credit_limit = 300
    db.commit()

    response = env["client"].post("/api/credits/downgrade")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["is_premium"] is False
    assert body["weekly_limit"] == 60
    assert body["current_credits"] == 60

    db.expire_all()
    account = db.scalars(select(CreditAccount).where(CreditAccount.id == account.id)).one()
    assert account.is_premium is False
    assert account.weekly_credit_limit == 60
    assert account.current_credits == 60

    transactions = db.scalars(
        select(CreditTransaction)
        .where(CreditTransaction.account_id == account.id)
        .order_by(CreditTransaction.id)
    ).all()
    # docs/reference/engineering-audit.md still claims 'charge'; the enum only
    # allows spend/refill/bonus/refund, and the code writes a negative spend.
    assert {tx.transaction_type for tx in transactions} <= {"bonus", "spend", "refill", "refund"}
    assert "charge" not in {tx.transaction_type for tx in transactions}
    removed = transactions[-1]
    assert removed.transaction_type == "spend"
    assert removed.amount == -40
    assert removed.balance_after == 60
    assert removed.activity_type == "admin_adjustment"
    assert removed.description == "Downgraded to Free: credits above 60 removed"


def test_request_id_is_propagated_or_minted():
    client = TestClient(app)
    supplied = client.get("/health", headers={"X-Request-ID": "correlation-123"})
    assert supplied.headers["X-Request-ID"] == "correlation-123"

    minted = client.get("/health")
    assert len(minted.headers["X-Request-ID"]) == 32
