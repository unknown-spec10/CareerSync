"""Deleting an employer account must not destroy other users' rows.

`User.employer` and `Employer.jobs` were both `cascade='all, delete-orphan'`, so
`DELETE /api/admin/users/{id}` deleted the employer record, then every job they owned, then —
via `Job.applications` and `Job.recommendations` — every applicant's application and
recommendation for those jobs. The endpoint's docstring promised a 409 in exactly that case,
but the only guard was `except IntegrityError`, which the ORM cascade never triggers.

Now the ORM cascade is gone and the endpoint refuses while the employer still owns listings.
It also refuses while an applicant still owns any applicant-owned row (applications,
recommendations, uploads, interviews, learning paths, parsed records, embeddings, feedback,
reviews and credit rows) or audit entries; only an explicit `force=true` performs that
cascade, and the tests below pin that the default delete leaves every row intact. A schema
walk over `Base.metadata` keeps the list in step with future foreign keys.
"""

from __future__ import annotations

import sys
from datetime import timedelta
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, delete, func, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.auth import get_current_user  # noqa: E402
from app.core.time import utcnow  # noqa: E402
from app.db import (  # noqa: E402
    AiGuruCoachMessage,
    Applicant,
    ApplicantEmbedding,
    AuditLog,
    Base,
    CreditAccount,
    CreditTransaction,
    CreditUsageStats,
    Employer,
    HumanReview,
    InterviewSession,
    Job,
    JobAlertNotification,
    JobApplication,
    JobRecommendation,
    LearningPath,
    LiveProblem,
    LiveSession,
    LLMParsedRecord,
    SavedSearch,
    Upload,
    User,
    UserFeedback,
)
from app.main import app, get_current_user_optional, get_db  # noqa: E402
from app.routers.admin import (  # noqa: E402
    _DEPENDENT_TABLES,
    _DIRECT_FK_EXCLUSIONS,
)

ADMIN_ID = 1
EMPLOYER_USER_ID = 2
STUDENT_ID = 3

engine = create_engine(
    "sqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


@pytest.fixture()
def env():
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()
    db.add_all(
        [
            User(
                id=ADMIN_ID,
                email="admin@example.com",
                password_hash="x",
                role="admin",
                name="Admin",
                is_active=True,
                is_verified=True,
            ),
            User(
                id=EMPLOYER_USER_ID,
                email="employer@example.com",
                password_hash="x",
                role="employer",
                name="Employer",
                is_active=True,
                is_verified=True,
            ),
            User(
                id=STUDENT_ID,
                email="student@example.com",
                password_hash="x",
                role="student",
                name="Student",
                is_active=True,
                is_verified=True,
            ),
        ]
    )
    db.commit()

    employer = Employer(user_id=EMPLOYER_USER_ID, company_name="Acme")
    db.add(employer)
    db.commit()
    db.refresh(employer)

    job = Job(employer_id=employer.id, title="Backend Engineer", description="d", status="approved")
    db.add(job)
    db.commit()
    db.refresh(job)

    applicant = Applicant(user_id=STUDENT_ID, applicant_id="app_cascade", display_name="Student")
    db.add(applicant)
    db.commit()
    db.refresh(applicant)

    # Another user's application to the employer's job — the data an ORM cascade destroyed.
    application = JobApplication(applicant_id=applicant.id, job_id=job.id)
    db.add(application)
    db.commit()

    state = {"user_id": ADMIN_ID}

    def override_db():
        yield db

    def override_user():
        return db.scalars(select(User).where(User.id == state["user_id"])).first()

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user
    app.dependency_overrides[get_current_user_optional] = override_user
    client = TestClient(app)
    try:
        yield {"db": db, "client": client, "employer": employer, "job": job, "applicant": applicant}
    finally:
        app.dependency_overrides.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)


def test_deleting_an_employer_with_jobs_is_refused(env):
    response = env["client"].delete(f"/api/admin/users/{EMPLOYER_USER_ID}")

    assert response.status_code == 409, response.text
    assert "job listing" in response.json()["detail"]

    db = env["db"]
    assert db.scalars(select(User).where(User.id == EMPLOYER_USER_ID)).first() is not None
    assert db.scalars(select(Job).where(Job.id == env["job"].id)).first() is not None, (
        "job was deleted"
    )
    assert (
        db.scalars(select(JobApplication).where(JobApplication.job_id == env["job"].id)).first()
        is not None
    ), "another applicant's application was deleted"


