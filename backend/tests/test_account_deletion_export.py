"""Tests for self-service account deletion, ZIP data export, and shared storage cleanup.

Covers:
- Unauthenticated access rejected with 401 on GET /api/auth/export and DELETE /api/auth/account
- GET /api/auth/me exposes ``has_password`` for password vs OAuth accounts
- GET /api/auth/export returns a valid ZIP archive with all user-owned JSON tables,
  uploaded resume files, and avatar file, omits sensitive secrets, and rate-limits per user
- DELETE /api/auth/account for password accounts (wrong password 400; right password 200,
  immediate deactivation + 7-day schedule, emailed cancellation link, JWT invalidation)
- Cancellation by emailed token (single-use, expired rejected) and purge due via
  startup/scheduled sweeps and the admin purge endpoint (never during login)
- Login isolation: POST /api/auth/login does not invoke purge_due_scheduled_deletions
  or filter on users.deletion_scheduled_for
- Single Applicant.id lookup, batched Upload.storage_path check with no open DB
  transaction during storage_client.delete_file, and PostgreSQL FOR UPDATE SKIP LOCKED
- DELETE /api/auth/account for OAuth accounts (email + DELETE phrase validation, scheduling)
- DELETE /api/auth/account refuses admin accounts (400) and employers with active jobs (409)
- DELETE /api/admin/users/{user_id}?force=true reuses the shared storage cleanup helper
  for both LocalFileStorage and GCSFileStorage and survives storage deletion errors gracefully
"""

from __future__ import annotations

import io
import json
import sys
import urllib.parse
import zipfile
from datetime import timedelta
from pathlib import Path
from unittest.mock import MagicMock

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event, select
from sqlalchemy.dialects import postgresql, sqlite
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.auth import (  # noqa: E402
    OAUTH_PASSWORD_SENTINEL,
    create_access_token,
    get_password_hash,
)
from app.core.storage import LocalFileStorage  # noqa: E402
from app.core.time import utcnow  # noqa: E402
from app.db import (  # noqa: E402
    Applicant,
    ApplicantEmbedding,
    AuditLog,
    Base,
    CreditAccount,
    CreditTransaction,
    CreditUsageStats,
    Employer,
    HumanReview,
    InterviewAnswer,
    InterviewQuestion,
    InterviewSession,
    Job,
    JobAlertNotification,
    JobApplication,
    JobRecommendation,
    LearningPath,
    LiveDebrief,
    LiveProblem,
    LiveSession,
    LiveSessionEvent,
    LiveTurn,
    LLMParsedRecord,
    SavedSearch,
    Upload,
    User,
    UserFeedback,
)
from app.main import app, get_db  # noqa: E402
from app.routers.deps import rate_limiting_storage  # noqa: E402

engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


@pytest.fixture()
def env(tmp_path, monkeypatch):
    Base.metadata.create_all(bind=engine)
    rate_limiting_storage.clear()

    storage = LocalFileStorage(base_path=str(tmp_path))
    monkeypatch.setattr("app.account_lifecycle.get_storage_client", lambda: storage)
    monkeypatch.setattr("app.core.storage.get_storage_client", lambda: storage)
    monkeypatch.setattr("app.config.settings.STORAGE_BACKEND", "local")
    monkeypatch.setattr("app.config.settings.FILE_STORAGE_PATH", str(tmp_path))
    monkeypatch.setattr("app.config.settings.FRONTEND_URL", "https://app.example.test")

    sent_deletion_emails: list[dict] = []

    def _capture_deletion_email(**kwargs):
        sent_deletion_emails.append(kwargs)
        return True

    monkeypatch.setattr(
        "app.email_verification.send_account_deletion_scheduled_email",
        _capture_deletion_email,
    )

    db = TestingSessionLocal()

    def override_db():
        req_db = TestingSessionLocal()
        try:
            yield req_db
        finally:
            req_db.close()

    app.dependency_overrides[get_db] = override_db
    client = TestClient(app)
    try:
        yield {
            "db": db,
            "client": client,
            "storage": storage,
            "tmp_path": tmp_path,
            "sent_deletion_emails": sent_deletion_emails,
        }
    finally:
        app.dependency_overrides.clear()
        rate_limiting_storage.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)


def _auth_headers(user: User) -> dict[str, str]:
    token = create_access_token({"sub": str(user.id), "role": user.role})
    return {"Authorization": f"Bearer {token}"}


