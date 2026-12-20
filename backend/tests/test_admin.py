"""Admin backend v1 tests.

Covers: registration lockdown (student-only), admin seeding idempotency,
admin-guard matrix (student 403 / admin 200), audit-log filters/ordering/total,
deactivate/reactivate flow, job approve/reject from pending, credit adjust +
transaction list, audit rows.
"""

import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event, func, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.auth import get_current_user
from app.core.time import utcnow
from app.db import (
    Applicant,
    AuditLog,
    Base,
    CreditAccount,
    CreditTransaction,
    Employer,
    Job,
    SystemConfiguration,
    User,
)
from app.main import app, get_db

engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)

STUDENT_ID = 501
ADMIN_ID = 502


def _seed_base(db):
    db.add_all(
        [
            User(
                id=STUDENT_ID,
                email="student@example.com",
                password_hash="fakehash",
                role="student",
                name="Student User",
                is_active=True,
                is_verified=True,
            ),
            User(
                id=ADMIN_ID,
                email="admin@example.com",
                password_hash="fakehash",
                role="admin",
                name="Admin User",
                is_active=True,
                is_verified=True,
            ),
        ]
    )
    db.flush()
    applicant = Applicant(
        user_id=STUDENT_ID, applicant_id="app_admintest", display_name="Student User"
    )
    db.add(applicant)
    db.flush()
    import datetime as _dt

    db.add(
        CreditAccount(
            applicant_id=applicant.id,
            current_credits=60,
            total_earned=60,
            total_spent=0,
            next_refill_at=utcnow() + _dt.timedelta(days=7),
        )
    )
    employer = Employer(user_id=None, company_name="Acme Corp")
    db.add(employer)
    db.flush()
    job_approve = Job(employer_id=employer.id, title="Approve Me", status="pending")
    job_reject = Job(employer_id=employer.id, title="Reject Me", status="pending")
    db.add_all([job_approve, job_reject])
    db.flush()
    db.add(
        SystemConfiguration(key="test_key", value={"v": 1}, description="test", category="general")
    )
    db.commit()
    return {
        "applicant_id": applicant.id,
        "employer_id": employer.id,
        "job_approve_id": job_approve.id,
        "job_reject_id": job_reject.id,
    }


@pytest.fixture(name="db_session")
def fixture_db_session():
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()
    try:
        ids = _seed_base(db)
        yield {"db": db, **ids}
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
    try:
        from app.api_deps import get_db as interview_get_db

        app.dependency_overrides[interview_get_db] = _override_get_db(db_session)
    except Exception:
        pass
    yield TestClient(app)
    app.dependency_overrides.clear()


@pytest.fixture(name="auth_client")
def fixture_auth_client(db_session):
    state = {"user_id": STUDENT_ID}

    def override_user():
        return db_session["db"].scalars(select(User).where(User.id == state["user_id"])).first()

    app.dependency_overrides[get_db] = _override_get_db(db_session)
    try:
        from app.api_deps import get_db as interview_get_db

        app.dependency_overrides[interview_get_db] = _override_get_db(db_session)
    except Exception:
        pass
    app.dependency_overrides[get_current_user] = override_user
    client = TestClient(app)
    client.current_user_state = state  # type: ignore[attr-defined]
    yield client
    app.dependency_overrides.clear()


def login_as(client, user_id):
    client.current_user_state["user_id"] = user_id  # type: ignore[attr-defined]


# ------------------------------------------------------------------
# Registration lockdown
# ------------------------------------------------------------------


def test_register_rejects_admin_role(anon_client):
    resp = anon_client.post(
        "/api/auth/register",
        json={
            "email": "newadmin@example.com",
            "password": "password123",
            "name": "New Admin",
            "role": "admin",
        },
    )
    assert resp.status_code == 403


def test_register_rejects_employer_role(anon_client):
    resp = anon_client.post(
        "/api/auth/register",
        json={
            "email": "newemployer@example.com",
            "password": "password123",
            "name": "New Employer",
            "role": "employer",
        },
    )
    assert resp.status_code == 403


