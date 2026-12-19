"""Tests for verified primary email change endpoints."""

from __future__ import annotations

import datetime as dt
import sys
from pathlib import Path
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.api_deps import get_db  # noqa: E402
from app.auth import (  # noqa: E402
    OAUTH_PASSWORD_SENTINEL,
    create_access_token,
    get_password_hash,
)
from app.core.time import utcnow  # noqa: E402
from app.db import (  # noqa: E402
    Applicant,
    Base,
    CreditAccount,
    Employer,
    Job,
    JobApplication,
    Upload,
    User,
)
from app.main import app  # noqa: E402
from app.routers.auth.oauth import _resolve_oauth_user  # noqa: E402
from app.routers.deps import rate_limiting_storage  # noqa: E402

engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


@pytest.fixture()
def db_session():
    Base.metadata.create_all(bind=engine)
    rate_limiting_storage.clear()
    session = TestingSessionLocal()
    try:
        yield session
    finally:
        session.close()
        Base.metadata.drop_all(bind=engine)
        rate_limiting_storage.clear()


@pytest.fixture()
def client(db_session):
    def _override_get_db():
        try:
            yield db_session
        finally:
            pass

    app.dependency_overrides[get_db] = _override_get_db
    try:
        yield TestClient(app)
    finally:
        app.dependency_overrides.clear()


def _auth_header(user: User, *, issued_at: dt.datetime | None = None) -> dict[str, str]:
    data: dict = {"sub": str(user.id), "role": user.role}
    if issued_at is not None:
        data["iat"] = issued_at
    token = create_access_token(data=data)
    return {"Authorization": f"Bearer {token}"}


def _make_password_user(
    db_session,
    *,
    email: str = "student@university.edu",
    password: str = "OldPassword123!",
    name: str = "Priya Sharma",
) -> User:
    user = User(
        email=email,
        password_hash=get_password_hash(password),
        name=name,
        role="student",
        is_active=True,
        is_verified=True,
        login_method="password",
    )
    db_session.add(user)
    db_session.commit()
    db_session.refresh(user)
    return user


def _make_oauth_user(
    db_session,
    *,
    email: str = "oauth.student@university.edu",
    subject: str = "google-sub-12345",
    name: str = "OAuth Student",
) -> User:
    user = User(
        email=email,
        password_hash=OAUTH_PASSWORD_SENTINEL,
        name=name,
        role="student",
        is_active=True,
        is_verified=True,
        login_method="google",
        login_subject=subject,
    )
    db_session.add(user)
    db_session.commit()
    db_session.refresh(user)
    return user