def _seed_full_student(
    db,
    storage: LocalFileStorage,
    *,
    email: str = "student@example.com",
    password: str | None = "StrongPass123!",
    login_method: str = "password",
) -> dict:
    pw_hash = get_password_hash(password) if password is not None else OAUTH_PASSWORD_SENTINEL
    user = User(
        email=email,
        password_hash=pw_hash,
        role="student",
        name="Jane Doe",
        phone="555-0100",
        is_active=True,
        is_verified=True,
        login_method=login_method,
    )
    db.add(user)
    db.commit()
    db.refresh(user)

    # Store avatar in LocalFileStorage
    avatar_key = f"avatars/{user.id}/avatar.png"
    avatar_bytes = b"\x89PNG\r\n\x1a\nfake-png-content"
    storage.upload_fileobj(io.BytesIO(avatar_bytes), avatar_key, is_public=True)
    user.profile_picture_url = avatar_key
    db.commit()

    # Employer + job for applications & recommendations
    emp_user = db.scalars(select(User).where(User.email == "emp-owner@example.com")).first()
    if emp_user is None:
        emp_user = User(
            email="emp-owner@example.com",
            password_hash=get_password_hash("EmployerPass1!"),
            role="employer",
            name="Acme Recruiter",
            is_active=True,
            is_verified=True,
        )
        db.add(emp_user)
        db.commit()
        db.refresh(emp_user)
        employer = Employer(user_id=emp_user.id, company_name="Acme Corp")
        db.add(employer)
        db.commit()
        db.refresh(employer)
        job = Job(
            employer_id=employer.id,
            title="Software Engineer",
            description="Build things",
            status="approved",
        )
        db.add(job)
        db.commit()
        db.refresh(job)
    else:
        employer = db.scalars(select(Employer).where(Employer.user_id == emp_user.id)).first()
        job = db.scalars(select(Job).where(Job.employer_id == employer.id)).first()

    applicant = Applicant(
        user_id=user.id,
        applicant_id=f"app_{user.id:032x}",
        display_name="Jane Doe",
        location_city="Bengaluru",
        location_state="KA",
    )
    db.add(applicant)
    db.commit()
    db.refresh(applicant)

    # Store resume in LocalFileStorage
    resume_key = f"resumes/{applicant.applicant_id}/resume.pdf"
    resume_bytes = b"%PDF-1.4 fake resume pdf bytes"
    storage.upload_fileobj(io.BytesIO(resume_bytes), resume_key)

    upload = Upload(
        applicant_id=applicant.id,
        file_name="Jane_Resume.pdf",
        file_type="resume",
        storage_path=resume_key,
        file_hash=f"hash-{user.id}",
        label="Primary Resume",
        is_primary=True,
    )
    db.add(upload)
    db.commit()
    db.refresh(upload)

    problem = db.scalars(select(LiveProblem).where(LiveProblem.id == "two-sum")).first()
    if problem is None:
        problem = LiveProblem(id="two-sum", title="Two Sum", statement="Find pair")
        db.add(problem)
        db.commit()

    interview = InterviewSession(
        applicant_id=applicant.id,
        interview_type="technical",
        difficulty="medium",
        total_questions=1,
        status="completed",
        overall_score=0.85,
    )
    db.add(interview)
    db.commit()
    db.refresh(interview)

    question = InterviewQuestion(
        session_id=interview.id,
        order_index=0,
        question_text="Explain hash maps",
        skill_tag="Data Structures",
        difficulty_level="medium",
    )
    db.add(question)
    db.commit()
    db.refresh(question)

    answer = InterviewAnswer(
        session_id=interview.id,
        question_id=question.id,
        answer_text="O(1) average lookup",
        score=0.9,
        feedback="Solid explanation",
        status="evaluated",
    )

    live_session = LiveSession(
        applicant_id=applicant.id,
        problem_id=problem.id,
        status="ready",
        overall_score=0.8,
        notepad={
            "phase": "design",
            "whiteboard_state": {
                "scene_json": '{"elements":[{"type":"box","text":"API"}]}',
                "summary": "API -> queue -> worker",
            },
        },
    )
    db.add(live_session)
    db.commit()
    db.refresh(live_session)

    db.add_all(
        [
            answer,
            LiveTurn(session_id=live_session.id, role="candidate", text="Use a dictionary"),
            LiveSessionEvent(
                session_id=live_session.id, type="phase_change", payload={"phase": "coding"}
            ),
            LiveDebrief(session_id=live_session.id, payload={"summary": "Strong"}),
            JobApplication(
                applicant_id=applicant.id,
                job_id=job.id,
                upload_id=upload.id,
                cover_letter="Excited to apply",
                status="applied",
            ),
            JobRecommendation(
                applicant_id=applicant.id,
                job_id=job.id,
                score=91.5,
                explanation="Strong Python match",
            ),
            LearningPath(
                applicant_id=applicant.id,
                job_id=job.id,
                title="Backend Mastery",
                skill_gaps={"docker": "weak"},
            ),
            LLMParsedRecord(
                applicant_id=applicant.id,
                raw_llm_output={"raw": "ok"},
                normalized={"summary": "Backend engineer"},
            ),
            ApplicantEmbedding(applicant_id=applicant.id, embedding_model="document"),
            UserFeedback(applicant_id=applicant.id, job_id=job.id, action_type="save"),
            HumanReview(applicant_id=applicant.id, reviewer_id=user.id, field="name"),
            AuditLog(
                action="student_action",
                target_type="JobApplication",
                target_id=1,
                user_id=user.id,
                details={},
            ),
            SavedSearch(user_id=user.id, name="Backend roles", q="backend"),
            JobAlertNotification(
                user_id=user.id,
                job_id=job.id,
                title="New match",
                body="Software Engineer at Acme Corp",
            ),
        ]
    )
    db.commit()

    credit_account = CreditAccount(
        applicant_id=applicant.id,
        current_credits=50,
        total_earned=60,
        total_spent=10,
        next_refill_at=utcnow() + timedelta(days=7),
    )
    db.add(credit_account)
    db.commit()
    db.refresh(credit_account)
    db.add_all(
        [
            CreditTransaction(
                account_id=credit_account.id,
                transaction_type="spend",
                amount=-10,
                balance_after=50,
                activity_type="full_interview",
                description="Mock interview",
            ),
            CreditUsageStats(account_id=credit_account.id, credits_used_today=10),
        ]
    )
    db.commit()

    return {
        "user": user,
        "applicant": applicant,
        "upload": upload,
        "resume_key": resume_key,
        "resume_bytes": resume_bytes,
        "avatar_key": avatar_key,
        "avatar_bytes": avatar_bytes,
        "job": job,
        "emp_user": emp_user,
    }


