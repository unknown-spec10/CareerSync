"""End-to-end HTTP coverage of the product's main journey (P1-21).

Nineteen of the 75 routes had no test at all, including the path every user walks:
login -> browse jobs -> view a job -> check credits -> read the student profile ->
list applications. This module exercises those routes through ``TestClient`` over one
private in-memory database, with every session-producing dependency overridden:

* ``get_db`` / ``app.api_deps.get_db`` (request sessions)
* ``get_current_user`` / ``get_current_user_optional`` (the logged-in student)

``TestClient(app)`` is never used as a context manager: entering it fires the app's
startup event, which touches process-wide SQLite state and breaks later suites.

Each test asserts the behaviour the route code actually implements today; where that
differs from prose documentation, the assertion follows the code and the difference is
called out in the docstring.
"""

from __future__ import annotations

import asyncio
import contextlib
import datetime as dt
import inspect
import sys
import threading
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

import app.api_deps as api_deps  # noqa: E402
import app.main as main_module  # noqa: E402
from app.auth import (
    OAUTH_PASSWORD_SENTINEL,
    decode_access_token,
    get_current_user,
    get_password_hash,
)  # noqa: E402
from app.core.time import utcnow
from app.db import (  # noqa: E402
    Applicant,
    Base,
    CreditAccount,
    CreditTransaction,
    Employer,
    Job,
    JobApplication,
    LLMParsedRecord,
    Upload,
    User,
    UserFeedback,
)
from app.main import app, get_current_user_optional, get_db  # noqa: E402

STUDENT_ID = 101
EMPLOYER_USER_ID = 102
UNVERIFIED_ID = 103
INACTIVE_ID = 104

STUDENT_EMAIL = "student@example.com"
OAUTH_ONLY_EMAIL = "oauth-only@example.com"
PASSWORD = "correct-horse-battery-staple"
# One bcrypt hash shared by every account: hashing per row would add seconds to collection.
PASSWORD_HASH = get_password_hash(PASSWORD)

engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


def _job(db, employer_id: int, title: str, *, status: str = "approved", expires_at=None) -> Job:
    job = Job(
        employer_id=employer_id,
        title=title,
        description=f"Description for {title}",
        location_city="Pune",
        location_state="MH",
        work_type="remote",
        status=status,
        expires_at=expires_at,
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
            ),
            User(
                id=INACTIVE_ID,
                email="inactive@example.com",
                password_hash=PASSWORD_HASH,
                role="student",
                name="Inactive",
                is_active=False,
                is_verified=True,
            ),
            # Provider-created account: no password, so the password flow must refuse
            # it as a method mismatch (400) rather than as bad credentials.
            User(
                id=105,
                email=OAUTH_ONLY_EMAIL,
                password_hash=OAUTH_PASSWORD_SENTINEL,
                role="student",
                name="OAuth Only",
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

    applicant = Applicant(
        user_id=STUDENT_ID,
        applicant_id="app_" + "a" * 32,
        display_name="Ada Student",
        location_city="Pune",
        location_state="MH",
        country="India",
    )
    db.add(applicant)
    db.commit()
    db.refresh(applicant)

    db.add_all(
        [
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
            ),
            Upload(
                applicant_id=applicant.id,
                file_name="ada_resume.pdf",
                file_type="resume",
                storage_path="/tmp/ada_resume.pdf",
                file_hash="f" * 64,
            ),
            CreditAccount(
                applicant_id=applicant.id,
                current_credits=42,
                total_earned=52,
                total_spent=10,
                last_refill_at=utcnow(),
                next_refill_at=utcnow() + dt.timedelta(days=5),
                weekly_credit_limit=60,
                is_premium=False,
            ),
        ]
    )
    db.commit()

    account = db.query(CreditAccount).filter_by(applicant_id=applicant.id).one()
    db.add(
        CreditTransaction(
            account_id=account.id,
            transaction_type="bonus",
            amount=10,
            balance_after=52,
            activity_type="admin_adjustment",
            description="seed bonus",
        )
    )
    db.commit()

    active = _job(
        db,
        employer.id,
        "Active role",
        expires_at=utcnow() + dt.timedelta(days=30),
    )
    no_expiry = _job(db, employer.id, "No expiry role", expires_at=None)
    expired = _job(
        db,
        employer.id,
        "Expired role",
        expires_at=utcnow() - dt.timedelta(days=1),
    )
    pending = _job(db, employer.id, "Pending role", status="pending")

    application = JobApplication(
        applicant_id=applicant.id,
        job_id=active.id,
        status="applied",
        cover_letter="Hire me",
    )
    db.add(application)
    db.commit()
    db.refresh(application)

    state = {"user_id": STUDENT_ID}

    def override_db():
        yield db

    def override_user():
        return db.query(User).filter(User.id == state["user_id"]).first()

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user
    app.dependency_overrides[get_current_user_optional] = override_user
    # Interview/learning routes depend on app.api_deps.get_db, which is a
    # different function from the routers' get_db; overriding both keeps every
    # route on this private database.
    app.dependency_overrides[api_deps.get_db] = override_db

    client = TestClient(app)
    from app.routers.deps import rate_limiting_storage

    rate_limiting_storage.clear()
    try:
        yield {
            "client": client,
            "db": db,
            "state": state,
            "applicant": applicant,
            "employer": employer,
            "active": active,
            "no_expiry": no_expiry,
            "expired": expired,
            "pending": pending,
            "application": application,
            "account": account,
        }
    finally:
        rate_limiting_storage.clear()
        app.dependency_overrides.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)