def test_password_user_email_change_end_to_end_preserves_records_and_revokes_tokens(
    client, db_session
):
    user = _make_password_user(db_session)
    # Attach linked records (Applicant, Upload, CreditAccount, JobApplication)
    applicant = Applicant(
        user_id=user.id,
        applicant_id="app_00000000000000000000000000000001",
        display_name="Priya Sharma",
    )
    db_session.add(applicant)
    db_session.flush()
    upload = Upload(
        applicant_id=applicant.id,
        file_name="resume.pdf",
        storage_path="/tmp/resume.pdf",
        file_type="resume",
        is_primary=True,
    )
    credit = CreditAccount(
        applicant_id=applicant.id,
        current_credits=50,
        next_refill_at=utcnow() + dt.timedelta(days=7),
    )
    employer_user = User(
        email="hr@acme.test",
        password_hash=get_password_hash("EmployerPass123!"),
        name="Acme HR",
        role="employer",
        is_active=True,
        is_verified=True,
    )
    db_session.add(employer_user)
    db_session.flush()
    employer = Employer(user_id=employer_user.id, company_name="Acme", is_verified=True)
    db_session.add(employer)
    db_session.flush()
    job = Job(employer_id=employer.id, title="Software Engineer", status="approved")
    db_session.add_all([upload, credit, job])
    db_session.flush()
    application = JobApplication(
        applicant_id=applicant.id,
        job_id=job.id,
        status="applied",
    )
    db_session.add(application)
    db_session.commit()
    applicant_pk = applicant.id

    old_headers = _auth_header(user, issued_at=dt.datetime.now(dt.UTC) - dt.timedelta(seconds=5))

    sent_codes: list[dict] = []
    sent_notices: list[dict] = []

    with (
        patch(
            "app.email_verification.send_email_change_code_email",
            side_effect=lambda **kw: sent_codes.append(kw) or True,
        ),
        patch(
            "app.email_verification.send_email_change_notice_email",
            side_effect=lambda **kw: sent_notices.append(kw) or True,
        ),
    ):
        resp = client.post(
            "/api/auth/email-change/request",
            json={
                "new_email": "Priya.Sharma@Gmail.com",
                "current_password": "OldPassword123!",
            },
            headers=old_headers,
        )

    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "success"
    assert "eligible" in body["message"].lower()
    assert body["pending_email"] == "priya.sharma@gmail.com"
    assert body["expires_in_minutes"] == 15
    assert "verification_email_sent" not in body
    assert "notice_email_sent" not in body

    # Both emails sent: 6-digit code to new address, security notice to old address.
    assert len(sent_codes) == 1
    assert sent_codes[0]["to_email"] == "priya.sharma@gmail.com"
    assert len(sent_codes[0]["code"]) == 6
    assert sent_codes[0]["code"].isdigit()
    assert len(sent_notices) == 1
    assert sent_notices[0]["to_email"] == "student@university.edu"
    assert sent_notices[0]["new_email"] == "priya.sharma@gmail.com"

    # Active email must stay unchanged before confirmation; /api/auth/me exposes pending_email.
    me_resp = client.get("/api/auth/me", headers=old_headers)
    assert me_resp.status_code == 200
    assert me_resp.json()["email"] == "student@university.edu"
    assert me_resp.json()["pending_email"] == "priya.sharma@gmail.com"

    # Confirm with the 6-digit code.
    confirm_resp = client.post(
        "/api/auth/email-change/confirm",
        json={"code": sent_codes[0]["code"]},
        headers=old_headers,
    )
    assert confirm_resp.status_code == 200
    assert confirm_resp.json()["email"] == "priya.sharma@gmail.com"

    # Existing JWT must now be revoked.
    revoked_resp = client.get("/api/auth/me", headers=old_headers)
    assert revoked_resp.status_code == 401

    # User can sign in with the new email and retains all linked records.
    login_resp = client.post(
        "/api/auth/login",
        data={"username": "priya.sharma@gmail.com", "password": "OldPassword123!"},
    )
    assert login_resp.status_code == 200
    assert login_resp.json()["user"]["email"] == "priya.sharma@gmail.com"

    # Old email no longer logs in.
    old_login = client.post(
        "/api/auth/login",
        data={"username": "student@university.edu", "password": "OldPassword123!"},
    )
    assert old_login.status_code == 401

    # Linked records remain intact.
    db_session.expire_all()
    refreshed_user = db_session.scalars(select(User).where(User.id == user.id)).first()
    assert refreshed_user.email == "priya.sharma@gmail.com"
    assert refreshed_user.pending_email is None
    assert refreshed_user.pending_email_token is None
    assert (
        db_session.scalars(select(Applicant).where(Applicant.user_id == user.id)).first()
        is not None
    )
    assert (
        db_session.scalars(select(CreditAccount).where(CreditAccount.applicant_id == applicant_pk))
        .first()
        .current_credits
        == 50
    )
    assert (
        db_session.scalars(select(Upload).where(Upload.applicant_id == applicant_pk)).first()
        is not None
    )
    assert (
        db_session.scalars(
            select(JobApplication).where(JobApplication.applicant_id == applicant_pk)
        ).first()
        is not None
    )