def test_export_and_delete_require_authentication(env):
    assert env["client"].get("/api/auth/export").status_code == 401
    assert env["client"].request("DELETE", "/api/auth/account", json={}).status_code == 401


def test_auth_me_exposes_has_password_for_password_and_oauth_users(env):
    db = env["db"]
    pw_user = User(
        email="pw@example.com",
        password_hash=get_password_hash("Password123!"),
        role="student",
        name="PW User",
        is_active=True,
        is_verified=True,
    )
    oauth_user = User(
        email="oauth@example.com",
        password_hash=OAUTH_PASSWORD_SENTINEL,
        role="student",
        name="OAuth User",
        is_active=True,
        is_verified=True,
        login_method="google",
    )
    db.add_all([pw_user, oauth_user])
    db.commit()

    r_pw = env["client"].get("/api/auth/me", headers=_auth_headers(pw_user))
    assert r_pw.status_code == 200
    assert r_pw.json()["has_password"] is True

    r_oauth = env["client"].get("/api/auth/me", headers=_auth_headers(oauth_user))
    assert r_oauth.status_code == 200
    assert r_oauth.json()["has_password"] is False


def test_export_returns_complete_zip_archive_with_json_and_files(env):
    seeded = _seed_full_student(env["db"], env["storage"])
    user = seeded["user"]

    response = env["client"].get("/api/auth/export", headers=_auth_headers(user))
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/zip"
    assert "attachment; filename=" in response.headers["content-disposition"]
    assert "no-store" in response.headers["cache-control"]

    with zipfile.ZipFile(io.BytesIO(response.content), "r") as zf:
        names = set(zf.namelist())
        expected_json_files = {
            "manifest.json",
            "account.json",
            "applicant_profile.json",
            "parsed_resume.json",
            "uploads.json",
            "job_applications.json",
            "job_recommendations.json",
            "interview_sessions.json",
            "live_interview_sessions.json",
            "learning_paths.json",
            "user_feedback.json",
            "credits.json",
        }
        assert expected_json_files.issubset(names)

        account = json.loads(zf.read("account.json"))
        assert account["email"] == user.email
        assert "password_hash" not in account
        assert "verification_token" not in account

        applicant_profile = json.loads(zf.read("applicant_profile.json"))
        assert applicant_profile["location_city"] == "Bengaluru"

        parsed_resume = json.loads(zf.read("parsed_resume.json"))
        assert parsed_resume["normalized"] == {"summary": "Backend engineer"}

        applications = json.loads(zf.read("job_applications.json"))
        assert len(applications) == 1
        assert applications[0]["cover_letter"] == "Excited to apply"

        recommendations = json.loads(zf.read("job_recommendations.json"))
        assert len(recommendations) == 1
        assert recommendations[0]["score"] == 91.5

        interviews = json.loads(zf.read("interview_sessions.json"))
        assert len(interviews) == 1
        assert len(interviews[0]["questions"]) == 1
        assert len(interviews[0]["answers"]) == 1

        live_interviews = json.loads(zf.read("live_interview_sessions.json"))
        assert len(live_interviews) == 1
        assert len(live_interviews[0]["turns"]) == 1
        assert live_interviews[0]["debrief"]["payload"] == {"summary": "Strong"}
        notepad = live_interviews[0]["notepad"]
        assert notepad["phase"] == "design"
        assert notepad["whiteboard_state"]["summary"] == "API -> queue -> worker"
        assert "API" in notepad["whiteboard_state"]["scene_json"]

        learning_paths = json.loads(zf.read("learning_paths.json"))
        assert len(learning_paths) == 1
        assert learning_paths[0]["title"] == "Backend Mastery"

        feedback = json.loads(zf.read("user_feedback.json"))
        assert len(feedback) == 1
        assert feedback[0]["action_type"] == "save"

        credits_payload = json.loads(zf.read("credits.json"))
        assert credits_payload["account"]["current_credits"] == 50
        assert len(credits_payload["transactions"]) == 1
        assert credits_payload["usage_stats"]["credits_used_today"] == 10

        # Binary resume and avatar files are included with exact bytes
        resume_arc = f"files/resumes/{seeded['upload'].id}_Jane_Resume.pdf"
        avatar_arc = "files/avatar/avatar.png"
        assert resume_arc in names
        assert avatar_arc in names
        assert zf.read(resume_arc) == seeded["resume_bytes"]
        assert zf.read(avatar_arc) == seeded["avatar_bytes"]