def test_register_student_succeeds_without_employer_profile(anon_client, db_session):
    resp = anon_client.post(
        "/api/auth/register",
        json={
            "email": "freshstudent@example.com",
            "password": "password123",
            "name": "Fresh Student",
            "role": "student",
        },
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["email"] == "freshstudent@example.com"
    assert body["role"] == "student"
    db = db_session["db"]
    user = db.scalars(select(User).where(User.email == "freshstudent@example.com")).first()
    assert user is not None
    assert db.scalars(select(Employer).where(Employer.user_id == user.id)).first() is None


# ------------------------------------------------------------------
# Seed function
# ------------------------------------------------------------------


def test_seed_admin_creates_once_and_is_idempotent(db_session):
    from app.admin_seed import ensure_admin_user

    db = db_session["db"]
    created = ensure_admin_user(db, "seededonce@example.com", "fakepassword123")
    assert created is not None
    assert created.role == "admin"
    assert created.is_active is True
    assert created.is_verified is True

    again = ensure_admin_user(db, "seededonce@example.com", "fakepassword123")
    assert again.id == created.id
    assert (
        db.scalar(
            select(func.count()).select_from(User).where(User.email == "seededonce@example.com")
        )
        == 1
    )


def test_seed_admin_from_env_uses_settings(db_session, monkeypatch):
    from app.admin_seed import seed_admin_from_env
    from app.config import settings

    monkeypatch.setattr(settings, "ADMIN_EMAIL", "envseed@example.com")
    monkeypatch.setattr(settings, "ADMIN_PASSWORD", "envfakepassword123")
    first = seed_admin_from_env(db_session["db"])
    assert first is not None and first.email == "envseed@example.com"
    second = seed_admin_from_env(db_session["db"])
    assert second.id == first.id


# ------------------------------------------------------------------
# Guard matrix: student 403, admin 200
# ------------------------------------------------------------------

ADMIN_GET_ENDPOINTS = [
    "/api/admin/overview",
    "/api/admin/users",
    "/api/admin/jobs",
    "/api/admin/credits/transactions",
    "/api/admin/config",
    "/api/admin/audit-logs",
]


def test_student_forbidden_on_admin_gets_admin_allowed(auth_client):
    for path in ADMIN_GET_ENDPOINTS:
        login_as(auth_client, STUDENT_ID)
        assert auth_client.get(path).status_code == 403, path
        login_as(auth_client, ADMIN_ID)
        assert auth_client.get(path).status_code == 200, path


def test_student_forbidden_on_admin_writes(auth_client, db_session):
    login_as(auth_client, STUDENT_ID)
    assert (
        auth_client.patch(f"/api/admin/users/{STUDENT_ID}", json={"is_active": True}).status_code
        == 403
    )
    assert (
        auth_client.post(f"/api/admin/jobs/{db_session['job_approve_id']}/approve").status_code
        == 403
    )
    assert (
        auth_client.post(
            f"/api/admin/jobs/{db_session['job_reject_id']}/reject",
            json={"reason": "not a fit"},
        ).status_code
        == 403
    )
    assert (
        auth_client.post(
            "/api/admin/credits/adjust",
            json={
                "applicant_id": db_session["applicant_id"],
                "amount": 5,
                "reason": "student must not adjust credits here",
            },
        ).status_code
        == 403
    )


# ------------------------------------------------------------------
# Audit log listing: filters, newest-first order, total
# ------------------------------------------------------------------

# The guard-matrix loop above only proves the route answers 200 for an admin.
# These rows pin what it returns: the body's `total` is the filtered count (not
# the page size), `actor` filters on ``AuditLog.user_id``, `action` filters on
# the action name, and rows come back newest ``id`` first.

AUDIT_URL = "/api/admin/audit-logs"


def _seed_audit_rows(db, ids):
    """Three audit rows: two by the admin, one by the student.

    The student's row deliberately *targets* the admin, so a filter written on
    ``target_id`` instead of ``user_id`` selects the wrong set.
    """
    rows = [
        AuditLog(
            action="admin_job_approved",
            target_type="Job",
            target_id=ids["job_approve_id"],
            user_id=ADMIN_ID,
            details={"reason": "looks legitimate"},
        ),
        AuditLog(
            action="admin_user_active_update",
            target_type="User",
            target_id=ADMIN_ID,
            user_id=STUDENT_ID,
            details={"is_active": False},
        ),
        AuditLog(
            action="admin_credit_adjust",
            target_type="Applicant",
            target_id=ids["applicant_id"],
            user_id=ADMIN_ID,
            details={"amount": 15},
        ),
    ]
    db.add_all(rows)
    db.commit()
    for row in rows:
        db.refresh(row)
    return rows


def test_audit_logs_filter_by_action_returns_only_that_action(auth_client, db_session):
    rows = _seed_audit_rows(db_session["db"], db_session)
    login_as(auth_client, ADMIN_ID)

    resp = auth_client.get(f"{AUDIT_URL}?action=admin_job_approved")
    assert resp.status_code == 200
    body = resp.json()

    assert body["total"] == 1, "total must count the filtered rows, not the table"
    assert len(body["logs"]) == 1
    entry = body["logs"][0]
    assert entry["id"] == rows[0].id
    assert entry["action"] == "admin_job_approved"
    assert entry["user_id"] == ADMIN_ID
    assert entry["target_type"] == "Job"
    assert entry["target_id"] == db_session["job_approve_id"]
    assert entry["details"] == {"reason": "looks legitimate"}
    assert entry["created_at"] is not None


def test_audit_logs_filter_by_actor_uses_user_id(auth_client, db_session):
    _seed_audit_rows(db_session["db"], db_session)
    login_as(auth_client, ADMIN_ID)

    resp = auth_client.get(f"{AUDIT_URL}?actor={ADMIN_ID}")
    assert resp.status_code == 200
    body = resp.json()

    assert body["total"] == 2
    assert [entry["user_id"] for entry in body["logs"]] == [ADMIN_ID, ADMIN_ID]
    assert {entry["action"] for entry in body["logs"]} == {
        "admin_job_approved",
        "admin_credit_adjust",
    }, "the student's row targets the admin but is not the admin's"


def test_audit_logs_page_is_newest_first_and_total_is_not_the_page(auth_client, db_session):
    rows = _seed_audit_rows(db_session["db"], db_session)
    login_as(auth_client, ADMIN_ID)

    resp = auth_client.get(f"{AUDIT_URL}?limit=2")
    assert resp.status_code == 200
    body = resp.json()

    returned = [entry["id"] for entry in body["logs"]]
    assert returned == [rows[2].id, rows[1].id], (
        "newest id first: an unordered query or an ascending order returns "
        f"{[rows[0].id, rows[1].id]} here"
    )
    assert body["total"] == 3, "total counts every audit row, not just the page"


# ------------------------------------------------------------------
# User activate/deactivate flows
# ------------------------------------------------------------------


def test_deactivate_then_reactivate_user(auth_client, db_session):
    login_as(auth_client, ADMIN_ID)
    resp = auth_client.patch(f"/api/admin/users/{STUDENT_ID}", json={"is_active": False})
    assert resp.status_code == 200
    assert resp.json()["is_active"] is False

    resp = auth_client.patch(f"/api/admin/users/{STUDENT_ID}", json={"is_active": True})
    assert resp.status_code == 200
    assert resp.json()["is_active"] is True

    db = db_session["db"]
    rows = db.scalars(
        select(AuditLog).where(
            AuditLog.action == "admin_user_active_update", AuditLog.target_id == STUDENT_ID
        )
    ).all()
    assert len(rows) >= 2


def test_noop_status_update_writes_no_audit_entry(auth_client, db_session):
    """L6: patching is_active to its current value is not a change to audit."""
    login_as(auth_client, ADMIN_ID)
    db = db_session["db"]

    def audit_count():
        return db.scalar(
            select(func.count())
            .select_from(AuditLog)
            .where(AuditLog.action == "admin_user_active_update", AuditLog.target_id == STUDENT_ID)
        )

    before = audit_count()
    resp = auth_client.patch(f"/api/admin/users/{STUDENT_ID}", json={"is_active": True})
    assert resp.status_code == 200
    assert resp.json()["is_active"] is True
    assert audit_count() == before, "a true -> true patch must not claim an audit entry"

    # A real transition still writes exactly one entry.
    resp = auth_client.patch(f"/api/admin/users/{STUDENT_ID}", json={"is_active": False})
    assert resp.status_code == 200
    assert audit_count() == before + 1


def test_user_search_wildcards_are_literal_text(auth_client, db_session):
    """L7: '%' and '_' are data in a search box, not SQL LIKE wildcards."""
    db = db_session["db"]
    db.add_all(
        [
            User(
                id=601,
                email="pct%user@example.com",
                password_hash="fakehash",
                role="student",
                name="Percent User",
                is_active=True,
            ),
            User(
                id=602,
                email="under_score@example.com",
                password_hash="fakehash",
                role="student",
                name="Underscore User",
                is_active=True,
            ),
        ]
    )
    db.commit()
    login_as(auth_client, ADMIN_ID)

    pct = auth_client.get("/api/admin/users", params={"search": "%"})
    assert pct.status_code == 200
    assert [u["email"] for u in pct.json()["users"]] == ["pct%user@example.com"]
    assert pct.json()["total"] == 1, "a '%' search must not return every account"

    underscore = auth_client.get("/api/admin/users", params={"search": "_"})
    assert underscore.status_code == 200
    assert [u["email"] for u in underscore.json()["users"]] == ["under_score@example.com"]


def test_self_deactivation_rejected(auth_client):
    login_as(auth_client, ADMIN_ID)
    resp = auth_client.patch(f"/api/admin/users/{ADMIN_ID}", json={"is_active": False})
    assert resp.status_code == 400


def test_role_change_rejected(auth_client):
    login_as(auth_client, ADMIN_ID)
    resp = auth_client.patch(
        f"/api/admin/users/{STUDENT_ID}", json={"is_active": True, "role": "admin"}
    )
    assert resp.status_code == 422


# ------------------------------------------------------------------
# Job approve / reject flows
# ------------------------------------------------------------------


def test_job_approve_from_pending(auth_client, db_session):
    login_as(auth_client, ADMIN_ID)
    job_id = db_session["job_approve_id"]
    resp = auth_client.post(f"/api/admin/jobs/{job_id}/approve")
    assert resp.status_code == 200
    assert resp.json()["status"] == "approved"

    db = db_session["db"]
    db.expire_all()
    job = db.scalars(select(Job).where(Job.id == job_id)).first()
    assert job.status == "approved"
    assert job.reviewed_by == ADMIN_ID

    # Second transition from non-pending is a state conflict (409), not a bad request.
    again = auth_client.post(f"/api/admin/jobs/{job_id}/approve")
    assert again.status_code == 409
    assert again.json()["detail"] == "Job is not pending (current status: approved)"

    audit = db.scalars(
        select(AuditLog).where(
            AuditLog.action == "admin_job_approved", AuditLog.target_id == job_id
        )
    ).first()
    assert audit is not None


def test_job_reject_from_pending(auth_client, db_session):
    login_as(auth_client, ADMIN_ID)
    job_id = db_session["job_reject_id"]
    resp = auth_client.post(f"/api/admin/jobs/{job_id}/reject", json={"reason": "  no budget  "})
    assert resp.status_code == 200
    assert resp.json()["status"] == "rejected"

    db = db_session["db"]
    db.expire_all()
    job = db.scalars(select(Job).where(Job.id == job_id)).first()
    assert job.status == "rejected"
    assert job.rejection_reason == "no budget"

    audit = db.scalars(
        select(AuditLog).where(
            AuditLog.action == "admin_job_rejected", AuditLog.target_id == job_id
        )
    ).first()
    assert audit is not None
    assert audit.details["reason"] == "no budget"


def test_job_reject_trims_whitespace_and_enforces_max_length(auth_client, db_session):
    login_as(auth_client, ADMIN_ID)
    job_id = db_session["job_reject_id"]

    too_long = auth_client.post(f"/api/admin/jobs/{job_id}/reject", json={"reason": "x" * 501})
    assert too_long.status_code == 422

    blank = auth_client.post(f"/api/admin/jobs/{job_id}/reject", json={"reason": "   "})
    assert blank.status_code == 200

    db = db_session["db"]
    db.expire_all()
    job = db.scalars(select(Job).where(Job.id == job_id)).first()
    assert job.status == "rejected"
    assert job.rejection_reason is None


def test_job_detail_returns_full_fields_for_all_statuses(auth_client, db_session):
    import datetime as _dt

    db = db_session["db"]
    employer = Employer(
        user_id=None,
        company_name="Verified Labs",
        website="https://verifiedlabs.example.com",
        is_verified=True,
        location_city="Bangalore",
        location_state="Karnataka",
    )
    db.add(employer)
    db.flush()

    now = utcnow()
    statuses = ("pending", "approved", "rejected", "expired")
    created_jobs = {}
    for st in statuses:
        job = Job(
            employer_id=employer.id,
            title=f"{st.title()} Backend Engineer",
            description=f"Full description for {st} role.",
            location_city="Bangalore",
            location_state="Karnataka",
            work_type="hybrid",
            min_experience_years=3.0,
            min_cgpa=7.5,
            required_skills=[{"name": "Python", "level": "advanced"}, "FastAPI"],
            optional_skills=[{"name": "Redis"}],
            status=st,
            rejection_reason="Incomplete description" if st == "rejected" else None,
            reviewed_by=ADMIN_ID if st in ("approved", "rejected") else None,
            reviewed_at=now if st in ("approved", "rejected") else None,
            expires_at=now + _dt.timedelta(days=30),
        )
        db.add(job)
        db.flush()
        created_jobs[st] = job.id
    db.commit()

    # Student must receive 403
    login_as(auth_client, STUDENT_ID)
    forbidden = auth_client.get(f"/api/admin/jobs/{created_jobs['pending']}")
    assert forbidden.status_code == 403

    # Admin receives 200 for every status
    login_as(auth_client, ADMIN_ID)
    for st, jid in created_jobs.items():
        resp = auth_client.get(f"/api/admin/jobs/{jid}")
        assert resp.status_code == 200
        body = resp.json()
        job_data = body["job"]
        employer_data = body["employer"]

        assert job_data["id"] == jid
        assert job_data["title"] == f"{st.title()} Backend Engineer"
        assert job_data["description"] == f"Full description for {st} role."
        assert job_data["location_city"] == "Bangalore"
        assert job_data["location_state"] == "Karnataka"
        assert job_data["work_type"] == "hybrid"
        assert job_data["min_experience_years"] == 3.0
        assert job_data["min_cgpa"] == 7.5
        assert job_data["required_skills"] == [{"name": "Python", "level": "advanced"}, "FastAPI"]
        assert job_data["optional_skills"] == [{"name": "Redis"}]
        assert job_data["status"] == st
        assert job_data["created_at"] is not None
        assert job_data["expires_at"] is not None

        if st == "rejected":
            assert job_data["rejection_reason"] == "Incomplete description"
        else:
            assert job_data["rejection_reason"] is None

        if st in ("approved", "rejected"):
            assert job_data["reviewed_at"] is not None
            assert job_data["reviewed_by_email"] == "admin@example.com"
        else:
            assert job_data["reviewed_at"] is None
            assert job_data["reviewed_by_email"] is None

        assert employer_data == {
            "id": employer.id,
            "company_name": "Verified Labs",
            "website": "https://verifiedlabs.example.com",
            "is_verified": True,
            "location_city": "Bangalore",
            "location_state": "Karnataka",
        }

    # Unknown ID returns 404
    missing = auth_client.get("/api/admin/jobs/999999")
    assert missing.status_code == 404
    assert missing.json()["detail"] == "Job not found"


# ------------------------------------------------------------------
# Credit adjust flow
# ------------------------------------------------------------------


def test_credit_adjust_reflected_in_balance_and_transactions(auth_client, db_session):
    login_as(auth_client, ADMIN_ID)
    db = db_session["db"]
    applicant_id = db_session["applicant_id"]
    before = db.scalars(
        select(CreditAccount).where(CreditAccount.applicant_id == applicant_id)
    ).first()
    before_balance = before.current_credits

    resp = auth_client.post(
        "/api/admin/credits/adjust",
        json={
            "applicant_id": applicant_id,
            "amount": 15,
            "reason": "manual test adjustment reason",
        },
    )
    assert resp.status_code == 200
    assert resp.json()["current_credits"] == before_balance + 15

    tx_list = auth_client.get("/api/admin/credits/transactions?search=student@example.com")
    assert tx_list.status_code == 200
    transactions = tx_list.json()["transactions"]
    # The seeded student has no other ledger rows: the adjustment is the one row.
    assert len(transactions) == 1
    newest = transactions[0]  # newest first
    assert newest["amount"] == 15
    assert newest["balance_after"] == before_balance + 15
    assert newest["transaction_type"] == "bonus"
    assert newest["account_id"] == before.id

    audit = db.scalars(select(AuditLog).where(AuditLog.action == "admin_credit_adjust")).first()
    assert audit is not None

    # Negative adjustment that would overdraw must fail.
    resp = auth_client.post(
        "/api/admin/credits/adjust",
        json={
            "applicant_id": applicant_id,
            "amount": -1000,
            "reason": "overdraft attempt should be rejected",
        },
    )
    assert resp.status_code == 400


def test_first_grant_uses_applicant_id_resolved_from_user(auth_client, db_session):
    """L8: a user with no credit transaction still has a resolvable applicant.

    The admin list must expose that integer id so the drawer can grant a first
    balance instead of disabling itself at "Not resolved".
    """
    db = db_session["db"]
    db.add(
        User(
            id=603,
            email="firstgrant@example.com",
            password_hash="fakehash",
            role="student",
            name="First Grant",
            is_active=True,
        )
    )
    db.flush()
    applicant = Applicant(user_id=603, applicant_id="app_firstgrant", display_name="First Grant")
    db.add(applicant)
    db.commit()
    assert (
        db.scalar(
            select(func.count())
            .select_from(CreditTransaction)
            .join(CreditAccount, CreditTransaction.account_id == CreditAccount.id)
            .where(CreditAccount.applicant_id == applicant.id)
        )
        == 0
    ), "this user has no prior transaction to derive an applicant id from"

    login_as(auth_client, ADMIN_ID)
    listing = auth_client.get("/api/admin/users", params={"search": "firstgrant"})
    assert listing.status_code == 200
    row = listing.json()["users"][0]
    assert row["applicant_id"] == applicant.id, "list must expose the resolved integer id"

    grant = auth_client.post(
        "/api/admin/credits/adjust",
        json={
            "applicant_id": row["applicant_id"],
            "amount": 25,
            "reason": "first credit grant for new student",
        },
    )
    assert grant.status_code == 200, grant.text
    # get_or_create_account seeds the standard opening balance (60), then the
    # +25 adjustment lands on it — the first-ever grant is still possible.
    assert grant.json()["current_credits"] == 85


def test_negative_credit_adjustment_keeps_lifetime_earned(auth_client, db_session):
    """A deduction lowers the balance but must not shrink lifetime earned."""
    login_as(auth_client, ADMIN_ID)
    db = db_session["db"]
    applicant_id = db_session["applicant_id"]
    account = db.scalars(
        select(CreditAccount).where(CreditAccount.applicant_id == applicant_id)
    ).first()
    earned_before = account.total_earned
    spent_before = account.total_spent
    balance_before = account.current_credits

    resp = auth_client.post(
        "/api/admin/credits/adjust",
        json={
            "applicant_id": applicant_id,
            "amount": -10,
            "reason": "deduction regression check",
        },
    )
    assert resp.status_code == 200
    assert resp.json()["current_credits"] == balance_before - 10

    db.expire_all()
    account = db.scalars(
        select(CreditAccount).where(CreditAccount.applicant_id == applicant_id)
    ).first()
    assert account.current_credits == balance_before - 10
    assert account.total_earned == earned_before
    assert account.total_spent == spent_before + 10


# ------------------------------------------------------------------
# Downgrade books the removed credits as spend (C28)
# ------------------------------------------------------------------


def _premium_account(db_session, credits: int = 100) -> None:
    """Start from a balanced premium account so the 100 -> 60 cap loses exactly 40."""
    db = db_session["db"]
    account = db.scalars(
        select(CreditAccount).where(CreditAccount.applicant_id == db_session["applicant_id"])
    ).one()
    account.is_premium = True
    account.weekly_credit_limit = 300
    account.current_credits = credits
    account.total_earned = credits
    account.total_spent = 0
    db.commit()


def _downgraded_account(db_session) -> CreditAccount:
    db_session["db"].expire_all()
    return (
        db_session["db"]
        .scalars(
            select(CreditAccount).where(CreditAccount.applicant_id == db_session["applicant_id"])
        )
        .one()
    )


def test_downgrade_books_the_lost_credits_as_spend(auth_client, db_session, monkeypatch):
    """C28: the 100 -> 60 burn belongs in total_spent, so the account still balances."""
    from app.config import settings
    from app.routers.deps import rate_limiting_storage

    monkeypatch.setattr(settings, "ALLOW_DEMO_PLAN_SWITCHING", True)
    rate_limiting_storage.clear()
    login_as(auth_client, STUDENT_ID)
    db = db_session["db"]
    _premium_account(db_session)

    response = auth_client.post("/api/credits/downgrade")
    assert response.status_code == 200, response.text
    assert response.json()["current_credits"] == 60

    account = _downgraded_account(db_session)
    assert account.current_credits == 60
    assert account.total_spent == 40
    assert account.current_credits == account.total_earned - account.total_spent

    login_as(auth_client, ADMIN_ID)
    overview = auth_client.get("/api/admin/overview")
    assert overview.status_code == 200, overview.text
    totals = overview.json()["credit_totals"]
    assert totals["current_credits"] == 60
    assert totals["total_spent"] == 40, "admin spend must include the downgrade burn"


def test_a_second_downgrade_writes_zero_not_a_second_burn(auth_client, db_session, monkeypatch):
    from app.config import settings
    from app.routers.deps import rate_limiting_storage

    monkeypatch.setattr(settings, "ALLOW_DEMO_PLAN_SWITCHING", True)
    rate_limiting_storage.clear()
    login_as(auth_client, STUDENT_ID)
    db = db_session["db"]
    _premium_account(db_session)

    assert auth_client.post("/api/credits/downgrade").status_code == 200
    second = auth_client.post("/api/credits/downgrade")
    assert second.status_code == 200, second.text
    assert second.json()["current_credits"] == 60

    account = _downgraded_account(db_session)
    assert account.total_spent == 40, "the second downgrade must not burn 40 again"
    latest = db.scalars(
        select(CreditTransaction)
        .where(CreditTransaction.account_id == account.id)
        .order_by(CreditTransaction.id.desc())
    ).first()
    assert latest.transaction_type == "spend"
    assert latest.amount == 0
    assert latest.balance_after == 60


def test_admin_list_users_batches_applicant_lookup_queries(auth_client, db_session):
    """GET /api/admin/users must not run an N+1 applicant query per user."""
    db = db_session["db"]
    expected_applicants: dict[int, int | None] = {
        STUDENT_ID: db_session["applicant_id"],
        ADMIN_ID: None,
    }
    for i in range(20):
        uid = 1000 + i
        db.add(
            User(
                id=uid,
                email=f"batchuser{i:02d}@example.com",
                password_hash="fakehash",
                role="student",
                name=f"Batch User {i:02d}",
                is_active=True,
                is_verified=True,
            )
        )
    db.flush()
    for i in range(20):
        uid = 1000 + i
        if i % 4 == 0:
            expected_applicants[uid] = None
        else:
            app_row = Applicant(
                user_id=uid,
                applicant_id=f"app_batch_{i:02d}",
                display_name=f"Batch User {i:02d}",
            )
            db.add(app_row)
            db.flush()
            expected_applicants[uid] = app_row.id
    db.commit()

    # Preload the admin user so get_current_user does not add an auth SELECT
    # to the endpoint query count.
    admin_user = db.scalars(select(User).where(User.id == ADMIN_ID)).first()
    previous_override = app.dependency_overrides[get_current_user]
    app.dependency_overrides[get_current_user] = lambda: admin_user

    statements: list[str] = []

    def record_query(conn, cursor, statement, parameters, context, executemany):
        statements.append(statement)

    event.listen(engine, "before_cursor_execute", record_query)
    try:
        # 20-user page: count + users page + single batched applicants lookup <= 3 queries.
        statements.clear()
        resp = auth_client.get("/api/admin/users", params={"limit": 20})
        assert resp.status_code == 200
        body = resp.json()
        assert len(body["users"]) == 20
        assert len(statements) <= 3, f"expected <=3 queries, got {len(statements)}: {statements}"
        for row in body["users"]:
            assert row["applicant_id"] == expected_applicants[row["id"]]

        # Empty page: count + empty users page == 2 queries (skips applicants query).
        statements.clear()
        empty_resp = auth_client.get("/api/admin/users", params={"search": "no_such_user_xyz"})
        assert empty_resp.status_code == 200
        assert empty_resp.json() == {"users": [], "total": 0}
        assert len(statements) == 2, f"expected 2 queries, got {len(statements)}: {statements}"
    finally:
        event.remove(engine, "before_cursor_execute", record_query)
        app.dependency_overrides[get_current_user] = previous_override


# ------------------------------------------------------------------
# Scoped credit transactions & LIKE escaping
# ------------------------------------------------------------------


def test_credit_transactions_exact_applicant_and_user_filtering_avoids_email_collisions(
    auth_client, db_session
):
    """Exact applicant_id/user_id filtering prevents substring email collisions
    and returns live current_credits even when an account has zero transactions."""
    from datetime import UTC, datetime, timedelta

    db = db_session["db"]
    next_refill = datetime.now(UTC) + timedelta(days=7)

    ann = User(
        id=701,
        email="ann@example.com",
        password_hash="fakehash",
        role="student",
        name="Ann Park",
        is_active=True,
    )
    joann = User(
        id=702,
        email="joann@example.com",
        password_hash="fakehash",
        role="student",
        name="Joann Park",
        is_active=True,
    )
    db.add_all([ann, joann])
    db.flush()

    ann_applicant = Applicant(user_id=ann.id, applicant_id="app_ann_701", display_name="Ann Park")
    joann_applicant = Applicant(
        user_id=joann.id, applicant_id="app_joann_702", display_name="Joann Park"
    )
    db.add_all([ann_applicant, joann_applicant])
    db.flush()

    ann_account = CreditAccount(
        applicant_id=ann_applicant.id,
        current_credits=60,
        total_earned=60,
        total_spent=0,
        next_refill_at=next_refill,
    )
    joann_account = CreditAccount(
        applicant_id=joann_applicant.id,
        current_credits=45,
        total_earned=60,
        total_spent=15,
        next_refill_at=next_refill,
    )
    db.add_all([ann_account, joann_account])
    db.flush()

    db.add(
        CreditTransaction(
            account_id=joann_account.id,
            transaction_type="spend",
            amount=-15,
            balance_after=45,
            activity_type="learning_path_generation",
            description="Joann roadmap",
        )
    )
    db.commit()

    login_as(auth_client, ADMIN_ID)

    # Ann has 0 transactions and 60 live credits; Joann's transaction must never bleed in.
    by_applicant = auth_client.get(
        "/api/admin/credits/transactions", params={"applicant_id": ann_applicant.id}
    )
    assert by_applicant.status_code == 200
    body = by_applicant.json()
    assert body["transactions"] == []
    assert body["total"] == 0
    assert body["current_credits"] == 60

    by_user = auth_client.get("/api/admin/credits/transactions", params={"user_id": ann.id})
    assert by_user.status_code == 200
    body = by_user.json()
    assert body["transactions"] == []
    assert body["total"] == 0
    assert body["current_credits"] == 60

    # Joann's exact queries return only Joann's transaction and live balance.
    joann_by_applicant = auth_client.get(
        "/api/admin/credits/transactions", params={"applicant_id": joann_applicant.id}
    )
    assert joann_by_applicant.status_code == 200
    j_body = joann_by_applicant.json()
    assert j_body["total"] == 1
    assert j_body["transactions"][0]["user_email"] == "joann@example.com"
    assert j_body["transactions"][0]["applicant_id"] == joann_applicant.id
    assert j_body["current_credits"] == 45

    joann_by_user = auth_client.get("/api/admin/credits/transactions", params={"user_id": joann.id})
    assert joann_by_user.status_code == 200
    assert joann_by_user.json()["total"] == 1
    assert joann_by_user.json()["current_credits"] == 45

    # Mismatched applicant_id + user_id returns empty and current_credits=None.
    mismatched = auth_client.get(
        "/api/admin/credits/transactions",
        params={"applicant_id": ann_applicant.id, "user_id": joann.id},
    )
    assert mismatched.status_code == 200
    assert mismatched.json()["transactions"] == []
    assert mismatched.json()["total"] == 0
    assert mismatched.json()["current_credits"] is None

    # Unscoped query keeps backward-compatible shape (no current_credits key).
    unscoped = auth_client.get(
        "/api/admin/credits/transactions", params={"search": "ann@example.com"}
    )
    assert unscoped.status_code == 200
    assert "current_credits" not in unscoped.json()


def test_credit_transactions_search_escapes_like_wildcards(auth_client, db_session):
    """% and _ in search must match literal characters, not act as SQL LIKE wildcards."""
    from datetime import UTC, datetime, timedelta

    db = db_session["db"]
    next_refill = datetime.now(UTC) + timedelta(days=7)

    # Seed a transaction for the default student (student@example.com)
    default_account = db.scalars(
        select(CreditAccount).where(CreditAccount.applicant_id == db_session["applicant_id"])
    ).one()
    db.add(
        CreditTransaction(
            account_id=default_account.id,
            transaction_type="bonus",
            amount=5,
            balance_after=65,
            activity_type="admin_adjustment",
            description="Default student tx",
        )
    )

    special_user = User(
        id=703,
        email="promo_100%@example.com",
        password_hash="fakehash",
        role="student",
        name="Special User",
        is_active=True,
    )
    db.add(special_user)
    db.flush()
    special_applicant = Applicant(
        user_id=special_user.id, applicant_id="app_special_703", display_name="Special User"
    )
    db.add(special_applicant)
    db.flush()
    special_account = CreditAccount(
        applicant_id=special_applicant.id,
        current_credits=70,
        total_earned=70,
        total_spent=0,
        next_refill_at=next_refill,
    )
    db.add(special_account)
    db.flush()
    db.add(
        CreditTransaction(
            account_id=special_account.id,
            transaction_type="refund",
            amount=10,
            balance_after=70,
            activity_type="refund",
            description="Special email refund",
        )
    )
    db.commit()

    login_as(auth_client, ADMIN_ID)

    pct = auth_client.get("/api/admin/credits/transactions", params={"search": "%"})
    assert pct.status_code == 200
    pct_emails = [tx["user_email"] for tx in pct.json()["transactions"]]
    assert pct_emails == ["promo_100%@example.com"]

    underscore = auth_client.get("/api/admin/credits/transactions", params={"search": "_"})
    assert underscore.status_code == 200
    underscore_emails = [tx["user_email"] for tx in underscore.json()["transactions"]]
    assert underscore_emails == ["promo_100%@example.com"]


# ------------------------------------------------------------------
# User detail (role-aware) & employer verification
# ------------------------------------------------------------------


def test_admin_user_detail_returns_role_specific_context(auth_client, db_session):
    db = db_session["db"]

    employer_user = User(
        id=801,
        email="priya@acme-robotics.com",
        password_hash="fakehash",
        role="employer",
        name="Priya Nair",
        is_active=True,
        is_verified=True,
    )
    employer_no_profile = User(
        id=802,
        email="new@startup.io",
        password_hash="fakehash",
        role="employer",
        name="New Employer",
        is_active=True,
        is_verified=False,
    )
    db.add_all([employer_user, employer_no_profile])
    db.flush()

    employer = Employer(
        user_id=employer_user.id,
        company_name="Acme Robotics",
        website="https://acme-robotics.com",
        location_city="Austin",
        location_state="TX",
        is_verified=False,
    )
    db.add(employer)
    db.flush()

    db.add_all(
        [
            Job(employer_id=employer.id, title="Robotics Engineer", status="pending"),
            Job(employer_id=employer.id, title="Firmware Engineer", status="pending"),
            Job(employer_id=employer.id, title="Controls Lead", status="approved"),
            Job(employer_id=employer.id, title="Archived Intern", status="expired"),
            Job(employer_id=employer.id, title="Rejected Draft", status="rejected"),
        ]
    )
    db.commit()

    login_as(auth_client, ADMIN_ID)

    # Employer with company profile & jobs across statuses
    emp_resp = auth_client.get(f"/api/admin/users/{employer_user.id}")
    assert emp_resp.status_code == 200
    emp_body = emp_resp.json()
    assert emp_body["email"] == "priya@acme-robotics.com"
    assert emp_body["role"] == "employer"
    assert emp_body["applicant_id"] is None
    assert emp_body["employer"] == {
        "id": employer.id,
        "user_id": employer_user.id,
        "company_name": "Acme Robotics",
        "website": "https://acme-robotics.com",
        "location_city": "Austin",
        "location_state": "TX",
        "is_verified": False,
        "job_counts": {
            "pending": 2,
            "approved": 1,
            "rejected": 1,
            "expired": 1,
            "total": 5,
        },
    }

    # Employer without linked company profile
    no_prof_resp = auth_client.get(f"/api/admin/users/{employer_no_profile.id}")
    assert no_prof_resp.status_code == 200
    assert no_prof_resp.json()["employer"] is None

    # Student returns applicant_id and employer=None
    stu_resp = auth_client.get(f"/api/admin/users/{STUDENT_ID}")
    assert stu_resp.status_code == 200
    stu_body = stu_resp.json()
    assert stu_body["role"] == "student"
    assert stu_body["applicant_id"] == db_session["applicant_id"]
    assert stu_body["employer"] is None

    # Admin returns account metadata and employer=None
    adm_resp = auth_client.get(f"/api/admin/users/{ADMIN_ID}")
    assert adm_resp.status_code == 200
    adm_body = adm_resp.json()
    assert adm_body["role"] == "admin"
    assert adm_body["applicant_id"] is None
    assert adm_body["employer"] is None
    assert adm_body["is_active"] is True
    assert adm_body["is_verified"] is True

    # Missing user returns 404
    missing = auth_client.get("/api/admin/users/999999")
    assert missing.status_code == 404


def test_admin_verify_employer_toggles_and_writes_audit_log(auth_client, db_session):
    db = db_session["db"]
    employer_id = db_session["employer_id"]

    login_as(auth_client, ADMIN_ID)

    # Verify employer: False -> True
    verify_resp = auth_client.patch(
        f"/api/admin/employers/{employer_id}/verify",
        json={"is_verified": True},
    )
    assert verify_resp.status_code == 200
    assert verify_resp.json()["is_verified"] is True

    audits = db.scalars(
        select(AuditLog)
        .where(
            AuditLog.action == "admin_employer_verify_update",
            AuditLog.target_type == "Employer",
            AuditLog.target_id == employer_id,
        )
        .order_by(AuditLog.id)
    ).all()
    assert len(audits) == 1
    assert audits[0].user_id == ADMIN_ID
    assert audits[0].details["old_is_verified"] is False
    assert audits[0].details["new_is_verified"] is True

    # No-op when already True does not create a duplicate audit row
    noop_resp = auth_client.patch(
        f"/api/admin/employers/{employer_id}/verify",
        json={"is_verified": True},
    )
    assert noop_resp.status_code == 200
    assert noop_resp.json()["is_verified"] is True
    audits_after_noop = db.scalars(
        select(AuditLog).where(
            AuditLog.action == "admin_employer_verify_update",
            AuditLog.target_id == employer_id,
        )
    ).all()
    assert len(audits_after_noop) == 1

    # Revoke verification: True -> False
    revoke_resp = auth_client.patch(
        f"/api/admin/employers/{employer_id}/verify",
        json={"is_verified": False},
    )
    assert revoke_resp.status_code == 200
    assert revoke_resp.json()["is_verified"] is False

    audits_after_revoke = db.scalars(
        select(AuditLog)
        .where(
            AuditLog.action == "admin_employer_verify_update",
            AuditLog.target_id == employer_id,
        )
        .order_by(AuditLog.id)
    ).all()
    assert len(audits_after_revoke) == 2
    assert audits_after_revoke[1].details["old_is_verified"] is True
    assert audits_after_revoke[1].details["new_is_verified"] is False

    # Reject extra fields
    extra_resp = auth_client.patch(
        f"/api/admin/employers/{employer_id}/verify",
        json={"is_verified": True, "company_name": "Hacked"},
    )
    assert extra_resp.status_code == 422

    # Missing employer returns 404
    missing_resp = auth_client.patch(
        "/api/admin/employers/999999/verify",
        json={"is_verified": True},
    )
    assert missing_resp.status_code == 404