def test_oauth_only_account_cannot_start_email_change(client, db_session):
    user = _make_oauth_user(db_session)
    headers = _auth_header(user, issued_at=dt.datetime.now(dt.UTC) - dt.timedelta(seconds=5))

    with (
        patch("app.email_verification.send_email_change_code_email") as code_sender,
        patch("app.email_verification.send_email_change_notice_email") as notice_sender,
    ):
        resp = client.post(
            "/api/auth/email-change/request",
            json={"new_email": "personal@gmail.com"},
            headers=headers,
        )
    assert resp.status_code == 400
    assert "not available" in resp.json()["detail"].lower()
    code_sender.assert_not_called()
    notice_sender.assert_not_called()

    db_session.expire_all()
    refreshed = db_session.scalars(select(User).where(User.id == user.id)).first()
    assert refreshed.email == "oauth.student@university.edu"
    assert refreshed.pending_email is None
    assert refreshed.pending_email_token is None


def test_non_ascii_confirmation_code_rejected_without_500(client, db_session):
    user = _make_password_user(db_session)
    headers = _auth_header(user)
    sent_codes: list[dict] = []
    with (
        patch(
            "app.email_verification.send_email_change_code_email",
            side_effect=lambda **kw: sent_codes.append(kw) or True,
        ),
        patch("app.email_verification.send_email_change_notice_email", return_value=True),
    ):
        req = client.post(
            "/api/auth/email-change/request",
            json={"new_email": "next@gmail.com", "current_password": "OldPassword123!"},
            headers=headers,
        )
    assert req.status_code == 200
    resp = client.post(
        "/api/auth/email-change/confirm",
        json={"code": "\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9"},
        headers=headers,
    )
    assert resp.status_code == 400
    assert "invalid or expired" in resp.json()["detail"].lower()


def test_failed_code_send_does_not_consume_hourly_cap(client, db_session):
    user = _make_password_user(db_session)
    headers = _auth_header(user)
    with (
        patch("app.email_verification.send_email_change_code_email", return_value=False),
        patch("app.email_verification.send_email_change_notice_email", return_value=False),
    ):
        first = client.post(
            "/api/auth/email-change/request",
            json={"new_email": "one@gmail.com", "current_password": "OldPassword123!"},
            headers=headers,
        )
    assert first.status_code == 200
    assert "verification_email_sent" not in first.json()
    assert "notice_email_sent" not in first.json()

    with (
        patch(
            "app.email_verification.send_email_change_code_email", return_value=True
        ) as code_sender,
        patch("app.email_verification.send_email_change_notice_email", return_value=True),
    ):
        for idx in range(3):
            res = client.post(
                "/api/auth/email-change/request",
                json={"new_email": f"next{idx}@gmail.com", "current_password": "OldPassword123!"},
                headers=headers,
            )
            assert res.status_code == 200
    assert code_sender.call_count == 3


def test_google_signin_subject_still_resolves_account_after_email_is_unchanged(client, db_session):
    user = _make_oauth_user(db_session)
    resolved = _resolve_oauth_user(
        db_session,
        email="oauth.student@university.edu",
        subject="google-sub-12345",
        name="OAuth Student",
        role="student",
        provider="google",
    )
    assert resolved.id == user.id
    assert resolved.email == "oauth.student@university.edu"
    assert resolved.login_subject == "google-sub-12345"