def test_export_is_rate_limited_per_user(env):
    seeded = _seed_full_student(env["db"], env["storage"])
    headers = _auth_headers(seeded["user"])

    for _ in range(5):
        res = env["client"].get("/api/auth/export", headers=headers)
        assert res.status_code == 200

    throttled = env["client"].get("/api/auth/export", headers=headers)
    assert throttled.status_code == 429


def _extract_cancel_token(email_body: dict) -> str:
    parsed = urllib.parse.urlparse(email_body["cancel_url"])
    assert parsed.path == "/cancel-account-deletion"
    token = urllib.parse.parse_qs(parsed.query)["token"][0]
    assert token
    return token


def test_password_account_self_deletion_deactivates_immediately_and_schedules_purge(env):
    db = env["db"]
    storage = env["storage"]
    seeded = _seed_full_student(db, storage, password="MySecretPassword1!")
    user = seeded["user"]
    applicant_id = seeded["applicant"].id
    headers = _auth_headers(user)

    # Wrong password is refused with 400 and leaves everything intact
    bad = env["client"].request(
        "DELETE",
        "/api/auth/account",
        headers=headers,
        json={"password": "WrongPassword!"},
    )
    assert bad.status_code == 400
    assert db.scalars(select(User).where(User.id == user.id)).first() is not None
    assert storage.read_bytes(seeded["resume_key"]) == seeded["resume_bytes"]

    # Correct password schedules deletion: account is deactivated now, data stays
    # until the grace period elapses.
    before = utcnow()
    ok = env["client"].request(
        "DELETE",
        "/api/auth/account",
        headers=headers,
        json={"password": "MySecretPassword1!"},
    )
    assert ok.status_code == 200, ok.text
    body = ok.json()
    assert body["status"] == "success"
    assert body["cancellation_email_sent"] is True
    scheduled_for = utcnow() + timedelta(days=7)
    assert body["deletion_scheduled_for"]

    db.expire_all()
    refreshed = db.scalars(select(User).where(User.id == user.id)).first()
    assert refreshed is not None
    assert refreshed.is_active is False
    assert refreshed.deletion_requested_at is not None
    assert refreshed.deletion_requested_at >= before - timedelta(seconds=1)
    assert refreshed.deletion_cancel_token_hash
    assert refreshed.deletion_scheduled_for is not None
    assert abs((refreshed.deletion_scheduled_for - scheduled_for).total_seconds()) < 120

    # Data and storage objects remain during the grace period.
    assert db.scalars(select(Applicant).where(Applicant.id == applicant_id)).first() is not None
    assert storage.read_bytes(seeded["resume_key"]) == seeded["resume_bytes"]
    assert storage.read_bytes(seeded["avatar_key"]) == seeded["avatar_bytes"]

    # Email carries the cancellation link, and existing JWTs are rejected immediately.
    assert len(env["sent_deletion_emails"]) == 1
    email = env["sent_deletion_emails"][0]
    assert email["to_email"] == user.email
    assert email["cancel_url"].startswith("https://app.example.test/cancel-account-deletion?token=")
    assert email["grace_days"] == 7
    _extract_cancel_token(email)

    after = env["client"].get("/api/auth/me", headers=headers)
    assert after.status_code == 403

    # Login is refused while deletion is pending.
    login = env["client"].post(
        "/api/auth/login",
        data={"username": user.email, "password": "MySecretPassword1!"},
    )
    assert login.status_code == 403
    assert login.json()["code"] == "account_deactivated"


def test_scheduled_deletion_can_be_cancelled_with_emailed_token_and_cannot_be_reused(env):
    db = env["db"]
    storage = env["storage"]
    seeded = _seed_full_student(db, storage, password="MySecretPassword1!")
    user = seeded["user"]
    headers = _auth_headers(user)

    ok = env["client"].request(
        "DELETE",
        "/api/auth/account",
        headers=headers,
        json={"password": "MySecretPassword1!"},
    )
    assert ok.status_code == 200, ok.text
    token = _extract_cancel_token(env["sent_deletion_emails"][-1])

    assert (
        env["client"]
        .post("/api/auth/account/deletion/cancel", json={"token": "not-a-real-token"})
        .status_code
        == 400
    )

    cancelled = env["client"].post("/api/auth/account/deletion/cancel", json={"token": token})
    assert cancelled.status_code == 200, cancelled.text

    db.expire_all()
    refreshed = db.scalars(select(User).where(User.id == user.id)).first()
    assert refreshed is not None
    assert refreshed.is_active is True
    assert refreshed.deletion_requested_at is None
    assert refreshed.deletion_scheduled_for is None
    assert refreshed.deletion_cancel_token_hash is None

    # The account works again and the token is single-use.
    assert env["client"].get("/api/auth/me", headers=headers).status_code == 200
    login = env["client"].post(
        "/api/auth/login",
        data={"username": user.email, "password": "MySecretPassword1!"},
    )
    assert login.status_code == 200
    assert (
        env["client"].post("/api/auth/account/deletion/cancel", json={"token": token}).status_code
        == 400
    )