def test_deleting_an_employer_without_jobs_succeeds(env):
    db = env["db"]
    # Remove the listing first, as the 409 message instructs.
    db.execute(delete(JobApplication).where(JobApplication.job_id == env["job"].id))
    db.execute(delete(Job).where(Job.id == env["job"].id))
    db.commit()

    response = env["client"].delete(f"/api/admin/users/{EMPLOYER_USER_ID}")

    assert response.status_code == 200, response.text
    assert db.scalars(select(User).where(User.id == EMPLOYER_USER_ID)).first() is None


def test_force_delete_does_not_cascade_an_employers_jobs(env):
    """force=true unblocks applicant-owned rows, never another user's job data."""
    db = env["db"]
    recommendation = JobRecommendation(
        applicant_id=env["applicant"].id, job_id=env["job"].id, score=82.0
    )
    db.add(recommendation)
    db.commit()
    db.refresh(recommendation)

    response = env["client"].delete(
        f"/api/admin/users/{EMPLOYER_USER_ID}", params={"force": "true"}
    )

    assert response.status_code == 409, response.text
    assert "job listing" in response.json()["detail"]
    assert db.scalars(select(User).where(User.id == EMPLOYER_USER_ID)).first() is not None
    assert db.scalars(select(Job).where(Job.id == env["job"].id)).first() is not None
    assert (
        db.scalars(select(JobApplication).where(JobApplication.job_id == env["job"].id)).first()
        is not None
    ), "an applicant's application was cascaded away"
    assert (
        db.scalars(
            select(JobRecommendation).where(JobRecommendation.id == recommendation.id)
        ).first()
        is not None
    ), "an applicant's recommendation was cascaded away"


def test_deleting_a_student_without_other_rows_succeeds(env):
    """The guards are row-specific; they must not block ordinary accounts."""
    db = env["db"]
    db.execute(delete(JobApplication).where(JobApplication.applicant_id == env["applicant"].id))
    db.execute(delete(Applicant).where(Applicant.id == env["applicant"].id))
    db.commit()

    response = env["client"].delete(f"/api/admin/users/{STUDENT_ID}")
    assert response.status_code == 200, response.text
    assert db.scalars(select(User).where(User.id == STUDENT_ID)).first() is None, (
        "the account was reported deleted but the user row survived"
    )


def _seed_student_activity(env):
    """Give the seeded student one row in every dependent table the route names."""
    db = env["db"]
    applicant_id = env["applicant"].id
    job_id = env["job"].id

    db.add_all(
        [
            JobRecommendation(applicant_id=applicant_id, job_id=job_id, score=82.0),
            Upload(
                applicant_id=applicant_id,
                file_name="cv.pdf",
                file_type="resume",
                storage_path="uploads/cv.pdf",
                file_hash="hash-cascade",
            ),
            InterviewSession(
                applicant_id=applicant_id,
                interview_type="technical",
                difficulty="medium",
                total_questions=5,
            ),
            LiveProblem(id="rate-limiter", title="Rate Limiter", statement="s"),
            LiveSession(
                applicant_id=applicant_id,
                problem_id="rate-limiter",
                status="ready",
                overall_score=0.5,
            ),
            AiGuruCoachMessage(
                applicant_id=applicant_id,
                role="user",
                text="How should I prepare?",
            ),
            LearningPath(applicant_id=applicant_id, job_id=job_id, skill_gaps={"python": "weak"}),
            LLMParsedRecord(applicant_id=applicant_id, raw_llm_output={}, normalized={}),
            ApplicantEmbedding(applicant_id=applicant_id),
            UserFeedback(applicant_id=applicant_id, job_id=job_id, action_type="click"),
            HumanReview(applicant_id=applicant_id, reviewer_id=STUDENT_ID, field="name"),
            AuditLog(
                action="job_application_submitted",
                target_type="JobApplication",
                target_id=1,
                user_id=STUDENT_ID,
                details={},
            ),
            SavedSearch(user_id=STUDENT_ID, name="Remote React", q="react", work_type="remote"),
            JobAlertNotification(
                user_id=STUDENT_ID,
                job_id=job_id,
                title="New match: Role",
                body="Acme · remote",
            ),
        ]
    )
    db.commit()

    account = CreditAccount(applicant_id=applicant_id, next_refill_at=utcnow() + timedelta(days=7))
    db.add(account)
    db.commit()
    db.refresh(account)
    db.add_all(
        [
            CreditTransaction(
                account_id=account.id, transaction_type="bonus", amount=10, balance_after=70
            ),
            CreditUsageStats(account_id=account.id),
        ]
    )
    db.commit()

    return {
        "applications": 1,
        "recommendations": 1,
        "uploads": 1,
        "interviews": 1,
        "live_interviews": 1,
        "ai_guru_coach_messages": 1,
        "learning_paths": 1,
        "parsed_records": 1,
        "applicant_embeddings": 1,
        "user_feedback": 1,
        "human_reviews": 1,
        "credit_accounts": 1,
        "credit_transactions": 1,
        "credit_usage_stats": 1,
        "audit_entries": 1,
        "saved_searches": 1,
        "job_alert_notifications": 1,
    }