def test_request_for_taken_email_returns_uniform_200_and_inert_pending_email(client, db_session):
    user = _make_password_user(db_session, email="alice@university.edu")
    other = _make_oauth_user(db_session, email="bob@gmail.com", subject="google-sub-bob")
    headers = _auth_header(user)

    with (
        patch("app.email_verification.send_email_change_code_email") as code_sender,
        patch(
            "app.email_verification.send_email_change_notice_email", return_value=True
        ) as notice_sender,
    ):
        resp = client.post(
            "/api/auth/email-change/request",
            json={"new_email": "bob@gmail.com", "current_password": "OldPassword123!"},
            headers=headers,
        )
        assert resp.status_code == 200
        body = resp.json()
        assert body["status"] == "success"
        assert "eligible" in body["message"].lower()
        assert body["pending_email"] == "bob@gmail.com"
        assert body["expires_in_minutes"] == 15
        assert "verification_email_sent" not in body
        assert "notice_email_sent" not in body
        code_sender.assert_not_called()
        # The conflict path sends the same security notice to the current inbox
        # as an ordinary request, so it is not a collision oracle.
        notice_sender.assert_called_once_with(
            to_email="alice@university.edu",
            new_email="bob@gmail.com",
            user_name=user.name or "User",
        )

        # /api/auth/me reflects the inert pending_email uniformly without storing a valid token.
        me_resp = client.get("/api/auth/me", headers=headers)
        assert me_resp.status_code == 200
        assert me_resp.json()["email"] == "alice@university.edu"
        assert me_resp.json()["pending_email"] == "bob@gmail.com"

        db_session.expire_all()
        refreshed_alice = db_session.scalars(select(User).where(User.id == user.id)).first()
        refreshed_bob = db_session.scalars(select(User).where(User.id == other.id)).first()
        assert refreshed_alice.pending_email == "bob@gmail.com"
        assert refreshed_alice.pending_email_token is None
        assert refreshed_alice.pending_email_created_at is None
        assert refreshed_bob.email == "bob@gmail.com"

        # Confirming an inert pending_email fails with the generic invalid code error.
        confirm_resp = client.post(
            "/api/auth/email-change/confirm",
            json={"code": "123456"},
            headers=headers,
        )
        assert confirm_resp.status_code == 400
        assert "invalid or expired" in confirm_resp.json()["detail"].lower()

        # Resending against a colliding pending_email returns the same uniform 200 (2nd/hr)
        # without sending any mail (every send path charges the same throttle slots).
        notice_calls_before_resend = notice_sender.call_count
        resend_resp = client.post("/api/auth/email-change/resend", headers=headers)
        assert resend_resp.status_code == 200
        assert resend_resp.json() == body
        code_sender.assert_not_called()
        assert notice_sender.call_count == notice_calls_before_resend

        # 3rd request within the hour still returns uniform 200.
        third_resp = client.post(
            "/api/auth/email-change/request",
            json={"new_email": "bob@gmail.com", "current_password": "OldPassword123!"},
            headers=headers,
        )
        assert third_resp.status_code == 200
        assert third_resp.json() == body
        code_sender.assert_not_called()
        assert notice_sender.call_count == notice_calls_before_resend + 1

        # 4th request within the hour hits the per-user hourly cap (3/hr).
        fourth_resp = client.post(
            "/api/auth/email-change/request",
            json={"new_email": "bob@gmail.com", "current_password": "OldPassword123!"},
            headers=headers,
        )
        assert fourth_resp.status_code == 429
        code_sender.assert_not_called()
        assert notice_sender.call_count == notice_calls_before_resend + 1


def test_collision_charges_both_user_and_email_hourly_throttle_keys(client, db_session):
    """A taken address must consume the shared per-email bucket symmetrically.

    If collision handling only charged the requesting user's bucket, a second
    account probing the same taken address would get three fresh attempts and
    could distinguish it from a free address by response timing/status.
    """
    taken = "taken-bucket@gmail.com"
    _make_password_user(db_session, email=taken)
    alice = _make_password_user(db_session, email="alice-bucket@university.edu")
    bob = _make_password_user(db_session, email="bob-bucket@university.edu")
    alice_headers = _auth_header(alice)
    bob_headers = _auth_header(bob)

    with (
        patch("app.email_verification.send_email_change_code_email") as code_sender,
        patch("app.email_verification.send_email_change_notice_email", return_value=True),
    ):
        first = client.post(
            "/api/auth/email-change/request",
            json={"new_email": taken, "current_password": "OldPassword123!"},
            headers=alice_headers,
        )
        assert first.status_code == 200

        second = client.post(
            "/api/auth/email-change/request",
            json={"new_email": taken, "current_password": "OldPassword123!"},
            headers=bob_headers,
        )
        assert second.status_code == 200

        third = client.post(
            "/api/auth/email-change/request",
            json={"new_email": taken, "current_password": "OldPassword123!"},
            headers=bob_headers,
        )
        assert third.status_code == 200

        # The per-email bucket now has three charges across two accounts.
        fourth = client.post(
            "/api/auth/email-change/request",
            json={"new_email": taken, "current_password": "OldPassword123!"},
            headers=bob_headers,
        )
        assert fourth.status_code == 429
        code_sender.assert_not_called()