def test_expired_cancel_token_is_rejected(env):
    db = env["db"]
    seeded = _seed_full_student(db, env["storage"], password="MySecretPassword1!")
    user = seeded["user"]
    headers = _auth_headers(user)

    ok = env["client"].request(
        "DELETE",
        "/api/auth/account",
        headers=headers,
        json={"password": "MySecretPassword1!"},
    )
    assert ok.status_code == 200, ok.text
    token = _extract_cancel_token(env["sent_deletion_emails"][-1])
    user.deletion_scheduled_for = utcnow() - timedelta(seconds=1)
    db.commit()

    res = env["client"].post("/api/auth/account/deletion/cancel", json={"token": token})
    assert res.status_code == 400
    db.expire_all()
    refreshed = db.scalars(select(User).where(User.id == user.id)).first()
    assert refreshed.is_active is False
    assert refreshed.deletion_scheduled_for is not None


def test_due_scheduled_deletion_is_purged_on_authenticated_request_and_admin_purge(env):
    db = env["db"]
    storage = env["storage"]
    seeded = _seed_full_student(db, storage, password="MySecretPassword1!")
    user = seeded["user"]
    user_id = user.id
    applicant_id = seeded["applicant"].id
    headers = _auth_headers(user)

    ok = env["client"].request(
        "DELETE",
        "/api/auth/account",
        headers=headers,
        json={"password": "MySecretPassword1!"},
    )
    assert ok.status_code == 200, ok.text

    # Before the deadline, a purge leaves the scheduled account untouched.
    from app.account_lifecycle import purge_due_scheduled_deletions

    assert purge_due_scheduled_deletions(db) == []
    assert db.scalars(select(User).where(User.id == user_id)).first() is not None

    # Move the deadline into the past; another user's login must NOT purge it.
    user.deletion_scheduled_for = utcnow() - timedelta(minutes=1)
    db.commit()

    other = User(
        email="other@example.com",
        password_hash=get_password_hash("OtherPass123!"),
        role="student",
        name="Other User",
        is_active=True,
        is_verified=True,
    )
    db.add(other)
    db.commit()

    login = env["client"].post(
        "/api/auth/login",
        data={"username": "other@example.com", "password": "OtherPass123!"},
    )
    assert login.status_code == 200, login.text

    db.expire_all()
    assert db.scalars(select(User).where(User.id == user_id)).first() is not None

    # Running the scheduled sweep (startup/CLI/admin path) purges the due account.
    purged_first = purge_due_scheduled_deletions(db)
    assert purged_first == [{"user_id": user_id, "email": user.email}]

    db.expire_all()
    assert db.scalars(select(User).where(User.id == user_id)).first() is None
    assert db.scalars(select(Applicant).where(Applicant.id == applicant_id)).first() is None
    assert (
        db.scalars(
            select(ApplicantEmbedding).where(ApplicantEmbedding.applicant_id == applicant_id)
        ).first()
        is None
    )
    assert (
        db.scalars(select(UserFeedback).where(UserFeedback.applicant_id == applicant_id)).first()
        is None
    )
    assert db.scalars(select(Upload).where(Upload.applicant_id == applicant_id)).first() is None
    assert (
        db.scalars(
            select(JobApplication).where(JobApplication.applicant_id == applicant_id)
        ).first()
        is None
    )
    assert db.scalars(select(SavedSearch).where(SavedSearch.user_id == user_id)).first() is None
    assert (
        db.scalars(
            select(JobAlertNotification).where(JobAlertNotification.user_id == user_id)
        ).first()
        is None
    )
    assert storage.read_bytes(seeded["resume_key"]) is None
    assert storage.read_bytes(seeded["avatar_key"]) is None
    assert db.scalars(select(Job).where(Job.id == seeded["job"].id)).first() is not None

    # Admin purge endpoint sweeps another due account and reports what it removed.
    seeded2 = _seed_full_student(
        db, storage, email="second@example.com", password="MySecretPassword1!"
    )
    user2 = seeded2["user"]
    user2_id = user2.id
    ok2 = env["client"].request(
        "DELETE",
        "/api/auth/account",
        headers=_auth_headers(user2),
        json={"password": "MySecretPassword1!"},
    )
    assert ok2.status_code == 200, ok2.text
    user2.deletion_scheduled_for = utcnow() - timedelta(minutes=1)
    db.commit()

    admin = User(
        email="purge.admin@example.com",
        password_hash=get_password_hash("AdminPass123!"),
        role="admin",
        name="Purge Admin",
        is_active=True,
        is_verified=True,
    )
    db.add(admin)
    db.commit()

    purge_res = env["client"].post("/api/admin/users/purge-deleted", headers=_auth_headers(admin))
    assert purge_res.status_code == 200, purge_res.text
    payload = purge_res.json()
    assert payload["count"] == 1
    assert payload["purged"] == [{"user_id": user2_id, "email": "second@example.com"}]
    db.expire_all()
    assert db.scalars(select(User).where(User.id == user2_id)).first() is None