def _dependent_counts(db, applicant_id, user_id):
    account_ids = [
        row.id
        for row in db.scalars(
            select(CreditAccount).where(CreditAccount.applicant_id == applicant_id)
        )
    ]
    return {
        "applications": db.scalar(
            select(func.count())
            .select_from(JobApplication)
            .where(JobApplication.applicant_id == applicant_id)
        ),
        "recommendations": db.scalar(
            select(func.count())
            .select_from(JobRecommendation)
            .where(JobRecommendation.applicant_id == applicant_id)
        ),
        "uploads": db.scalar(
            select(func.count()).select_from(Upload).where(Upload.applicant_id == applicant_id)
        ),
        "interviews": db.scalar(
            select(func.count())
            .select_from(InterviewSession)
            .where(InterviewSession.applicant_id == applicant_id)
        ),
        "live_interviews": db.scalar(
            select(func.count())
            .select_from(LiveSession)
            .where(LiveSession.applicant_id == applicant_id)
        ),
        "ai_guru_coach_messages": db.scalar(
            select(func.count())
            .select_from(AiGuruCoachMessage)
            .where(AiGuruCoachMessage.applicant_id == applicant_id)
        ),
        "learning_paths": db.scalar(
            select(func.count())
            .select_from(LearningPath)
            .where(LearningPath.applicant_id == applicant_id)
        ),
        "parsed_records": db.scalar(
            select(func.count())
            .select_from(LLMParsedRecord)
            .where(LLMParsedRecord.applicant_id == applicant_id)
        ),
        "applicant_embeddings": db.scalar(
            select(func.count())
            .select_from(ApplicantEmbedding)
            .where(ApplicantEmbedding.applicant_id == applicant_id)
        ),
        "user_feedback": db.scalar(
            select(func.count())
            .select_from(UserFeedback)
            .where(UserFeedback.applicant_id == applicant_id)
        ),
        "human_reviews": db.scalar(
            select(func.count())
            .select_from(HumanReview)
            .where(HumanReview.applicant_id == applicant_id)
        ),
        "credit_accounts": len(account_ids),
        "credit_transactions": db.scalar(
            select(func.count())
            .select_from(CreditTransaction)
            .where(CreditTransaction.account_id.in_(account_ids))
        )
        if account_ids
        else 0,
        "credit_usage_stats": db.scalar(
            select(func.count())
            .select_from(CreditUsageStats)
            .where(CreditUsageStats.account_id.in_(account_ids))
        )
        if account_ids
        else 0,
        "audit_entries": db.scalar(
            select(func.count()).select_from(AuditLog).where(AuditLog.user_id == user_id)
        ),
        "saved_searches": db.scalar(
            select(func.count()).select_from(SavedSearch).where(SavedSearch.user_id == user_id)
        ),
        "job_alert_notifications": db.scalar(
            select(func.count())
            .select_from(JobAlertNotification)
            .where(JobAlertNotification.user_id == user_id)
        ),
    }


def test_deleting_a_student_with_dependent_rows_is_refused(env):
    """The default delete must not cascade a student's applications and records."""
    db = env["db"]
    expected = _seed_student_activity(env)

    response = env["client"].delete(f"/api/admin/users/{STUDENT_ID}")

    assert response.status_code == 409, response.text
    detail = response.json()["detail"]
    for label in (
        "application",
        "recommendation",
        "upload",
        "interview",
        "learning path",
        "parsed resume record",
        "applicant embedding",
        "feedback entry",
        "human review",
        "credit account",
        "credit transaction",
        "credit usage stat",
        "audit entry",
    ):
        assert label in detail, (label, detail)
    assert "force=true" in detail

    # Nothing was deleted, and the refused request wrote no audit row.
    assert db.scalars(select(User).where(User.id == STUDENT_ID)).first() is not None
    assert (
        db.scalars(select(Applicant).where(Applicant.id == env["applicant"].id)).first() is not None
    )
    assert _dependent_counts(db, env["applicant"].id, STUDENT_ID) == expected
    assert (
        db.scalar(
            select(func.count()).select_from(AuditLog).where(AuditLog.action == "admin_user_delete")
        )
        == 0
    )
    assert (
        db.scalars(select(JobApplication).where(JobApplication.job_id == env["job"].id)).first()
        is not None
    ), "the employer's application row was deleted"