def test_collision_request_sends_same_security_notice_and_shape_as_ordinary_request(
    client, db_session
):
    free_user = _make_password_user(db_session, email="free-owner@university.edu")
    taken_user = _make_password_user(db_session, email="taken-owner@university.edu")
    _make_password_user(db_session, email="already-taken@gmail.com")
    free_notices: list[dict] = []
    taken_notices: list[dict] = []
    # Build both bearer headers before either request commits and expires the
    # fixture session's attributes.
    free_headers = _auth_header(free_user)
    taken_headers = _auth_header(taken_user)

    with patch("app.email_verification.send_email_change_notice_email", return_value=True):
        with patch(
            "app.email_verification.send_email_change_notice_email",
            side_effect=lambda **kw: free_notices.append(kw) or True,
        ):
            free_resp = client.post(
                "/api/auth/email-change/request",
                json={"new_email": "free-target@gmail.com", "current_password": "OldPassword123!"},
                headers=free_headers,
            )
        with patch(
            "app.email_verification.send_email_change_notice_email",
            side_effect=lambda **kw: taken_notices.append(kw) or True,
        ):
            taken_resp = client.post(
                "/api/auth/email-change/request",
                json={
                    "new_email": "already-taken@gmail.com",
                    "current_password": "OldPassword123!",
                },
                headers=taken_headers,
            )

    assert free_resp.status_code == 200
    assert taken_resp.status_code == 200
    free_body = free_resp.json()
    taken_body = taken_resp.json()
    assert set(free_body) == set(taken_body)
    assert free_body["status"] == taken_body["status"]
    assert free_body["message"] == taken_body["message"]
    assert free_body["expires_in_minutes"] == taken_body["expires_in_minutes"]
    assert len(free_notices) == 1
    assert len(taken_notices) == 1
    assert free_notices[0]["to_email"] == "free-owner@university.edu"
    assert taken_notices[0]["to_email"] == "taken-owner@university.edu"
    assert set(free_notices[0]) == set(taken_notices[0])


def test_confirm_email_change_still_blocks_race_collision(client, db_session):
    user = _make_password_user(db_session, email="alice@university.edu")
    headers = _auth_header(user)
    sent_codes: list[dict] = []

    with (
        patch(
            "app.email_verification.send_email_change_code_email",
            side_effect=lambda **kw: sent_codes.append(kw) or True,
        ),
        patch("app.email_verification.send_email_change_notice_email", return_value=True),
    ):
        req = client.post(
            "/api/auth/email-change/request",
            json={"new_email": "race@gmail.com", "current_password": "OldPassword123!"},
            headers=headers,
        )
    assert req.status_code == 200
    assert len(sent_codes) == 1

    # Another user registers the email before confirmation completes.
    _make_password_user(db_session, email="race@gmail.com")

    confirm = client.post(
        "/api/auth/email-change/confirm",
        json={"code": sent_codes[0]["code"]},
        headers=headers,
    )
    assert confirm.status_code == 400
    assert "unable to use that email" in confirm.json()["detail"].lower()

    db_session.expire_all()
    refreshed = db_session.scalars(select(User).where(User.id == user.id)).first()
    assert refreshed.email == "alice@university.edu"
    assert refreshed.pending_email is None