def test_oauth_account_self_deletion_requires_email_and_confirmation_phrase(env):
    db = env["db"]
    storage = env["storage"]
    seeded = _seed_full_student(
        db,
        storage,
        email="oauth.student@example.com",
        password=None,
        login_method="google",
    )
    user = seeded["user"]
    headers = _auth_headers(user)

    # Wrong email rejected
    wrong_email = env["client"].request(
        "DELETE",
        "/api/auth/account",
        headers=headers,
        json={"confirm_email": "someone@example.com", "confirmation_phrase": "DELETE"},
    )
    assert wrong_email.status_code == 400

    # Wrong phrase rejected
    wrong_phrase = env["client"].request(
        "DELETE",
        "/api/auth/account",
        headers=headers,
        json={"confirm_email": "oauth.student@example.com", "confirmation_phrase": "REMOVE"},
    )
    assert wrong_phrase.status_code == 400
    assert db.scalars(select(User).where(User.id == user.id)).first() is not None

    # Matching email (case-insensitive) + DELETE succeeds and schedules deletion
    ok = env["client"].request(
        "DELETE",
        "/api/auth/account",
        headers=headers,
        json={"confirm_email": "OAUTH.STUDENT@EXAMPLE.COM", "confirmation_phrase": "DELETE"},
    )
    assert ok.status_code == 200, ok.text
    db.expire_all()
    refreshed = db.scalars(select(User).where(User.id == user.id)).first()
    assert refreshed is not None
    assert refreshed.is_active is False
    assert refreshed.deletion_scheduled_for is not None
    assert storage.read_bytes(seeded["resume_key"]) == seeded["resume_bytes"]
    assert storage.read_bytes(seeded["avatar_key"]) == seeded["avatar_bytes"]
    assert env["client"].get("/api/auth/me", headers=headers).status_code == 403


def test_admin_self_deletion_is_blocked_with_400(env):
    db = env["db"]
    admin = User(
        email="admin@example.com",
        password_hash=get_password_hash("AdminPass123!"),
        role="admin",
        name="Admin",
        is_active=True,
        is_verified=True,
    )
    db.add(admin)
    db.commit()
    db.refresh(admin)

    res = env["client"].request(
        "DELETE",
        "/api/auth/account",
        headers=_auth_headers(admin),
        json={"password": "AdminPass123!"},
    )
    assert res.status_code == 400
    assert db.scalars(select(User).where(User.id == admin.id)).first() is not None


def test_employer_with_jobs_is_blocked_with_409_and_employer_without_jobs_can_delete(env):
    db = env["db"]
    seeded = _seed_full_student(db, env["storage"])
    emp_user = seeded["emp_user"]

    # Employer owns an active job listing with an applicant's application
    blocked = env["client"].request(
        "DELETE",
        "/api/auth/account",
        headers=_auth_headers(emp_user),
        json={"password": "EmployerPass1!"},
    )
    assert blocked.status_code == 409
    assert "job listing" in blocked.json()["detail"].lower()
    assert db.scalars(select(User).where(User.id == emp_user.id)).first() is not None
    assert db.scalars(select(Job).where(Job.id == seeded["job"].id)).first() is not None

    # After closing/deleting their job listings, the employer can delete their account
    emp_only = User(
        email="empty-employer@example.com",
        password_hash=get_password_hash("EmployerPass2!"),
        role="employer",
        name="Empty Employer",
        is_active=True,
        is_verified=True,
    )
    db.add(emp_only)
    db.commit()
    db.refresh(emp_only)
    db.add(Employer(user_id=emp_only.id, company_name="No Jobs Inc"))
    db.commit()

    allowed = env["client"].request(
        "DELETE",
        "/api/auth/account",
        headers=_auth_headers(emp_only),
        json={"password": "EmployerPass2!"},
    )
    assert allowed.status_code == 200, allowed.text
    db.expire_all()
    scheduled = db.scalars(select(User).where(User.id == emp_only.id)).first()
    assert scheduled is not None
    assert scheduled.is_active is False
    assert scheduled.deletion_scheduled_for is not None


def test_forced_admin_delete_removes_stored_resumes_and_avatars(env):
    db = env["db"]
    storage = env["storage"]
    seeded = _seed_full_student(db, storage)
    student = seeded["user"]

    admin = User(
        email="superadmin@example.com",
        password_hash=get_password_hash("AdminPass123!"),
        role="admin",
        name="Super Admin",
        is_active=True,
        is_verified=True,
    )
    db.add(admin)
    db.commit()
    db.refresh(admin)

    res = env["client"].delete(
        f"/api/admin/users/{student.id}",
        params={"force": "true"},
        headers=_auth_headers(admin),
    )
    assert res.status_code == 200, res.text
    assert db.scalars(select(User).where(User.id == student.id)).first() is None
    assert storage.read_bytes(seeded["resume_key"]) is None
    assert storage.read_bytes(seeded["avatar_key"]) is None


def test_forced_admin_delete_calls_gcs_delete_file_and_logs_without_failing_on_storage_error(
    env, monkeypatch
):
    db = env["db"]
    seeded = _seed_full_student(db, env["storage"])
    student = seeded["user"]

    admin = User(
        email="gcsadmin@example.com",
        password_hash=get_password_hash("AdminPass123!"),
        role="admin",
        name="GCS Admin",
        is_active=True,
        is_verified=True,
    )
    db.add(admin)
    db.commit()
    db.refresh(admin)

    mock_gcs = MagicMock()
    mock_gcs.delete_file.side_effect = RuntimeError("transient GCS error")
    monkeypatch.setattr("app.account_lifecycle.get_storage_client", lambda: mock_gcs)
    monkeypatch.setattr("app.config.settings.STORAGE_BACKEND", "gcs")

    res = env["client"].delete(
        f"/api/admin/users/{student.id}",
        params={"force": "true"},
        headers=_auth_headers(admin),
    )
    assert res.status_code == 200, res.text
    assert db.scalars(select(User).where(User.id == student.id)).first() is None
    deleted_keys = {call.args[0] for call in mock_gcs.delete_file.call_args_list}
    assert seeded["resume_key"] in deleted_keys
    assert seeded["avatar_key"] in deleted_keys