def test_forced_delete_removes_the_students_rows_but_not_the_employers_job(env):
    """force=true is the explicit destructive path; it still spares other users."""
    db = env["db"]
    expected = _seed_student_activity(env)

    # A second applicant's application to the same job must survive the cascade.
    other = Applicant(applicant_id="app_other", display_name="Other")
    db.add(other)
    db.commit()
    db.refresh(other)
    other_application = JobApplication(applicant_id=other.id, job_id=env["job"].id)
    db.add(other_application)
    db.commit()

    response = env["client"].delete(f"/api/admin/users/{STUDENT_ID}", params={"force": "true"})

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["deleted"] == STUDENT_ID
    assert body["removed"] == expected

    assert db.scalars(select(User).where(User.id == STUDENT_ID)).first() is None
    assert db.scalars(select(Applicant).where(Applicant.id == env["applicant"].id)).first() is None
    assert _dependent_counts(db, env["applicant"].id, STUDENT_ID) == {key: 0 for key in expected}

    # The employer's listing and the other applicant's application are untouched.
    assert db.scalars(select(Job).where(Job.id == env["job"].id)).first() is not None
    assert (
        db.scalars(select(JobApplication).where(JobApplication.id == other_application.id)).first()
        is not None
    )
    # The delete itself is audited against the admin, not the deleted student.
    assert (
        db.scalar(
            select(func.count()).select_from(AuditLog).where(AuditLog.action == "admin_user_delete")
        )
        == 1
    )


def test_every_user_or_applicant_fk_table_is_accounted_for():
    """Schema walk: a new FK to users.id/applicants.id cannot escape the precheck.

    The handler used to list eight tables while the schema had more than a dozen
    applicant/user-owned ones. Walking ``Base.metadata`` here makes a future model
    with an unaccounted FK fail this suite instead of silently deleting rows and
    reporting ``removed: {…all zero}``.
    """
    targets = {"users.id", "applicants.id"}
    direct_tables = {
        table.name
        for table in Base.metadata.sorted_tables
        for fk in table.foreign_keys
        if fk.target_fullname in targets
    }

    counted = direct_tables & _DEPENDENT_TABLES
    excluded = direct_tables & set(_DIRECT_FK_EXCLUSIONS)
    assert direct_tables == counted | excluded, (
        f"unaccounted FK tables: {sorted(direct_tables - counted - excluded)}; "
        f"stale registry entries: {sorted((counted | excluded) ^ direct_tables)}"
    )
    assert not (set(_DIRECT_FK_EXCLUSIONS) - direct_tables), "a stale exclusion hides a real table"
    assert all(_DIRECT_FK_EXCLUSIONS.values()), "every exclusion must say why it is not counted"
    assert not (_DEPENDENT_TABLES - set(Base.metadata.tables)), "a counted table no longer exists"


def test_hidden_dependent_tables_alone_block_and_are_removed_with_force(env):
    """The four tables the original precheck missed must not permit a 200 delete."""
    db = env["db"]
    applicant_id = env["applicant"].id
    job_id = env["job"].id
    db.add_all(
        [
            LLMParsedRecord(applicant_id=applicant_id, raw_llm_output={}, normalized={}),
            ApplicantEmbedding(applicant_id=applicant_id),
            UserFeedback(applicant_id=applicant_id, job_id=job_id, action_type="click"),
            HumanReview(applicant_id=applicant_id, reviewer_id=STUDENT_ID, field="name"),
        ]
    )
    db.commit()

    refused = env["client"].delete(f"/api/admin/users/{STUDENT_ID}")
    assert refused.status_code == 409, refused.text
    for label in ("parsed resume record", "applicant embedding", "feedback entry", "human review"):
        assert label in refused.json()["detail"], (label, refused.text)

    forced = env["client"].delete(f"/api/admin/users/{STUDENT_ID}", params={"force": "true"})
    assert forced.status_code == 200, forced.text
    removed = forced.json()["removed"]
    assert removed["parsed_records"] == 1
    assert removed["applicant_embeddings"] == 1
    assert removed["user_feedback"] == 1
    assert removed["human_reviews"] == 1

    assert (
        db.scalar(
            select(func.count())
            .select_from(LLMParsedRecord)
            .where(LLMParsedRecord.applicant_id == applicant_id)
        )
        == 0
    )
    assert (
        db.scalar(
            select(func.count())
            .select_from(ApplicantEmbedding)
            .where(ApplicantEmbedding.applicant_id == applicant_id)
        )
        == 0
    )
    assert (
        db.scalar(
            select(func.count())
            .select_from(UserFeedback)
            .where(UserFeedback.applicant_id == applicant_id)
        )
        == 0
    )
    assert (
        db.scalar(
            select(func.count())
            .select_from(HumanReview)
            .where(HumanReview.applicant_id == applicant_id)
        )
        == 0
    )