def test_invalid_expired_and_five_attempt_lockout_keep_original_email(client, db_session):
    user = _make_password_user(db_session)
    headers = _auth_header(user)

    sent_codes: list[dict] = []
    with (
        patch(
            "app.email_verification.send_email_change_code_email",
            side_effect=lambda **kw: sent_codes.append(kw) or True,
        ),
        patch("app.email_verification.send_email_change_notice_email", return_value=True),
    ):
        req = client.post(
            "/api/auth/email-change/request",
            json={"new_email": "next@gmail.com", "current_password": "OldPassword123!"},
            headers=headers,
        )
    assert req.status_code == 200
    valid_code = sent_codes[0]["code"]

    # Expired code is rejected.
    db_user = db_session.scalars(select(User).where(User.id == user.id)).first()
    db_user.pending_email_created_at = utcnow() - dt.timedelta(minutes=16)
    db_session.commit()
    expired_resp = client.post(
        "/api/auth/email-change/confirm",
        json={"code": valid_code},
        headers=headers,
    )
    assert expired_resp.status_code == 400
    assert "invalid or expired" in expired_resp.json()["detail"].lower()

    # Reset timestamp and fail 4 more times (total 5 attempts -> lockout).
    db_user = db_session.scalars(select(User).where(User.id == user.id)).first()
    db_user.pending_email_created_at = utcnow()
    db_session.commit()
    for _ in range(3):
        bad = client.post(
            "/api/auth/email-change/confirm",
            json={"code": "000000"},
            headers=headers,
        )
        assert bad.status_code == 400

    fifth = client.post(
        "/api/auth/email-change/confirm",
        json={"code": "000000"},
        headers=headers,
    )
    assert fifth.status_code == 429

    # Even the previously valid code is now rejected because lockout invalidated it.
    after_lockout = client.post(
        "/api/auth/email-change/confirm",
        json={"code": valid_code},
        headers=headers,
    )
    assert after_lockout.status_code == 429

    db_session.expire_all()
    refreshed = db_session.scalars(select(User).where(User.id == user.id)).first()
    assert refreshed.email == "student@university.edu"
    assert refreshed.pending_email_token is None


def test_cancel_and_resend_and_hourly_send_limits(client, db_session):
    user = _make_password_user(db_session)
    headers = _auth_header(user)

    sent_codes: list[dict] = []
    with (
        patch(
            "app.email_verification.send_email_change_code_email",
            side_effect=lambda **kw: sent_codes.append(kw) or True,
        ),
        patch("app.email_verification.send_email_change_notice_email", return_value=True),
    ):
        # 1st send
        r1 = client.post(
            "/api/auth/email-change/request",
            json={"new_email": "first@gmail.com", "current_password": "OldPassword123!"},
            headers=headers,
        )
        assert r1.status_code == 200

        # 2nd send via resend
        r2 = client.post("/api/auth/email-change/resend", headers=headers)
        assert r2.status_code == 200

        # Cancel clears pending_email immediately
        cancel = client.delete("/api/auth/email-change", headers=headers)
        assert cancel.status_code == 200
        me = client.get("/api/auth/me", headers=headers)
        assert me.json()["pending_email"] is None
        assert me.json()["email"] == "student@university.edu"

        # 3rd send
        r3 = client.post(
            "/api/auth/email-change/request",
            json={"new_email": "second@gmail.com", "current_password": "OldPassword123!"},
            headers=headers,
        )
        assert r3.status_code == 200

        # 4th send in the same hour hits per-user hourly limit (3/hr)
        r4 = client.post(
            "/api/auth/email-change/request",
            json={"new_email": "third@gmail.com", "current_password": "OldPassword123!"},
            headers=headers,
        )
        assert r4.status_code == 429