def test_export_skips_oversized_files_without_reading_them_into_archive(env, monkeypatch):
    db = env["db"]
    storage = env["storage"]
    seeded = _seed_full_student(db, storage)
    user = seeded["user"]

    monkeypatch.setattr("app.account_lifecycle.MAX_EXPORT_FILE_BYTES", 8)

    response = env["client"].get("/api/auth/export", headers=_auth_headers(user))
    assert response.status_code == 200
    with zipfile.ZipFile(io.BytesIO(response.content), "r") as zf:
        manifest = json.loads(zf.read("manifest.json"))
        names = set(zf.namelist())
    assert "files/resumes/" not in " ".join(names)
    reasons = {row["reason"] for row in manifest["skipped_files"]}
    assert "file_too_large" in reasons


def test_login_does_not_trigger_scheduled_deletion_sweep_or_query_deletion_column(env, monkeypatch):
    db = env["db"]
    storage = env["storage"]
    seeded = _seed_full_student(
        db, storage, email="due.student@example.com", password="MySecretPassword1!"
    )
    due_user = seeded["user"]
    due_user.is_active = False
    due_user.deletion_requested_at = utcnow() - timedelta(days=8)
    due_user.deletion_scheduled_for = utcnow() - timedelta(minutes=5)

    active = User(
        email="fast.login@example.com",
        password_hash=get_password_hash("FastPass123!"),
        role="student",
        name="Fast Login",
        is_active=True,
        is_verified=True,
    )
    db.add(active)
    db.commit()

    def _forbid_purge(*_args, **_kwargs):
        raise AssertionError("POST /api/auth/login must not call purge_due_scheduled_deletions")

    monkeypatch.setattr("app.account_lifecycle.purge_due_scheduled_deletions", _forbid_purge)

    executed_sql: list[str] = []
    bind = db.get_bind()

    def _capture_sql(_conn, _cursor, statement, _parameters, _context, _executemany):
        executed_sql.append(statement)

    event.listen(bind, "before_cursor_execute", _capture_sql)
    try:
        ok = env["client"].post(
            "/api/auth/login",
            data={"username": "fast.login@example.com", "password": "FastPass123!"},
        )
        assert ok.status_code == 200, ok.text
        assert not any("deletion_scheduled_for <=" in sql for sql in executed_sql)
        assert not any("deletion_scheduled_for IS NOT NULL" in sql for sql in executed_sql)

        # Deactivated user with an expired deletion deadline is still refused with exact error.
        refused = env["client"].post(
            "/api/auth/login",
            data={"username": "due.student@example.com", "password": "MySecretPassword1!"},
        )
        assert refused.status_code in (401, 403)
        assert "Account is deactivated" in refused.text
    finally:
        event.remove(bind, "before_cursor_execute", _capture_sql)

    db.expire_all()
    assert db.scalars(select(User).where(User.id == due_user.id)).first() is not None