@contextlib.contextmanager
def anonymous():
    """Temporarily remove the auth override to exercise the real 401 path."""
    saved = app.dependency_overrides.pop(get_current_user)
    try:
        yield
    finally:
        app.dependency_overrides[get_current_user] = saved


# ------------------------------------------------------------------ POST /api/auth/login


def test_login_returns_a_token_for_valid_credentials(env):
    client = env["client"]
    # Mixed-case + surrounding whitespace is normalised by the route, so this also
    # pins the "Deep@Gmail.com must still log in" fix.
    response = client.post(
        "/api/auth/login",
        data={"username": "  Student@Example.COM ", "password": PASSWORD},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["token_type"] == "bearer"
    assert body["access_token"]
    assert body["user"]["id"] == STUDENT_ID
    assert body["user"]["email"] == STUDENT_EMAIL
    assert body["user"]["role"] == "student"
    assert body["user"]["is_verified"] is True

    payload = decode_access_token(body["access_token"])
    assert payload["sub"] == str(STUDENT_ID)
    assert payload["role"] == "student"


def test_login_rejects_a_wrong_password(env):
    response = env["client"].post(
        "/api/auth/login",
        data={"username": STUDENT_EMAIL, "password": "not-the-password"},
    )
    assert response.status_code == 401
    assert response.json()["detail"] == "Incorrect email or password"
    assert response.json()["code"] == "invalid_credentials"


def test_login_rejects_an_unknown_email(env):
    response = env["client"].post(
        "/api/auth/login",
        data={"username": "nobody@example.com", "password": PASSWORD},
    )
    assert response.status_code == 401
    assert response.json()["detail"] == "Incorrect email or password"
    assert response.json()["code"] == "invalid_credentials"


def test_login_rejects_a_deactivated_account(env):
    """Deactivation is checked *after* the password: 403, not 401."""
    response = env["client"].post(
        "/api/auth/login",
        data={"username": "inactive@example.com", "password": PASSWORD},
    )
    assert response.status_code == 403
    assert response.json()["detail"] == "Account is deactivated"
    assert response.json()["code"] == "account_deactivated"


def test_login_refuses_an_unverified_account(env):
    """A correct password on an unverified account is 403, never a token."""
    response = env["client"].post(
        "/api/auth/login",
        data={"username": "unverified@example.com", "password": PASSWORD},
    )
    assert response.status_code == 403
    assert response.json()["detail"].startswith("Email not verified")
    assert response.json()["code"] == "email_not_verified"


def test_login_unverified_refusal_omits_raw_api_paths(env):
    """Unverified login error copy stays user-facing with no raw /api/auth/ routes."""
    response = env["client"].post(
        "/api/auth/login",
        data={"username": "unverified@example.com", "password": PASSWORD},
    )
    assert response.status_code == 403
    body = response.json()
    assert body["code"] == "email_not_verified"
    assert body["detail"].startswith("Email not verified")
    assert "/api/auth/" not in body["detail"]


@pytest.mark.parametrize(
    "email,password,expected_status,expected_code,expected_detail_prefix",
    [
        (
            "student@example.com",
            "not-the-password",
            401,
            "invalid_credentials",
            "Incorrect email or password",
        ),
        ("nobody@example.com", PASSWORD, 401, "invalid_credentials", "Incorrect email or password"),
        ("inactive@example.com", PASSWORD, 403, "account_deactivated", "Account is deactivated"),
        ("unverified@example.com", PASSWORD, 403, "email_not_verified", "Email not verified"),
        (
            OAUTH_ONLY_EMAIL,
            PASSWORD,
            400,
            "login_method_mismatch",
            "This email is already registered",
        ),
    ],
)
def test_login_refusal_status_and_code_pairs(
    env, email, password, expected_status, expected_code, expected_detail_prefix
):
    """The machine-readable code is pinned to its status; prose is unchanged."""
    response = env["client"].post("/api/auth/login", data={"username": email, "password": password})
    assert response.status_code == expected_status
    body = response.json()
    assert body["code"] == expected_code
    assert body["detail"].startswith(expected_detail_prefix)


# ------------------------------------------------------------------ GET /api/jobs + detail


def test_jobs_list_returns_only_approved_unexpired_jobs(env):
    response = env["client"].get("/api/jobs")
    assert response.status_code == 200
    body = response.json()
    assert body["total"] == 2
    titles = {item["title"] for item in body["jobs"]}
    assert titles == {"Active role", "No expiry role"}
    listed = {item["id"] for item in body["jobs"]}
    assert env["expired"].id not in listed
    assert env["pending"].id not in listed


def test_job_detail_agrees_with_the_listing(env):
    """Whatever the list omits, ``/api/job/{id}`` must 404 for — no drift."""
    listed = {item["id"] for item in env["client"].get("/api/jobs").json()["jobs"]}

    active = env["client"].get(f"/api/job/{env['active'].id}")
    assert active.status_code == 200
    assert active.json()["job"]["title"] == "Active role"
    assert active.json()["job"]["id"] == env["active"].id

    for job in (env["no_expiry"], env["expired"], env["pending"]):
        response = env["client"].get(f"/api/job/{job.id}")
        assert (response.status_code == 200) == (job.id in listed), job.title
    assert env["client"].get(f"/api/job/{env['expired'].id}").status_code == 404
    assert env["client"].get(f"/api/job/{env['pending'].id}").status_code == 404


# ------------------------------------------------------------------ credits


def test_credit_balance_reports_the_account(env):
    response = env["client"].get("/api/credits/balance")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["current_credits"] == 42
    assert body["weekly_limit"] == 60
    assert body["is_premium"] is False
    assert body["next_refill_days"] in (4, 5)
    assert body["usage_today"]["credits"] == 0
    assert body["usage_this_week"]["credits"] == 0
    assert body["usage_this_week"]["full_interviews"] == 0
    assert body["costs"]["full_interview"] > 0
    assert body["limits"]["max_daily_credits"] > 0
    # The summary is an ISO-8601 timestamp string, not a datetime object.
    assert "T" in body["next_refill_at"]


def test_credit_balance_reports_daily_cap_across_upgrade_and_downgrade(env, monkeypatch):
    from app.config import settings

    monkeypatch.setattr(settings, "ALLOW_DEMO_PLAN_SWITCHING", True)
    client = env["client"]

    free_before = client.get("/api/credits/balance")
    assert free_before.status_code == 200
    assert free_before.json()["limits"]["max_daily_credits"] == 20

    upgraded = client.post("/api/credits/upgrade")
    assert upgraded.status_code == 200
    assert upgraded.json()["is_premium"] is True
    assert upgraded.json()["limits"]["max_daily_credits"] == 20

    pro_balance = client.get("/api/credits/balance")
    assert pro_balance.status_code == 200
    assert pro_balance.json()["limits"]["max_daily_credits"] == 20

    downgraded = client.post("/api/credits/downgrade")
    assert downgraded.status_code == 200
    assert downgraded.json()["is_premium"] is False
    assert downgraded.json()["current_credits"] == 60
    assert downgraded.json()["limits"]["max_daily_credits"] == 20

    free_after = client.get("/api/credits/balance")
    assert free_after.status_code == 200
    assert free_after.json()["limits"]["max_daily_credits"] == 20


def test_credit_transactions_report_the_ledger(env):
    response = env["client"].get("/api/credits/transactions")
    assert response.status_code == 200, response.text
    body = response.json()
    assert len(body) == 1
    entry = body[0]
    assert entry["transaction_type"] == "bonus"
    assert entry["amount"] == 10
    assert entry["balance_after"] == 52
    assert entry["activity_type"] == "admin_adjustment"
    assert entry["description"] == "seed bonus"
    assert entry["created_at"]


def test_credit_endpoints_require_authentication(env):
    client = env["client"]
    with anonymous():
        assert client.get("/api/credits/balance").status_code == 401
        assert client.get("/api/credits/transactions").status_code == 401


# ------------------------------------------------------------------ student profile routes


def test_student_profile_serves_parsed_data(env):
    response = env["client"].get("/api/student/profile")
    assert response.status_code == 200, response.text
    body = response.json()
    # Contract: the opaque string is `applicant_id`; the DB key is `id`.
    assert body["applicant_id"] == env["applicant"].applicant_id
    assert body["id"] == env["applicant"].id
    assert body["display_name"] == "Ada Student"
    assert [skill["name"] for skill in body["skills"]] == ["Python", "SQL"]
    assert body["education"][0]["degree"] == "B.Tech"
    assert body["jee_rank"] == 1234
    assert body["resume_filename"] == "ada_resume.pdf"
    # Contact details come from the authenticated user row, not the parse.
    assert body["personal_info"]["name"] == "Ada Student"
    assert body["personal_info"]["email"] == STUDENT_EMAIL
    assert body["personal_info"]["phone"] == "9999999999"
    assert body["personal_info"]["location"] == "Pune, MH"
    # No summary in the parsed payload -> the route synthesises one.
    assert "Ada Student with skills in Python, SQL." == body["summary"]


def test_student_applicant_returns_the_profile_identifiers(env):
    response = env["client"].get("/api/student/applicant")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["id"] == env["applicant"].id
    assert body["applicant_id"] == env["applicant"].applicant_id
    assert body["display_name"] == "Ada Student"
    assert body["country"] == "India"
    assert body["location_city"] == "Pune"
    assert body["created_at"]


def test_student_job_applications_lists_applications(env):
    response = env["client"].get("/api/student/applications/jobs")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["total"] == 1
    entry = body["applications"][0]
    assert entry["application_id"] == env["application"].id
    assert entry["job_id"] == env["active"].id
    assert entry["job_title"] == "Active role"
    assert entry["company"] == "Acme Corp"
    assert entry["status"] == "applied"
    assert entry["applied_at"]


# ------------------------------------------------------------------ health probes


def _clear_deep_health_cache() -> None:
    main_module._deep_health_cache.update(at=0.0, payload=None, status=200)


def test_health_is_a_static_ok():
    client = TestClient(app)
    response = client.get("/health")
    assert response.status_code == 200
    assert response.json() == {"status": "ok"}


def test_deep_health_is_200_when_both_probes_pass(monkeypatch):
    client = TestClient(app)
    monkeypatch.setattr(main_module, "_probe_storage", lambda: (True, "ok"))
    # The result is cached for 30s process-wide; a stale failure would otherwise
    # make this suite depend on whichever test ran before it.
    _clear_deep_health_cache()
    try:
        response = client.get("/health/deep")
    finally:
        _clear_deep_health_cache()
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["status"] == "ok"
    assert body["checks"]["database"]["ok"] is True
    assert body["checks"]["storage"] == {"ok": True, "detail": "ok"}


def test_deep_health_is_503_when_the_storage_probe_fails(monkeypatch):
    client = TestClient(app)
    monkeypatch.setattr(main_module, "_probe_storage", lambda: (False, "boom"))
    _clear_deep_health_cache()
    try:
        response = client.get("/health/deep")
    finally:
        _clear_deep_health_cache()
    assert response.status_code == 503
    body = response.json()
    assert body["status"] == "degraded"
    assert body["checks"]["database"]["ok"] is True
    assert body["checks"]["storage"] == {"ok": False, "detail": "unavailable"}
    assert "boom" not in response.text


def test_deep_health_redacts_storage_paths_and_exceptions(monkeypatch, tmp_path, caplog):
    import logging

    import app.core.storage as storage_module

    client = TestClient(app)
    healthy_dir = tmp_path / "healthy_storage"
    healthy_storage = storage_module.LocalFileStorage(base_path=str(healthy_dir))
    monkeypatch.setattr(storage_module, "get_storage_client", lambda: healthy_storage)
    _clear_deep_health_cache()
    try:
        healthy_resp = client.get("/health/deep")
    finally:
        _clear_deep_health_cache()

    assert healthy_resp.status_code == 200, healthy_resp.text
    assert healthy_resp.json() == {
        "status": "ok",
        "checks": {
            "database": {"ok": True, "detail": "ok"},
            "storage": {"ok": True, "detail": "ok"},
            "schema": {"ok": True, "detail": "ok"},
            "sqlite": {"ok": True, "detail": "ok"},
        },
    }
    for forbidden in (
        str(healthy_dir),
        "mountpoint",
        "plain directory",
        "MiB",
        "CI_SKIP_DB_VALIDATION",
    ):
        assert forbidden not in healthy_resp.text

    # Unwritable storage directory must produce 503 without leaking path or error details.
    ro_dir = tmp_path / "readonly_storage"
    ro_dir.mkdir()
    # A directory where healthcheck writes its probe file makes the write fail
    # reliably on every OS (chmod 0o500 is a no-op for Windows administrators).
    (ro_dir / ".health-probe").mkdir()
    ro_storage = storage_module.LocalFileStorage(base_path=str(ro_dir))
    monkeypatch.setattr(storage_module, "get_storage_client", lambda: ro_storage)
    _clear_deep_health_cache()
    try:
        with caplog.at_level(logging.WARNING, logger="app.core.storage"):
            degraded_resp = client.get("/health/deep")
    finally:
        _clear_deep_health_cache()

    assert degraded_resp.status_code == 503
    assert degraded_resp.json()["status"] == "degraded"
    assert degraded_resp.json()["checks"]["storage"] == {"ok": False, "detail": "unavailable"}
    for forbidden in (
        str(ro_dir),
        "Permission denied",
        "Errno",
        "PermissionError",
        "Is a directory",
    ):
        assert forbidden not in degraded_resp.text
    assert str(ro_dir) in caplog.text

    # Missing directory after initialization must also fail cleanly without leaking the path.
    missing_dir = tmp_path / "deleted_storage"
    missing_storage = storage_module.LocalFileStorage(base_path=str(missing_dir))
    missing_dir.rmdir()
    caplog.clear()
    with caplog.at_level(logging.WARNING, logger="app.core.storage"):
        ok, detail = missing_storage.healthcheck()
    assert ok is False
    assert detail == "storage unavailable"
    assert str(missing_dir) not in detail
    assert str(missing_dir) in caplog.text


def test_gcs_healthcheck_redacts_bucket_name_and_exception(caplog):
    import logging

    from app.core.storage import GCSFileStorage

    class _HealthyBucket:
        def list_blobs(self, max_results=1):
            return iter([])

    class _FailingBucket:
        def list_blobs(self, max_results=1):
            raise RuntimeError("403 forbidden on gs://secret-prod-bucket")

    gcs = object.__new__(GCSFileStorage)
    gcs.bucket_name = "secret-prod-bucket"
    gcs.bucket = _HealthyBucket()

    ok, detail = gcs.healthcheck()
    assert ok is True
    assert detail == "ok"
    assert "secret-prod-bucket" not in detail

    gcs.bucket = _FailingBucket()
    with caplog.at_level(logging.ERROR, logger="app.core.storage"):
        ok, detail = gcs.healthcheck()
    assert ok is False
    assert detail == "storage unavailable"
    assert "secret-prod-bucket" not in detail
    assert "403 forbidden" not in detail
    assert "secret-prod-bucket" in caplog.text
    assert "403 forbidden" in caplog.text


# ------------------------------------------- apply handler stays off the event loop


def test_apply_handler_is_synchronous():
    """H3: the handler was ``async def`` with no ``await``, so its provider-bound
    recommendation pre-compute (two 6s-timeout calls) ran on the event loop and
    stalled every concurrent request. Starlette only offloads a plain ``def``."""
    from app.routers.applications import apply_to_job

    assert inspect.iscoroutinefunction(apply_to_job) is False


def test_apply_does_not_block_the_event_loop_while_precomputing(env, monkeypatch):
    """Apply returns immediately without invoking recommendation precompute or blocking."""
    import app.recommendation.ranking as ranking_module

    entered = threading.Event()
    release = threading.Event()

    def slow_precompute(*_args, **_kwargs):
        entered.set()
        release.wait(timeout=5.0)
        return None

    monkeypatch.setattr(ranking_module, "ensure_applicant_job_recommendation", slow_precompute)
    job_id = env["no_expiry"].id

    async def scenario():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            try:
                response = await asyncio.wait_for(
                    client.post(f"/api/jobs/{job_id}/apply", json={"job_id": job_id}),
                    timeout=5.0,
                )
                health = await asyncio.wait_for(client.get("/health"), timeout=5.0)
            finally:
                release.set()
            assert health.status_code == 200
            assert response.status_code == 200, response.text
            assert response.json()["status"] == "applied"
            assert not entered.is_set(), (
                "the apply route must not invoke synchronous recommendation precompute"
            )

    asyncio.run(scenario())


def test_apply_skips_recommendation_precompute_and_full_jobs_scan(env, monkeypatch):
    """POST /api/jobs/{job_id}/apply commits application + feedback with zero full jobs scans."""
    import app.recommendation.ranking as ranking_module
    import app.recommendation.retrieval as retrieval_module

    ensure_calls: list[tuple] = []
    explain_calls: list[tuple] = []
    tfidf_calls: list[tuple] = []

    monkeypatch.setattr(
        ranking_module,
        "ensure_applicant_job_recommendation",
        lambda *a, **k: ensure_calls.append((a, k)),
    )
    monkeypatch.setattr(
        ranking_module,
        "generate_combined_match_explanations",
        lambda *a, **k: explain_calls.append((a, k)),
    )
    monkeypatch.setattr(
        retrieval_module,
        "get_tfidf_scorer",
        lambda *a, **k: tfidf_calls.append((a, k)),
    )

    job_id = env["no_expiry"].id
    statements: list[str] = []

    def _capture(conn, cursor, statement, parameters, context, executemany):
        statements.append(statement)

    event.listen(engine, "before_cursor_execute", _capture)
    try:
        response = env["client"].post(
            f"/api/jobs/{job_id}/apply",
            json={"job_id": job_id, "cover_letter": "fast apply path"},
        )
    finally:
        event.remove(engine, "before_cursor_execute", _capture)

    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["job_id"] == job_id
    assert payload["status"] == "applied"
    assert payload["cover_letter"] == "fast apply path"

    assert ensure_calls == []
    assert explain_calls == []
    assert tfidf_calls == []

    jobs_selects = [
        s for s in statements if s.lstrip().upper().startswith("SELECT") and "FROM jobs" in s
    ]
    assert len(jobs_selects) == 1, f"expected single target-job SELECT, got: {jobs_selects}"
    assert "jobs.id = ?" in jobs_selects[0]

    env["db"].rollback()
    fresh = TestingSessionLocal()
    try:
        app_row = (
            fresh.query(JobApplication)
            .filter_by(applicant_id=env["applicant"].id, job_id=job_id)
            .one()
        )
        assert app_row.status == "applied"
        feedback_row = (
            fresh.query(UserFeedback)
            .filter_by(applicant_id=env["applicant"].id, job_id=job_id, action_type="apply")
            .one()
        )
        assert feedback_row is not None
    finally:
        fresh.close()


def test_apply_write_is_committed_before_the_response(env, monkeypatch):
    """The shared get_db override otherwise hides a removed ``db.commit()``.

    The apply handler writes the application on the request session. Rolling
    that session back here mimics production's close-per-request teardown, so
    only a genuinely committed row is visible to a fresh session.
    """
    import app.recommendation.ranking as ranking_module

    monkeypatch.setattr(ranking_module, "ensure_applicant_job_recommendation", lambda *a, **k: None)
    job_id = env["no_expiry"].id
    response = env["client"].post(
        f"/api/jobs/{job_id}/apply",
        json={"job_id": job_id, "cover_letter": "committed before response"},
    )
    assert response.status_code == 200, response.text

    env["db"].rollback()  # simulate the production request session closing
    fresh = TestingSessionLocal()
    try:
        row = (
            fresh.query(JobApplication)
            .filter_by(applicant_id=env["applicant"].id, job_id=job_id)
            .one()
        )
        assert row.status == "applied"
        assert row.cover_letter == "committed before response"
    finally:
        fresh.close()