def test_post_change_password_reset_and_deletion_cancel_email_deliver_to_new_email(
    client, db_session
):
    user = _make_password_user(db_session)
    old_headers = _auth_header(user, issued_at=dt.datetime.now(dt.UTC) - dt.timedelta(seconds=5))

    sent_codes: list[dict] = []
    with (
        patch(
            "app.email_verification.send_email_change_code_email",
            side_effect=lambda **kw: sent_codes.append(kw) or True,
        ),
        patch("app.email_verification.send_email_change_notice_email", return_value=True),
    ):
        assert (
            client.post(
                "/api/auth/email-change/request",
                json={"new_email": "alumni@gmail.com", "current_password": "OldPassword123!"},
                headers=old_headers,
            ).status_code
            == 200
        )

    assert (
        client.post(
            "/api/auth/email-change/confirm",
            json={"code": sent_codes[0]["code"]},
            headers=old_headers,
        ).status_code
        == 200
    )

    # Password reset now delivers to alumni@gmail.com.
    reset_calls: list[dict] = []
    with patch(
        "app.email_verification.send_password_reset_code_email",
        side_effect=lambda **kw: reset_calls.append(kw) or True,
    ):
        reset_resp = client.post("/api/auth/forgot-password", json={"email": "alumni@gmail.com"})
    assert reset_resp.status_code == 200
    assert len(reset_calls) == 1
    assert reset_calls[0]["to_email"] == "alumni@gmail.com"

    # Backdate password_changed_at by 2 seconds so the re-login JWT issued in
    # the same wall-second of this fast test is strictly newer than the change.
    db_user = db_session.scalars(select(User).where(User.id == user.id)).first()
    db_user.password_changed_at = utcnow() - dt.timedelta(seconds=2)
    db_session.commit()

    # Re-login with new email and schedule deletion -> cancellation link goes to alumni@gmail.com.
    login_resp = client.post(
        "/api/auth/login",
        data={"username": "alumni@gmail.com", "password": "OldPassword123!"},
    )
    assert login_resp.status_code == 200
    new_headers = {"Authorization": f"Bearer {login_resp.json()['access_token']}"}

    deletion_calls: list[dict] = []
    with patch(
        "app.email_verification.send_account_deletion_scheduled_email",
        side_effect=lambda **kw: deletion_calls.append(kw) or True,
    ):
        del_resp = client.request(
            "DELETE",
            "/api/auth/account",
            json={"password": "OldPassword123!"},
            headers=new_headers,
        )
    assert del_resp.status_code == 200
    assert len(deletion_calls) == 1
    assert deletion_calls[0]["to_email"] == "alumni@gmail.com"


def test_resend_email_collision_returns_uniform_200_and_clears_pending_token(client, db_session):
    user = _make_password_user(db_session, email="alice@university.edu")
    headers = _auth_header(user)

    with (
        patch("app.email_verification.send_email_change_code_email", return_value=True),
        patch("app.email_verification.send_email_change_notice_email", return_value=True),
    ):
        req = client.post(
            "/api/auth/email-change/request",
            json={"new_email": "taken@gmail.com", "current_password": "OldPassword123!"},
            headers=headers,
        )
    assert req.status_code == 200
    request_body = req.json()

    # Another user claims the pending email before resend.
    _make_password_user(db_session, email="taken@gmail.com")

    with (
        patch("app.email_verification.send_email_change_code_email") as code_sender,
        patch("app.email_verification.send_email_change_notice_email") as notice_sender,
    ):
        resend = client.post("/api/auth/email-change/resend", headers=headers)

    assert resend.status_code == 200
    assert resend.json() == request_body
    code_sender.assert_not_called()
    notice_sender.assert_not_called()

    db_session.expire_all()
    refreshed = db_session.scalars(select(User).where(User.id == user.id)).first()
    assert refreshed.email == "alice@university.edu"
    # pending_email stays populated (uniform inert state); confirmation can no
    # longer succeed because the token and timestamp were cleared.
    assert refreshed.pending_email == "taken@gmail.com"
    assert refreshed.pending_email_token is None
    assert refreshed.pending_email_created_at is None

    confirm = client.post(
        "/api/auth/email-change/confirm",
        json={"code": "123456"},
        headers=headers,
    )
    assert confirm.status_code == 400
    assert "invalid or expired" in confirm.json()["detail"].lower()