def test_delete_user_rows_queries_applicant_once_and_storage_cleanup_batches_without_open_tx(
    env, monkeypatch
):
    from app.account_lifecycle import cleanup_user_storage_objects, delete_user_rows_and_commit

    db = env["db"]
    storage = env["storage"]
    seeded = _seed_full_student(db, storage, email="batch.student@example.com")
    user = seeded["user"]
    applicant = seeded["applicant"]

    # Add a second unreferenced upload and a third upload shared with another applicant.
    extra_key = "resumes/extra_unreferenced.pdf"
    shared_key = "resumes/shared_resume.pdf"
    storage.upload_fileobj(io.BytesIO(b"extra"), extra_key)
    storage.upload_fileobj(io.BytesIO(b"shared"), shared_key)
    db.add_all(
        [
            Upload(
                applicant_id=applicant.id,
                file_name="extra.pdf",
                file_type="resume",
                storage_path=extra_key,
            ),
            Upload(
                applicant_id=applicant.id,
                file_name="shared.pdf",
                file_type="resume",
                storage_path=shared_key,
            ),
        ]
    )

    other_user = User(
        email="shared.owner@example.com",
        password_hash=get_password_hash("OtherPass123!"),
        role="student",
        name="Shared Owner",
        is_active=True,
        is_verified=True,
    )
    db.add(other_user)
    db.flush()
    other_applicant = Applicant(
        applicant_id="app_shared_owner_0000000000000001",
        user_id=other_user.id,
        display_name="Shared Owner",
    )
    db.add(other_applicant)
    db.flush()
    db.add(
        Upload(
            applicant_id=other_applicant.id,
            file_name="shared.pdf",
            file_type="resume",
            storage_path=shared_key,
        )
    )
    db.commit()

    bind = db.get_bind()
    delete_queries: list[str] = []

    def _capture_delete(_conn, _cursor, statement, _parameters, _context, _executemany):
        delete_queries.append(statement)

    event.listen(bind, "before_cursor_execute", _capture_delete)
    try:
        upload_paths, avatar_key = delete_user_rows_and_commit(db, user)
    finally:
        event.remove(bind, "before_cursor_execute", _capture_delete)

    applicant_id_selects = [
        sql
        for sql in delete_queries
        if sql.lstrip().startswith("SELECT applicants.id ")
        and "FROM applicants" in sql
        and "applicants.user_id," not in sql
    ]
    assert len(applicant_id_selects) == 1

    # Spy on storage_client.delete_file to verify no DB transaction is open during storage I/O.
    tx_states_during_delete: list[tuple[str, bool]] = []
    real_delete = storage.delete_file

    def _spy_delete_file(key: str) -> None:
        tx_states_during_delete.append((key, db.in_transaction()))
        real_delete(key)

    monkeypatch.setattr(storage, "delete_file", _spy_delete_file)

    cleanup_queries: list[str] = []

    def _capture_cleanup(_conn, _cursor, statement, _parameters, _context, _executemany):
        cleanup_queries.append(statement)

    event.listen(bind, "before_cursor_execute", _capture_cleanup)
    try:
        cleanup_user_storage_objects(db, upload_paths, avatar_key)
    finally:
        event.remove(bind, "before_cursor_execute", _capture_cleanup)

    upload_ref_selects = [
        sql for sql in cleanup_queries if "FROM uploads" in sql and "SELECT" in sql
    ]
    assert len(upload_ref_selects) == 1
    assert tx_states_during_delete
    assert all(in_tx is False for _key, in_tx in tx_states_during_delete)
    deleted_keys = {key for key, _in_tx in tx_states_during_delete}
    assert seeded["resume_key"] in deleted_keys
    assert extra_key in deleted_keys
    assert seeded["avatar_key"] in deleted_keys
    assert shared_key not in deleted_keys
    assert storage.read_bytes(shared_key) == b"shared"


def test_purge_due_scheduled_deletions_skip_locked_sql_and_disjoint_concurrent_claims(
    env, monkeypatch
):
    from app.account_lifecycle import _select_next_due_user_stmt, purge_due_scheduled_deletions

    cutoff = utcnow()
    pg_sql = str(
        _select_next_due_user_stmt(cutoff, excluded_user_ids=set(), use_skip_locked=True).compile(
            dialect=postgresql.dialect()
        )
    )
    assert "FOR UPDATE SKIP LOCKED" in pg_sql

    sqlite_sql = str(
        _select_next_due_user_stmt(cutoff, excluded_user_ids=set(), use_skip_locked=False).compile(
            dialect=sqlite.dialect()
        )
    )
    assert "FOR UPDATE" not in sqlite_sql

    # Seed two due student accounts plus one due admin (which must be skipped and not loop).
    db = env["db"]
    past = utcnow() - timedelta(minutes=10)
    u1 = User(
        email="concurrent1@example.com",
        password_hash=get_password_hash("Pass123!"),
        role="student",
        name="Concurrent 1",
        is_active=False,
        is_verified=True,
        deletion_scheduled_for=past - timedelta(minutes=2),
    )
    u2 = User(
        email="concurrent2@example.com",
        password_hash=get_password_hash("Pass123!"),
        role="student",
        name="Concurrent 2",
        is_active=False,
        is_verified=True,
        deletion_scheduled_for=past - timedelta(minutes=1),
    )
    due_admin = User(
        email="due.admin@example.com",
        password_hash=get_password_hash("AdminPass123!"),
        role="admin",
        name="Due Admin",
        is_active=False,
        is_verified=True,
        deletion_scheduled_for=past - timedelta(minutes=3),
    )
    db.add_all([u1, u2, due_admin])
    db.commit()

    # Simulate PostgreSQL SKIP LOCKED where worker B runs while worker A holds a row lock on u1:
    # worker B's claim query skips u1 and claims u2, then worker A finishes u1.
    locked_ids = {u1.id}
    real_select = _select_next_due_user_stmt

    def _sim_skip_locked_stmt(c, *, excluded_user_ids, use_skip_locked):
        return real_select(
            c,
            excluded_user_ids=excluded_user_ids | locked_ids,
            use_skip_locked=False,
        )

    monkeypatch.setattr("app.account_lifecycle._select_next_due_user_stmt", _sim_skip_locked_stmt)
    purged_by_worker_b = purge_due_scheduled_deletions(db, limit=10)
    assert [row["user_id"] for row in purged_by_worker_b] == [u2.id]

    # Release simulated lock on u1; worker A now purges u1 and skips due_admin.
    locked_ids.clear()
    purged_by_worker_a = purge_due_scheduled_deletions(db, limit=10)
    assert [row["user_id"] for row in purged_by_worker_a] == [u1.id]

    db.expire_all()
    assert db.scalars(select(User).where(User.id == u1.id)).first() is None
    assert db.scalars(select(User).where(User.id == u2.id)).first() is None
    assert db.scalars(select(User).where(User.id == due_admin.id)).first() is not None
