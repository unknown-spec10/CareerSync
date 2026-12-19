"""
P0.1 security-perimeter regression tests.

Covers:
- /api/applicant/{id}        : authenticated + ownership (student=own, employer=applied-pipeline, admin=any)
- /parse/{id}                : authenticated + ownership (owner student / admin only)
- POST /api/applicant/{id}/generate-recommendations
                             : owner student / admin only (the paid refresh is not employer-scoped)
"""

import datetime
import sys
from pathlib import Path
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

# Ensure package is importable
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.api_deps import get_db as interview_get_db
from app.auth import get_current_user
from app.core.time import utcnow
from app.db import (
    Applicant,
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
from app.main import app, get_current_user_optional, get_db

DATABASE_URL = "sqlite:///:memory:"
engine = create_engine(
    DATABASE_URL,
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)

OWNER_STUDENT_ID = 1  # student who owns applicant A
OTHER_STUDENT_ID = 2  # unrelated student
EMPLOYER_USER_ID = 3  # employer with a job applicant A applied to
UNRELATED_EMPLOYER_ID = 4  # employer with no relationship to applicant A
ADMIN_ID = 5


def _make_users(db):
    specs = [
        (OWNER_STUDENT_ID, "owner@example.com", "student"),
        (OTHER_STUDENT_ID, "other@example.com", "student"),
        (EMPLOYER_USER_ID, "employer@example.com", "employer"),
        (UNRELATED_EMPLOYER_ID, "employer2@example.com", "employer"),
        (ADMIN_ID, "admin@example.com", "admin"),
    ]
    for uid, email, role in specs:
        db.add(
            User(
                id=uid,
                email=email,
                password_hash="fakehash",
                role=role,
                name=f"User {uid}",
                is_active=True,
                is_verified=True,
            )
        )
    db.commit()


@pytest.fixture(name="db_session")
def fixture_db_session():
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()
    try:
        _make_users(db)

        applicant_a = Applicant(
            user_id=OWNER_STUDENT_ID,
            applicant_id="app_owneraaaa",
            display_name="Applicant A",
        )
        applicant_b = Applicant(
            user_id=OTHER_STUDENT_ID,
            applicant_id="app_otherbbbb",
            display_name="Applicant B",
        )
        db.add_all([applicant_a, applicant_b])
        db.flush()

        emp1 = Employer(user_id=EMPLOYER_USER_ID, company_name="Linked Co")
        emp2 = Employer(user_id=UNRELATED_EMPLOYER_ID, company_name="Unrelated Co")
        db.add_all([emp1, emp2])
        db.flush()

        job = Job(employer_id=emp1.id, title="Backend Dev", status="approved")
        db.add(job)
        db.flush()

        # applicant A applied to employer 1's job -> legitimate employer access
        db.add(JobApplication(applicant_id=applicant_a.id, job_id=job.id))
        # recommendation owned by applicant A on that job
        rec = JobRecommendation(
            applicant_id=applicant_a.id, job_id=job.id, score=0.9, status="recommended"
        )
        db.add(rec)
        db.commit()

        yield {
            "db": db,
            "applicant_a_id": applicant_a.id,
            "applicant_b_id": applicant_b.id,
            "rec_id": rec.id,
            "employer_job_id": job.id,
        }
    finally:
        db.close()
        Base.metadata.drop_all(bind=engine)


def _override_get_db(db_session):
    def override():
        try:
            yield db_session["db"]
        finally:
            pass

    return override


@pytest.fixture(name="anon_client")
def fixture_anon_client(db_session):
    app.dependency_overrides[get_db] = _override_get_db(db_session)
    app.dependency_overrides[interview_get_db] = _override_get_db(db_session)
    # NOTE: get_current_user intentionally NOT overridden -> anonymous requests
    yield TestClient(app)
    app.dependency_overrides.clear()


@pytest.fixture(name="auth_client")
def fixture_auth_client(db_session):
    """Client whose current-user can be switched per request via header-independent helper."""
    state = {"user_id": OWNER_STUDENT_ID}

    def override_get_current_user():
        return db_session["db"].scalars(select(User).where(User.id == state["user_id"])).first()

    app.dependency_overrides[get_db] = _override_get_db(db_session)
    app.dependency_overrides[interview_get_db] = _override_get_db(db_session)
    app.dependency_overrides[get_current_user] = override_get_current_user
    app.dependency_overrides[get_current_user_optional] = override_get_current_user

    client = TestClient(app)
    client.current_user_state = state  # type: ignore[attr-defined]
    yield client
    app.dependency_overrides.clear()


def login_as(client, user_id):
    client.current_user_state["user_id"] = user_id  # type: ignore[attr-defined]


# ------------------------------------------------------------------
# /api/applicant/{id} — ownership matrix
# ------------------------------------------------------------------


def test_applicant_detail_rejects_anonymous(anon_client, db_session):
    aid = db_session["applicant_a_id"]
    assert anon_client.get(f"/api/applicant/{aid}").status_code == 401


def test_applicant_detail_owner_can_read(auth_client, db_session):
    login_as(auth_client, OWNER_STUDENT_ID)
    aid = db_session["applicant_a_id"]
    resp = auth_client.get(f"/api/applicant/{aid}")
    assert resp.status_code == 200
    assert resp.json()["applicant"]["display_name"] == "Applicant A"


def test_applicant_detail_other_student_denied(auth_client, db_session):
    login_as(auth_client, OTHER_STUDENT_ID)
    aid = db_session["applicant_a_id"]
    assert auth_client.get(f"/api/applicant/{aid}").status_code == 403


def test_applicant_detail_related_employer_allowed(auth_client, db_session):
    login_as(auth_client, EMPLOYER_USER_ID)
    aid = db_session["applicant_a_id"]
    assert auth_client.get(f"/api/applicant/{aid}").status_code == 200


def test_applicant_detail_unrelated_employer_denied(auth_client, db_session):
    login_as(auth_client, UNRELATED_EMPLOYER_ID)
    aid = db_session["applicant_a_id"]
    assert auth_client.get(f"/api/applicant/{aid}").status_code == 403


def test_applicant_detail_admin_allowed(auth_client, db_session):
    login_as(auth_client, ADMIN_ID)
    aid = db_session["applicant_b_id"]
    assert auth_client.get(f"/api/applicant/{aid}").status_code == 200


def test_applicant_detail_missing_returns_404(auth_client):
    login_as(auth_client, ADMIN_ID)
    assert auth_client.get("/api/applicant/999999").status_code == 404


def test_applicant_detail_missing_is_404_before_the_ownership_check(auth_client):
    """A nonexistent id must not be an existence oracle for a non-admin student."""
    login_as(auth_client, OTHER_STUDENT_ID)
    response = auth_client.get("/api/applicant/999999")
    assert response.status_code == 404, response.text
    assert response.json()["detail"] == "Applicant not found"


def test_applicant_detail_external_uuid_lookup_scoped(auth_client, db_session):
    login_as(auth_client, OTHER_STUDENT_ID)
    resp = auth_client.get("/api/applicant/app_owneraaaa")
    assert resp.status_code == 403


# ------------------------------------------------------------------
# /parse/{id} — paid LLM trigger requires ownership
# ------------------------------------------------------------------


def test_parse_rejects_anonymous(anon_client):
    assert anon_client.post("/parse/app_owneraaaa").status_code == 401


def test_parse_non_owner_student_denied(auth_client):
    login_as(auth_client, OTHER_STUDENT_ID)
    resp = auth_client.post("/parse/app_owneraaaa")
    assert resp.status_code == 403


def test_parse_unrelated_employer_denied(auth_client):
    login_as(auth_client, EMPLOYER_USER_ID)
    resp = auth_client.post("/parse/app_owneraaaa")
    assert resp.status_code == 403


def test_parse_owner_passes_guard(auth_client):
    # The guard passes; the private fixture has no applicant directory, so the
    # storage lookup answers the route's historical 404. An exact code matters:
    # "not 401/403" would also accept a guard failure reported some other way.
    login_as(auth_client, OWNER_STUDENT_ID)
    from app.config import settings

    with patch.object(settings, "STORAGE_BACKEND", "local"):
        resp = auth_client.post("/parse/app_owneraaaa")
    assert resp.status_code == 404, resp.text
    assert resp.json()["detail"] == "applicant_id not found"


# ------------------------------------------------------------------
# H5: employer scoping on recommendations (only applicants tied to
# their jobs), auth required on upload
# ------------------------------------------------------------------


def test_recommendations_related_employer_allowed(auth_client, db_session):
    login_as(auth_client, EMPLOYER_USER_ID)
    aid = db_session["applicant_a_id"]
    resp = auth_client.get(f"/api/recommendations/{aid}")
    assert resp.status_code == 200


def test_recommendations_employer_hides_competitor_application_status(auth_client, db_session):
    """M: an employer's read scope must not expose another employer's pipeline.

    `application_status` is built from every application of the applicant. The
    competitor job below has one, but the calling employer only owns the first
    job, so the competitor status must be emitted as null.
    """
    login_as(auth_client, EMPLOYER_USER_ID)
    db = db_session["db"]
    aid = db_session["applicant_a_id"]
    own_job_id = db_session["employer_job_id"]

    competitor = Employer(user_id=UNRELATED_EMPLOYER_ID, company_name="Competitor Co")
    db.add(competitor)
    db.flush()
    competitor_job = Job(
        employer_id=competitor.id,
        title="Competitor Role",
        status="approved",
        expires_at=utcnow() + datetime.timedelta(days=30),
    )
    db.add(competitor_job)
    db.flush()
    db.add(JobApplication(applicant_id=aid, job_id=competitor_job.id, status="interviewing"))
    db.add(
        JobRecommendation(
            applicant_id=aid, job_id=competitor_job.id, score=0.8, status="recommended"
        )
    )
    db.commit()
    db.expire_all()

    resp = auth_client.get(f"/api/recommendations/{aid}")
    assert resp.status_code == 200
    served = resp.json()["recommended"] + resp.json()["more_matches"]
    statuses = {entry["job"]["id"]: entry["application_status"] for entry in served}
    assert own_job_id in statuses and statuses[own_job_id] is not None
    assert competitor_job.id in statuses
    assert statuses[competitor_job.id] is None


def test_recommendations_unrelated_employer_denied(auth_client, db_session):
    login_as(auth_client, UNRELATED_EMPLOYER_ID)
    aid = db_session["applicant_a_id"]
    assert auth_client.get(f"/api/recommendations/{aid}").status_code == 403
    # Same policy on the regenerate route (no parsed record needed: the
    # scope check runs before the parsed-data check).
    assert auth_client.post(f"/api/applicant/{aid}/generate-recommendations").status_code == 403


def _seed_paid_refresh_state(db, applicant_id):
    """Give the applicant a credit balance and a parsed record.

    The fixture's recommendation row is stamped `computed_at=utcnow()` by its column
    default, so the applicant is inside the 24-hour cooldown and the only way through
    the route is the paid `bypass_cooldown=true` path.
    """
    db.add(
        CreditAccount(
            applicant_id=applicant_id,
            current_credits=42,
            total_earned=60,
            next_refill_at=utcnow() + datetime.timedelta(days=7),
            weekly_credit_limit=60,
        )
    )
    db.add(LLMParsedRecord(applicant_id=applicant_id, raw_llm_output={}, normalized={}))
    db.commit()


class _FakeRecommendationService:
    def __init__(self, db):
        pass

    def get_recommendations(self, applicant_id):
        return {"total": 0, "recommended": [], "more_matches": []}


def test_recommendations_employer_cannot_charge_applicant_credits(
    auth_client, db_session, monkeypatch
):
    """C2: the paid refresh is owner-only; the employer read scope must not spend.

    Pre-fix this POST answered 200 through the read-scope policy, spent the
    applicant's 5-credit bypass and rewrote their recommendations.
    """
    login_as(auth_client, EMPLOYER_USER_ID)
    db = db_session["db"]
    aid = db_session["applicant_a_id"]
    _seed_paid_refresh_state(db, aid)

    rec_ids_before = sorted(
        r.id
        for r in db.scalars(
            select(JobRecommendation).where(JobRecommendation.applicant_id == aid)
        ).all()
    )
    ledger_before = db.scalar(select(func.count()).select_from(CreditTransaction))

    import app.recommendation.service as rec_service_module

    monkeypatch.setattr(rec_service_module, "RecommendationService", _FakeRecommendationService)

    resp = auth_client.post(f"/api/applicant/{aid}/generate-recommendations?bypass_cooldown=true")
    assert resp.status_code == 403

    db.expire_all()
    account = db.scalars(select(CreditAccount).where(CreditAccount.applicant_id == aid)).one()
    assert account.current_credits == 42
    assert db.scalar(select(func.count()).select_from(CreditTransaction)) == ledger_before
    assert (
        sorted(
            r.id
            for r in db.scalars(
                select(JobRecommendation).where(JobRecommendation.applicant_id == aid)
            ).all()
        )
        == rec_ids_before
    )


def test_recommendations_owner_student_bypass_charges_own_credits(
    auth_client, db_session, monkeypatch
):
    """The owning student keeps the paid path: 42 - 5 = 37, one spend row."""
    login_as(auth_client, OWNER_STUDENT_ID)
    db = db_session["db"]
    aid = db_session["applicant_a_id"]
    _seed_paid_refresh_state(db, aid)

    rec_ids_before = sorted(
        r.id
        for r in db.scalars(
            select(JobRecommendation).where(JobRecommendation.applicant_id == aid)
        ).all()
    )

    import app.recommendation.service as rec_service_module

    monkeypatch.setattr(rec_service_module, "RecommendationService", _FakeRecommendationService)

    resp = auth_client.post(f"/api/applicant/{aid}/generate-recommendations?bypass_cooldown=true")
    assert resp.status_code == 200
    assert resp.json()["credits_spent"] == 5

    db.expire_all()
    account = db.scalars(select(CreditAccount).where(CreditAccount.applicant_id == aid)).one()
    assert account.current_credits == 37
    spends = db.scalars(
        select(CreditTransaction).where(CreditTransaction.activity_type == "recommendation_refresh")
    ).all()
    assert [(t.transaction_type, t.amount) for t in spends] == [("spend", -5)]
    # The route no longer clears rows before generating: the stand-in persists nothing,
    # so the pre-existing row must be untouched. The actual rewrite is
    # `persist_recommendations` inside the facade, pinned by the recommendation suites.
    assert (
        sorted(
            r.id
            for r in db.scalars(
                select(JobRecommendation).where(JobRecommendation.applicant_id == aid)
            ).all()
        )
        == rec_ids_before
    )


def test_recommendations_owner_student_allowed(auth_client, db_session):
    login_as(auth_client, OWNER_STUDENT_ID)
    aid = db_session["applicant_a_id"]
    assert auth_client.get(f"/api/recommendations/{aid}").status_code == 200


def test_recommendations_other_student_denied(auth_client, db_session):
    login_as(auth_client, OTHER_STUDENT_ID)
    aid = db_session["applicant_a_id"]
    assert auth_client.get(f"/api/recommendations/{aid}").status_code == 403


def test_upload_rejects_anonymous(anon_client):
    resp = anon_client.post(
        "/api/upload/resume",
        files={"resume": ("resume.pdf", b"%PDF-1.4 fake", "application/pdf")},
    )
    assert resp.status_code == 401


def test_gcs_get_file_url_uses_explicit_signing_credentials(monkeypatch):
    """H9: never fall back to a public bucket URL for a private resume object."""
    import google.auth as google_auth

    from app.core import storage as storage_module

    client = storage_module.GCSFileStorage.__new__(storage_module.GCSFileStorage)
    client.bucket_name = "private-bucket"
    seen = {}

    class Blob:
        def __init__(self, fail: bool):
            self.fail = fail

        def exists(self):
            return True

        def generate_signed_url(self, **kwargs):
            seen.clear()
            seen.update(kwargs)
            if self.fail:
                raise RuntimeError("signing failed")
            return "https://signed.example/url"

    class Bucket:
        def __init__(self, fail: bool):
            self.fail = fail

        def blob(self, path):
            return Blob(self.fail)

    class Creds:
        token = "test-token"
        service_account_email = "svc@example.iam.gserviceaccount.com"

    monkeypatch.setattr(google_auth, "default", lambda: (Creds(), None))

    client.bucket = Bucket(False)
    assert client.get_file_url("resumes/1/cv.pdf") == "https://signed.example/url"
    assert seen["version"] == "v4"
    assert seen["service_account_email"] == Creds.service_account_email
    assert seen["access_token"] == "test-token"

    client.bucket = Bucket(True)
    assert client.get_file_url("resumes/1/cv.pdf") is None