def test_confirm_email_collision_clears_pending_fields(client, db_session):
    user = _make_password_user(db_session, email="alice@university.edu")
    headers = _auth_header(user)

    sent_codes: list[dict] = []
    with (
        patch(
            "app.email_verification.send_email_change_code_email",
            side_effect=lambda **kw: sent_codes.append(kw) or True,
        ),
        patch("app.email_verification.send_email_change_notice_email", return_value=True),
    ):
        req = client.post(
            "/api/auth/email-change/request",
            json={"new_email": "claimed@gmail.com", "current_password": "OldPassword123!"},
            headers=headers,
        )
    assert req.status_code == 200

    # Another user claims the pending email before confirmation.
    _make_password_user(db_session, email="claimed@gmail.com")

    confirm = client.post(
        "/api/auth/email-change/confirm",
        json={"code": sent_codes[0]["code"]},
        headers=headers,
    )
    assert confirm.status_code == 400
    assert "unable to use that email" in confirm.json()["detail"].lower()

    db_session.expire_all()
    refreshed = db_session.scalars(select(User).where(User.id == user.id)).first()
    assert refreshed.email == "alice@university.edu"
    assert refreshed.pending_email is None
    assert refreshed.pending_email_token is None
    assert refreshed.pending_email_created_at is None


def test_resend_enforces_hourly_send_limit(client, db_session):
    user = _make_password_user(db_session)
    headers = _auth_header(user)

    with (
        patch(
            "app.email_verification.send_email_change_code_email", return_value=True
        ) as code_sender,
        patch("app.email_verification.send_email_change_notice_email", return_value=True),
    ):
        # 1st send via request
        r1 = client.post(
            "/api/auth/email-change/request",
            json={"new_email": "capped@gmail.com", "current_password": "OldPassword123!"},
            headers=headers,
        )
        assert r1.status_code == 200

        # 2nd and 3rd sends via resend
        r2 = client.post("/api/auth/email-change/resend", headers=headers)
        assert r2.status_code == 200
        r3 = client.post("/api/auth/email-change/resend", headers=headers)
        assert r3.status_code == 200

        # 4th send via resend hits the hourly send limit (3/hr)
        r4 = client.post("/api/auth/email-change/resend", headers=headers)
        assert r4.status_code == 429
        assert "too many email change requests" in r4.json()["detail"].lower()
        assert code_sender.call_count == 3


def test_failed_resend_does_not_consume_hourly_cap(client, db_session):
    user = _make_password_user(db_session)
    headers = _auth_header(user)

    with (
        patch("app.email_verification.send_email_change_code_email", return_value=True),
        patch("app.email_verification.send_email_change_notice_email", return_value=True),
    ):
        # 1st successful send via request
        r1 = client.post(
            "/api/auth/email-change/request",
            json={"new_email": "retry@gmail.com", "current_password": "OldPassword123!"},
            headers=headers,
        )
        assert r1.status_code == 200

    # Failed resend delivery should not increment hourly send counters.
    with patch("app.email_verification.send_email_change_code_email", return_value=False):
        failed = client.post("/api/auth/email-change/resend", headers=headers)
    assert failed.status_code == 200
    assert failed.json()["status"] == "success"
    assert "eligible" in failed.json()["message"].lower()
    assert "verification_email_sent" not in failed.json()

    # Two more successful resends should still fit within the 3/hr cap.
    with patch("app.email_verification.send_email_change_code_email", return_value=True):
        r2 = client.post("/api/auth/email-change/resend", headers=headers)
        assert r2.status_code == 200
        assert "verification_email_sent" not in r2.json()

        r3 = client.post("/api/auth/email-change/resend", headers=headers)
        assert r3.status_code == 200
        assert "verification_email_sent" not in r3.json()

        # Only after 3 successful deliveries should the next resend be throttled.
        r4 = client.post("/api/auth/email-change/resend", headers=headers)
        assert r4.status_code == 429
