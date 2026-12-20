# pyright: reportGeneralTypeIssues=false, reportOptionalMemberAccess=false, reportAttributeAccessIssue=false
"""Admin backend (v1): user/job/credit/config/audit management.

Every endpoint requires the ``admin`` role via :func:`auth.require_role`.
Read endpoints aggregate existing models; write endpoints record an
:class:`db.AuditLog` row describing actor, action, and target.
"""

import logging
from typing import Annotated

from fastapi import APIRouter, Body, Depends, HTTPException, Query, status
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import delete, desc, func, or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, joinedload

from ..account_lifecycle import (
    cleanup_user_storage_objects,
    count_employer_owned_jobs,
    delete_user_rows_and_commit,
    purge_due_scheduled_deletions,
)
from ..api_deps import get_db
from ..auth import require_role
from ..core.time import utcnow
from ..db import (
    AiGuruCoachMessage,
    Applicant,
    ApplicantEmbedding,
    AuditLog,
    CreditAccount,
    CreditTransaction,
    CreditUsageStats,
    Employer,
    ExternalJobSource,
    HumanReview,
    InterviewSession,
    Job,
    JobAlertNotification,
    JobApplication,
    JobRecommendation,
    LearningPath,
    LiveSession,
    LLMParsedRecord,
    SavedSearch,
    SecurityAttempt,
    SystemConfiguration,
    TrackedCompany,
    Upload,
    User,
    UserFeedback,
)
from ..db.helpers import (
    escape_like as _escape_like,
)
from ..db.helpers import (
    latest_applicant_for_user,
    latest_applicant_ids_for_users,
)
from ..external_jobs.sync import (
    SyncInProgressError,
    make_session_factory,
    sync_all_companies,
)
from ..schemas import AdminCreditAdjustment
from ..services.job_alerts import dispatch_job_alerts_for_approved_job

logger = logging.getLogger(__name__)

router = APIRouter()

VALID_JOB_STATUSES = ("pending", "approved", "rejected", "expired")


class AdminUserUpdate(BaseModel):
    """Only ``is_active`` may change here; anything else is rejected."""

    model_config = ConfigDict(extra="forbid")

    is_active: bool


class AdminEmployerVerifyUpdate(BaseModel):
    """Only ``is_verified`` may change here; anything else is rejected."""

    model_config = ConfigDict(extra="forbid")

    is_verified: bool


class JobRejectBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    reason: str | None = Field(default=None, max_length=500)


class TrackedCompanyUpsert(BaseModel):
    model_config = ConfigDict(extra="forbid")

    company_id: int | None = None
    name: str | None = Field(default=None, max_length=255)
    ats_type: str | None = Field(default=None, max_length=20)
    board_token: str | None = Field(default=None, max_length=255)
    region_hint: str | None = Field(default=None, max_length=20)
    careers_url: str | None = Field(default=None, max_length=512)
    is_active: bool | None = None


def _clamp_pagination(skip: int, limit: int) -> tuple[int, int]:
    return max(0, skip), min(max(1, limit), 100)


# (response key, label, table name). Every table listed here has its rows
# removed by `DELETE /api/admin/users/{id}`; the precheck must refuse while any
# of them is non-empty, and the 409/forced-delete response must name each one.
# `test_admin_delete_cascade.py` walks Base.metadata's FKs to users.id and
# applicants.id and requires every such table to be either here or in
# _DIRECT_FK_EXCLUSIONS below, so a new model cannot silently escape the check.
_DEPENDENT_ROW_LABELS = (
    ("applications", "application", "job_applications"),
    ("recommendations", "recommendation", "job_recommendations"),
    ("uploads", "upload", "uploads"),
    ("interviews", "interview session", "interview_sessions"),
    ("live_interviews", "live interview session", "live_sessions"),
    ("ai_guru_coach_messages", "AI Guru coaching message", "ai_guru_coach_messages"),
    ("learning_paths", "learning path", "learning_paths"),
    ("parsed_records", "parsed resume record", "llm_parsed_records"),
    ("applicant_embeddings", "applicant embedding", "applicant_embeddings"),
    ("user_feedback", "feedback entry", "user_feedback"),
    ("human_reviews", "human review", "human_reviews"),
    ("credit_accounts", "credit account", "credit_accounts"),
    ("credit_transactions", "credit transaction", "credit_transactions"),
    ("credit_usage_stats", "credit usage stat", "credit_usage_stats"),
    ("audit_entries", "audit entry", "audit_logs"),
    ("saved_searches", "saved search", "saved_searches"),
    ("job_alert_notifications", "job alert notification", "job_alert_notifications"),
)

_DEPENDENT_TABLES = frozenset(table for _, _, table in _DEPENDENT_ROW_LABELS)

# Direct FKs to users.id/applicants.id whose rows are NOT deleted with the user,
# and why. The introspection test treats an unlisted FK table as a drift bug.
_DIRECT_FK_EXCLUSIONS = {
    "applicants": "the user's own profile, removed together with the user",
    "employers": "guarded by the owned-jobs check; user_id is SET NULL, the company survives",
    "jobs": "reviewed_by is SET NULL; a reviewed listing is not the reviewer's data",
}


def _dependent_row_counts(db: Session, user: User) -> dict[str, int]:
    """Count every row a user delete would remove.

    The delete endpoint refuses while any of these exist unless the caller
    passes ``force=true``. Applicant-owned tables are counted through the
    integer ``Applicant.id`` (never the opaque ``applicant_id`` string);
    credit children are counted through the account, and audit entries through
    ``AuditLog.user_id`` because ``User.audit_logs`` cascades on delete.
    """
    counts = {key: 0 for key, _, _ in _DEPENDENT_ROW_LABELS}
    applicant = getattr(user, "applicant", None)
    app_filters = [JobApplication.user_id == user.id]
    if applicant is not None:
        app_filters.append(JobApplication.applicant_id == applicant.id)
    counts["applications"] = (
        db.scalar(select(func.count()).select_from(JobApplication).where(or_(*app_filters))) or 0
    )
    if applicant is not None:
        applicant_id = applicant.id
        counts["recommendations"] = (
            db.scalar(
                select(func.count())
                .select_from(JobRecommendation)
                .where(JobRecommendation.applicant_id == applicant_id)
            )
            or 0
        )
        counts["uploads"] = (
            db.scalar(
                select(func.count()).select_from(Upload).where(Upload.applicant_id == applicant_id)
            )
            or 0
        )
        counts["interviews"] = (
            db.scalar(
                select(func.count())
                .select_from(InterviewSession)
                .where(InterviewSession.applicant_id == applicant_id)
            )
            or 0
        )
        counts["live_interviews"] = (
            db.scalar(
                select(func.count())
                .select_from(LiveSession)
                .where(LiveSession.applicant_id == applicant_id)
            )
            or 0
        )
        counts["ai_guru_coach_messages"] = (
            db.scalar(
                select(func.count())
                .select_from(AiGuruCoachMessage)
                .where(AiGuruCoachMessage.applicant_id == applicant_id)
            )
            or 0
        )
        counts["learning_paths"] = (
            db.scalar(
                select(func.count())
                .select_from(LearningPath)
                .where(LearningPath.applicant_id == applicant_id)
            )
            or 0
        )
        counts["parsed_records"] = (
            db.scalar(
                select(func.count())
                .select_from(LLMParsedRecord)
                .where(LLMParsedRecord.applicant_id == applicant_id)
            )
            or 0
        )
        counts["applicant_embeddings"] = (
            db.scalar(
                select(func.count())
                .select_from(ApplicantEmbedding)
                .where(ApplicantEmbedding.applicant_id == applicant_id)
            )
            or 0
        )
        counts["user_feedback"] = (
            db.scalar(
                select(func.count())
                .select_from(UserFeedback)
                .where(UserFeedback.applicant_id == applicant_id)
            )
            or 0
        )
        counts["human_reviews"] = (
            db.scalar(
                select(func.count())
                .select_from(HumanReview)
                .where(HumanReview.applicant_id == applicant_id)
            )
            or 0
        )
        account = db.scalars(
            select(CreditAccount).where(CreditAccount.applicant_id == applicant_id)
        ).first()
        if account is not None:
            counts["credit_accounts"] = 1
            counts["credit_transactions"] = (
                db.scalar(
                    select(func.count())
                    .select_from(CreditTransaction)
                    .where(CreditTransaction.account_id == account.id)
                )
                or 0
            )
            counts["credit_usage_stats"] = (
                db.scalar(
                    select(func.count())
                    .select_from(CreditUsageStats)
                    .where(CreditUsageStats.account_id == account.id)
                )
                or 0
            )
    counts["audit_entries"] = (
        db.scalar(select(func.count()).select_from(AuditLog).where(AuditLog.user_id == user.id))
        or 0
    )
    counts["saved_searches"] = (
        db.scalar(
            select(func.count()).select_from(SavedSearch).where(SavedSearch.user_id == user.id)
        )
        or 0
    )
    counts["job_alert_notifications"] = (
        db.scalar(
            select(func.count())
            .select_from(JobAlertNotification)
            .where(JobAlertNotification.user_id == user.id)
        )
        or 0
    )
    return counts


def _describe_dependent_rows(counts: dict[str, int]) -> str:
    return ", ".join(
        f"{counts[key]} {label}{'' if counts[key] == 1 else 's'}"
        for key, label, _ in _DEPENDENT_ROW_LABELS
        if counts[key]
    )


def _write_audit(
    db: Session,
    action: str,
    target_type: str,
    target_id: int | None,
    user_id: int | None,
    details: dict | None = None,
    *,
    commit: bool = True,
) -> None:
    """Insert an AuditLog row for an admin write.

    Every privileged write stages its audit row with ``commit=False`` and owns a
    single ``db.commit()`` for both the write and the log. An audit failure
    therefore rolls the write back instead of leaving an unaudited change. The
    default ``commit=True`` is retained for callers with nothing else to commit;
    in that mode a failed audit log is swallowed so it cannot fail the write it
    merely describes.
    """
    db.add(
        AuditLog(
            action=action,
            target_type=target_type,
            target_id=target_id,
            user_id=user_id,
            details=details or {},
        )
    )
    if not commit:
        return
    try:
        db.commit()
    except Exception as e:
        logger.warning(f"Failed to create admin audit log ({action}): {e}")
        try:
            db.rollback()
        except Exception:
            pass


def _user_dict(
    user: User,
    db: Session | None = None,
    *,
    applicant_id: int | None = None,
) -> dict:
    created = getattr(user, "created_at", None)
    # The admin drawer needs the integer applicant id to grant a first balance
    # to a user who has no credit transaction yet. There is no ledger row to
    # derive it from in that case, so expose the same resolved id every other
    # "this user's applicant" caller uses. Only the current page (<=100 rows)
    # is resolved, and the resolver is the single source of truth for duplicates.
    resolved_applicant_id = applicant_id
    if resolved_applicant_id is None and db is not None:
        applicant = latest_applicant_for_user(db, user.id)
        resolved_applicant_id = applicant.id if applicant is not None else None
    return {
        "id": user.id,
        "email": user.email,
        "name": user.name,
        "role": user.role,
        "is_active": getattr(user, "is_active", True),
        "is_verified": getattr(user, "is_verified", False),
        "applicant_id": resolved_applicant_id,
        "created_at": created.isoformat() if created else None,
    }


def _employer_job_counts(db: Session, employer_id: int) -> dict[str, int]:
    rows = db.execute(
        select(Job.status, func.count(Job.id))
        .where(Job.employer_id == employer_id)
        .group_by(Job.status)
    ).all()
    counts = {status_value: 0 for status_value in VALID_JOB_STATUSES}
    total = 0
    for status_value, count in rows:
        count_int = int(count or 0)
        total += count_int
        if status_value in counts:
            counts[status_value] = count_int
    counts["total"] = total
    return counts


def _employer_dict(
    employer: Employer,
    *,
    job_counts: dict[str, int] | None = None,
) -> dict:
    data: dict = {
        "id": employer.id,
        "user_id": employer.user_id,
        "company_name": employer.company_name,
        "website": employer.website,
        "location_city": employer.location_city,
        "location_state": employer.location_state,
        "is_verified": bool(employer.is_verified),
    }
    if job_counts is not None:
        data["job_counts"] = job_counts
    return data


# ============================================================
# OVERVIEW
# ============================================================


@router.get("/api/admin/overview", dependencies=[Depends(require_role("admin"))])
def admin_overview(
    db: Annotated[Session, Depends(get_db)],
):
    """Counts of users/applicants/uploads, jobs grouped by status, credit
    totals, plus the latest audit rows and recent security attempts.

    The scalar aggregates are fetched as ONE statement: the database is remote
    (~140-190 ms per round trip), so seven sequential `select count(*)` calls
    cost ~1.3 s while a single statement of correlated sub-selects costs ~140 ms.
    Every extra round trip is pure latency, not work.
    """
    job_status_counts = [
        func.count(Job.id).filter(Job.status == status_value).label(f"jobs_{status_value}")
        for status_value in VALID_JOB_STATUSES
    ]
    aggregates = select(
        select(func.count(User.id)).scalar_subquery().label("users_total"),
        select(func.count(Applicant.id)).scalar_subquery().label("applicants_total"),
        select(func.count(Upload.id)).scalar_subquery().label("uploads_total"),
        select(func.count(CreditAccount.id)).scalar_subquery().label("credit_accounts"),
        select(func.coalesce(func.sum(CreditAccount.current_credits), 0))
        .scalar_subquery()
        .label("credits_current"),
        select(func.coalesce(func.sum(CreditAccount.total_earned), 0))
        .scalar_subquery()
        .label("credits_earned"),
        select(func.coalesce(func.sum(CreditAccount.total_spent), 0))
        .scalar_subquery()
        .label("credits_spent"),
        *job_status_counts,
    )
    agg = db.execute(aggregates).one()._mapping

    # Two row-set reads remain: they cannot be folded into the statement above
    # without a JSON aggregate, which SQLite (used by the test suite) lacks.
    latest_audits = db.scalars(select(AuditLog).order_by(desc(AuditLog.id)).limit(10)).all()
    recent_attempts = db.scalars(
        select(SecurityAttempt).order_by(desc(SecurityAttempt.id)).limit(10)
    ).all()

    users_total = agg["users_total"] or 0
    applicants_total = agg["applicants_total"] or 0
    uploads_total = agg["uploads_total"] or 0
    credit_totals = (
        agg["credit_accounts"],
        agg["credits_current"],
        agg["credits_earned"],
        agg["credits_spent"],
    )
    jobs_by_status = {s: int(agg[f"jobs_{s}"] or 0) for s in VALID_JOB_STATUSES}

    return {
        "users_total": int(users_total),
        "applicants_total": int(applicants_total),
        "uploads_total": int(uploads_total),
        "jobs_by_status": jobs_by_status,
        "credit_totals": {
            "accounts": int(credit_totals[0] or 0),
            "current_credits": int(credit_totals[1] or 0),
            "total_earned": int(credit_totals[2] or 0),
            "total_spent": int(credit_totals[3] or 0),
        },
        "latest_audits": [
            {
                "id": a.id,
                "action": a.action,
                "target_type": a.target_type,
                "target_id": a.target_id,
                "user_id": a.user_id,
                "created_at": a.created_at.isoformat() if a.created_at else None,
            }
            for a in latest_audits
        ],
        "recent_security_attempts": [
            {
                "id": s.id,
                "attempt_key": s.attempt_key,
                "created_at": s.created_at.isoformat() if s.created_at else None,
            }
            for s in recent_attempts
        ],
    }


# ============================================================
# USERS
# ============================================================


@router.get("/api/admin/users", dependencies=[Depends(require_role("admin"))])
def admin_list_users(
    db: Annotated[Session, Depends(get_db)],
    skip: int = 0,
    limit: int = 20,
    search: Annotated[str | None, Query()] = None,
):
    """Paginated user list with optional email/name search."""
    skip, limit = _clamp_pagination(skip, limit)
    stmt = select(User)
    if search:
        pattern = f"%{_escape_like(search.strip())}%"
        # Explicit escape char: the search text is data, not a wildcard pattern.
        stmt = stmt.where(
            or_(
                User.email.ilike(pattern, escape="\\"),
                User.name.ilike(pattern, escape="\\"),
            )
        )
    total = db.scalar(select(func.count()).select_from(stmt.subquery())) or 0
    users = db.scalars(stmt.order_by(desc(User.id)).offset(skip).limit(limit)).all()
    applicant_ids = latest_applicant_ids_for_users(db, [u.id for u in users])
    return {
        "users": [_user_dict(u, applicant_id=applicant_ids.get(u.id)) for u in users],
        "total": total,
    }


@router.get("/api/admin/users/{user_id}", dependencies=[Depends(require_role("admin"))])
def admin_get_user_detail(
    user_id: int,
    db: Annotated[Session, Depends(get_db)],
):
    """Single user account details plus role-specific context (e.g., employer profile & jobs)."""
    user = db.scalars(select(User).where(User.id == user_id)).first()
    if not user:
        raise HTTPException(status_code=404, detail="User not found")

    detail = _user_dict(user, db=db)
    employer_data = None
    if user.role == "employer":
        employer = db.scalars(
            select(Employer).where(Employer.user_id == user.id).order_by(desc(Employer.id))
        ).first()
        if employer is not None:
            employer_data = _employer_dict(
                employer,
                job_counts=_employer_job_counts(db, employer.id),
            )
    detail["employer"] = employer_data
    return detail


@router.patch("/api/admin/employers/{employer_id}/verify")
def admin_verify_employer(
    employer_id: int,
    payload: AdminEmployerVerifyUpdate,
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("admin"))],
):
    """Toggle ``Employer.is_verified`` and record an audit log entry."""
    employer = db.scalars(select(Employer).where(Employer.id == employer_id)).first()
    if not employer:
        raise HTTPException(status_code=404, detail="Employer not found")

    old_value = bool(employer.is_verified)
    new_value = bool(payload.is_verified)
    if old_value == new_value:
        return _employer_dict(employer)

    employer.is_verified = new_value
    _write_audit(
        db,
        action="admin_employer_verify_update",
        target_type="Employer",
        target_id=employer.id,
        user_id=current_user.id,
        details={
            "old_is_verified": old_value,
            "new_is_verified": new_value,
            "company_name": employer.company_name,
        },
        commit=False,
    )
    try:
        db.commit()
    except Exception:
        db.rollback()
        raise
    db.refresh(employer)
    logger.info(f"Admin {current_user.email} set employer {employer.id} is_verified={new_value}")
    return _employer_dict(employer)


@router.patch("/api/admin/users/{user_id}")
def admin_update_user(
    user_id: int,
    payload: AdminUserUpdate,
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("admin"))],
):
    """Set ``is_active`` only. Self-deactivation is rejected; role changes
    are rejected by the request schema (extra fields → 422)."""
    user = db.scalars(select(User).where(User.id == user_id)).first()
    if not user:
        raise HTTPException(status_code=404, detail="User not found")
    if user.id == current_user.id and payload.is_active is False:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Cannot deactivate your own account",
        )
    old_value = bool(getattr(user, "is_active", True))
    new_value = bool(payload.is_active)
    if old_value == new_value:
        # Nothing changed: an audit row claiming an update would be a lie, and
        # the extra commit is pointless. Return the current state untouched.
        return _user_dict(user)
    user.is_active = payload.is_active
    if payload.is_active and getattr(user, "deletion_scheduled_for", None) is not None:
        # Reactivating an account in its deletion grace period cancels the pending purge.
        user.deletion_requested_at = None
        user.deletion_scheduled_for = None
        user.deletion_cancel_token_hash = None
    _write_audit(
        db,
        action="admin_user_active_update",
        target_type="User",
        target_id=user.id,
        user_id=current_user.id,
        details={"old_is_active": old_value, "new_is_active": bool(payload.is_active)},
        commit=False,
    )
    try:
        db.commit()
    except Exception:
        db.rollback()
        raise
    db.refresh(user)
    logger.info(f"Admin {current_user.email} set user {user.id} is_active={payload.is_active}")
    return _user_dict(user)


@router.post("/api/admin/users/purge-deleted")
def admin_purge_scheduled_deleted_users(
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("admin"))],
):
    """Permanently purge accounts whose self-service deletion grace period elapsed."""
    purged = purge_due_scheduled_deletions(db)
    logger.info(f"Admin {current_user.email} purged {len(purged)} scheduled deleted account(s)")
    return {"purged": purged, "count": len(purged)}


@router.delete("/api/admin/users/{user_id}")
def admin_delete_user(
    user_id: int,
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("admin"))],
    force: Annotated[
        bool,
        Query(
            description=(
                "Delete the account even when it still owns applications, recommendations, "
                "uploads, interviews, learning paths, parsed records, embeddings, feedback, "
                "reviews, credit rows or audit entries."
            )
        ),
    ] = False,
):
    """Delete a user account, refusing while it still owns dependent rows.

    Admins, your own account, and employers that still own job listings are
    always refused. Applicants are refused while they own any applicant-owned row:
    applications, recommendations, uploads, interview sessions, learning paths, a
    parsed resume record, embeddings, feedback, human reviews, a credit account
    with its transactions and usage stats, or audit entries. ``force=true`` is the
    explicit destructive path for those rows and the response lists what was removed.

    The employer check is explicit because deleting an employer used to run an ORM
    cascade: the company's job listings went with it, and each job cascaded on to every
    applicant's `job_applications` and `job_recommendations` rows. That is other users'
    data, so it is refused rather than cascaded — even with ``force=true``.
    """
    user = db.scalars(select(User).where(User.id == user_id)).first()
    if not user:
        raise HTTPException(status_code=404, detail="User not found")
    if user.id == current_user.id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Cannot delete your own account",
        )
    if (user.role or "").lower() == "admin":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Refusing to delete an admin account",
        )

    owned_jobs = count_employer_owned_jobs(db, user)
    if owned_jobs:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=(
                f"This account owns {owned_jobs} job listing(s). Deleting it would remove "
                "those listings and every applicant's application to them. Delete or "
                "reassign the listings first, or deactivate the account instead."
            ),
        )

    counts = _dependent_row_counts(db, user)
    if any(counts.values()) and not force:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=(
                f"This account still owns {_describe_dependent_rows(counts)}. Deleting it "
                "would remove those rows, including applications employers received. "
                "Deactivate the account instead, or repeat the request with force=true to "
                "delete it and its data."
            ),
        )

    if force:
        # Saved searches and job alerts have no ORM cascade from User; remove
        # them explicitly. Application rows (including account-scoped bookmarks
        # and external tracking) are deleted by delete_user_rows_and_commit.
        for model in (JobAlertNotification, SavedSearch):
            db.execute(
                delete(model)
                .where(model.user_id == user.id)
                .execution_options(synchronize_session=False)
            )
    email = user.email
    try:
        upload_paths, avatar_key = delete_user_rows_and_commit(
            db,
            user,
            before_commit=lambda: _write_audit(
                db,
                action="admin_user_delete",
                target_type="User",
                target_id=user_id,
                user_id=current_user.id,
                details={"email": email, "forced": force, "removed": counts},
                commit=False,
            ),
        )
    except IntegrityError:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="User still owns records; deactivate instead of deleting",
        )
    except Exception:
        db.rollback()
        raise

    cleanup_user_storage_objects(db, upload_paths, avatar_key)

    logger.info(
        f"Admin {current_user.email} deleted user {user_id} ({email})"
        f"{' with force=true' if force else ''}"
    )
    return {"deleted": user_id, "email": email, "removed": counts}


# ============================================================
# JOBS
# ============================================================


@router.get("/api/admin/jobs", dependencies=[Depends(require_role("admin"))])
def admin_list_jobs(
    db: Annotated[Session, Depends(get_db)],
    status_filter: Annotated[str, Query(alias="status")] = "pending",
    skip: int = 0,
    limit: int = 20,
):
    """Paginated jobs filtered by status (default pending), including the
    employer's company name."""
    if status_filter not in VALID_JOB_STATUSES:
        raise HTTPException(
            status_code=400,
            detail=f"Invalid status. Must be one of: {', '.join(VALID_JOB_STATUSES)}",
        )
    skip, limit = _clamp_pagination(skip, limit)
    # joinedload: the response reads job.employer for every row; lazy loading
    # costs one round trip per row (~160 ms each → ~3.2 s for 20 rows).
    base = select(Job).where(Job.status == status_filter, Job.source_type == "internal")
    total = db.scalar(select(func.count()).select_from(base.subquery())) or 0
    jobs = db.scalars(
        base.options(joinedload(Job.employer))
        .order_by(desc(Job.created_at))
        .offset(skip)
        .limit(limit)
    ).all()
    out = []
    for job in jobs:
        company = job.employer.company_name if getattr(job, "employer", None) else None
        created = getattr(job, "created_at", None)
        expires = getattr(job, "expires_at", None)
        out.append(
            {
                "id": job.id,
                "title": job.title,
                "status": job.status,
                "employer_id": job.employer_id,
                "company_name": company,
                "location_city": job.location_city,
                "created_at": created.isoformat() if created else None,
                "expires_at": expires.isoformat() if expires else None,
            }
        )
    return {"jobs": out, "total": total}


@router.post("/api/admin/jobs/sync")
async def admin_sync_external_jobs(
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("admin"))],
    company_id: Annotated[int | None, Query(ge=1)] = None,
):
    """Run the external ATS sync synchronously and return per-company counts.

    Each company commits in its own short session after all HTTP fetches finish;
    no request-scoped transaction stays open across network I/O.
    """
    bind = db.get_bind()
    if db.in_transaction():
        db.rollback()
    factory = make_session_factory(bind)
    try:
        results = await sync_all_companies(factory, company_id=company_id)
    except SyncInProgressError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    return {
        "results": [result.to_dict() for result in results],
        "total": len(results),
        "companies_synced": sum(1 for r in results if r.status == "ok"),
        "companies_failed": sum(1 for r in results if r.status == "error"),
    }


def _serialize_tracked_company(company: TrackedCompany, active_count: int = 0) -> dict:
    return {
        "id": company.id,
        "name": company.name,
        "ats_type": company.ats_type,
        "board_token": company.board_token,
        "region_hint": company.region_hint,
        "careers_url": company.careers_url,
        "employer_id": company.employer_id,
        "is_active": bool(company.is_active),
        "last_synced_at": company.last_synced_at.isoformat() if company.last_synced_at else None,
        "last_sync_status": company.last_sync_status,
        "last_error": company.last_error,
        "consecutive_failures": int(company.consecutive_failures or 0),
        "active_job_count": int(active_count or 0),
    }


@router.get("/api/admin/companies")
def admin_list_tracked_companies(
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("admin"))],
):
    """List tracked ATS boards with sync health and active external job counts."""
    companies = list(db.scalars(select(TrackedCompany).order_by(TrackedCompany.name.asc())).all())
    counts = dict(
        db.execute(
            select(ExternalJobSource.company_id, func.count(ExternalJobSource.job_id))
            .where(ExternalJobSource.is_active.is_(True))
            .group_by(ExternalJobSource.company_id)
        ).all()
    )
    return {
        "companies": [
            _serialize_tracked_company(company, counts.get(company.id, 0)) for company in companies
        ],
        "total": len(companies),
    }


@router.post("/api/admin/companies")
def admin_upsert_tracked_company(
    payload: TrackedCompanyUpsert,
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("admin"))],
):
    """Add a tracked company or toggle/update an existing one.

    Existing records are resolved by ``company_id`` when supplied, otherwise by
    ``(ats_type, board_token)``. Creating a new record also creates its own
    system ``Employer`` row (``user_id=NULL``) so company display and employer
    diversity remain isolated per tracked company.
    """
    valid_ats = {"greenhouse", "lever", "ashby"}
    company = None
    if payload.company_id is not None:
        company = db.get(TrackedCompany, payload.company_id)
        if company is None:
            raise HTTPException(status_code=404, detail="Tracked company not found")
    elif payload.ats_type and payload.board_token:
        company = db.scalars(
            select(TrackedCompany).where(
                TrackedCompany.ats_type == payload.ats_type.strip().lower(),
                TrackedCompany.board_token == payload.board_token.strip(),
            )
        ).first()

    if company is not None:
        if payload.name is not None:
            company.name = payload.name.strip()
        if payload.region_hint is not None:
            company.region_hint = payload.region_hint.strip() or None
        if payload.careers_url is not None:
            company.careers_url = payload.careers_url.strip() or None
        if payload.is_active is not None:
            company.is_active = bool(payload.is_active)
        action = "admin_tracked_company_update"
    else:
        name = (payload.name or "").strip()
        ats_type = (payload.ats_type or "").strip().lower()
        board_token = (payload.board_token or "").strip()
        if not name or ats_type not in valid_ats or not board_token:
            raise HTTPException(
                status_code=422,
                detail="name, ats_type (greenhouse|lever|ashby), and board_token are required",
            )
        system_employer = Employer(
            user_id=None,
            company_name=name,
            website=payload.careers_url,
            description=f"External ATS board ({ats_type})",
        )
        db.add(system_employer)
        db.flush()
        company = TrackedCompany(
            name=name,
            ats_type=ats_type,
            board_token=board_token,
            region_hint=(payload.region_hint or "").strip() or None,
            careers_url=(payload.careers_url or "").strip() or None,
            employer_id=system_employer.id,
            is_active=True if payload.is_active is None else bool(payload.is_active),
        )
        db.add(company)
        action = "admin_tracked_company_create"
    try:
        db.flush()
        _write_audit(
            db,
            action=action,
            target_type="TrackedCompany",
            target_id=company.id,
            user_id=current_user.id,
            details={"ats_type": company.ats_type, "board_token": company.board_token},
            commit=False,
        )
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(
            status_code=409,
            detail="A tracked company with this ATS type and board token already exists",
        )
    db.refresh(company)
    active_count = (
        db.scalar(
            select(func.count())
            .select_from(ExternalJobSource)
            .where(
                ExternalJobSource.company_id == company.id,
                ExternalJobSource.is_active.is_(True),
            )
        )
        or 0
    )
    return _serialize_tracked_company(company, active_count)


@router.get("/api/admin/jobs/{job_id}", dependencies=[Depends(require_role("admin"))])
def admin_get_job_detail(
    job_id: int,
    db: Annotated[Session, Depends(get_db)],
):
    """Full job listing and employer trust details for admin moderation review."""
    job = db.scalars(
        select(Job)
        .options(joinedload(Job.employer), joinedload(Job.reviewer))
        .where(Job.id == job_id, Job.source_type == "internal")
    ).first()
    if not job:
        raise HTTPException(status_code=404, detail="Job not found")

    employer = getattr(job, "employer", None)
    reviewer = getattr(job, "reviewer", None)
    created = getattr(job, "created_at", None)
    expires = getattr(job, "expires_at", None)
    reviewed = getattr(job, "reviewed_at", None)

    return {
        "job": {
            "id": job.id,
            "title": job.title,
            "description": job.description,
            "location_city": job.location_city,
            "location_state": job.location_state,
            "work_type": job.work_type,
            "min_experience_years": (
                float(job.min_experience_years) if job.min_experience_years is not None else None
            ),
            "min_cgpa": (float(job.min_cgpa) if job.min_cgpa is not None else None),
            "required_skills": job.required_skills or [],
            "optional_skills": job.optional_skills or [],
            "status": job.status,
            "rejection_reason": job.rejection_reason,
            "reviewed_at": reviewed.isoformat() if reviewed else None,
            "reviewed_by_email": reviewer.email if reviewer else None,
            "created_at": created.isoformat() if created else None,
            "expires_at": expires.isoformat() if expires else None,
            "employer_id": job.employer_id,
        },
        "employer": (
            {
                "id": employer.id,
                "company_name": employer.company_name,
                "website": employer.website,
                "is_verified": bool(employer.is_verified),
                "location_city": employer.location_city,
                "location_state": employer.location_state,
            }
            if employer
            else None
        ),
    }


def _transition_job_from_pending(
    db: Session, job_id: int, new_status: str, admin_user, reason: str | None = None
) -> Job:
    job = db.scalars(select(Job).where(Job.id == job_id)).first()
    if not job:
        raise HTTPException(status_code=404, detail="Job not found")
    if getattr(job, "status", None) != "pending":
        # A well-formed request that conflicts with the row's current state is a 409
        # per the AGENTS.md contract (400 is for a malformed request).
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Job is not pending (current status: {getattr(job, 'status', None)})",
        )
    job.status = new_status  # type: ignore[assignment]
    if reason is not None:
        job.rejection_reason = reason  # type: ignore[assignment]
    job.reviewed_by = admin_user.id  # type: ignore[assignment]
    job.reviewed_at = utcnow()  # type: ignore[assignment]
    _write_audit(
        db,
        action=f"admin_job_{new_status}",
        target_type="Job",
        target_id=job_id,
        user_id=admin_user.id,
        details={"new_status": new_status, "reason": reason},
        commit=False,
    )
    try:
        db.commit()
    except Exception:
        db.rollback()
        raise
    db.refresh(job)
    logger.info(f"Admin {admin_user.email} set job {job_id} status={new_status}")
    return job


@router.post("/api/admin/jobs/{job_id}/approve")
def admin_approve_job(
    job_id: int,
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("admin"))],
):
    """Approve a pending job and dispatch saved-search alerts inside the request."""
    job = _transition_job_from_pending(db, job_id, "approved", current_user)
    approved_id = job.id
    approved_status = job.status
    dispatch_job_alerts_for_approved_job(approved_id, db=db)
    return {"id": approved_id, "status": approved_status}


@router.post("/api/admin/jobs/{job_id}/reject")
def admin_reject_job(
    job_id: int,
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("admin"))],
    payload: Annotated[JobRejectBody | None, Body()] = None,
):
    """Reject a pending job (optional ``{"reason": ...}`` body)."""
    raw_reason = payload.reason.strip() if payload and payload.reason else ""
    reason = raw_reason or None
    job = _transition_job_from_pending(db, job_id, "rejected", current_user, reason=reason)
    return {"id": job.id, "status": job.status}


# ============================================================
# CREDITS
# ============================================================


@router.get(
    "/api/admin/credits/transactions",
    dependencies=[Depends(require_role("admin"))],
)
def admin_list_credit_transactions(
    db: Annotated[Session, Depends(get_db)],
    skip: int = 0,
    limit: int = 20,
    search: Annotated[str | None, Query(description="Filter by user email")] = None,
    applicant_id: Annotated[int | None, Query(description="Filter by exact applicant ID")] = None,
    user_id: Annotated[int | None, Query(description="Filter by exact user ID")] = None,
):
    """Paginated credit transactions, newest first, with optional exact
    applicant/user ID or user-email search filter."""
    skip, limit = _clamp_pagination(skip, limit)
    stmt = (
        select(
            CreditTransaction, User.email.label("user_email"), Applicant.id.label("applicant_id")
        )
        .join(CreditAccount, CreditTransaction.account_id == CreditAccount.id)
        .join(Applicant, CreditAccount.applicant_id == Applicant.id)
        .join(User, Applicant.user_id == User.id)
    )
    if applicant_id is not None:
        stmt = stmt.where(Applicant.id == applicant_id)
    if user_id is not None:
        stmt = stmt.where(User.id == user_id)
    if search and search.strip():
        pattern = f"%{_escape_like(search.strip())}%"
        # Explicit escape char: the search text is data, not a wildcard pattern.
        stmt = stmt.where(User.email.ilike(pattern, escape="\\"))
    total = db.scalar(select(func.count()).select_from(stmt.subquery())) or 0
    rows = db.execute(stmt.order_by(desc(CreditTransaction.id)).offset(skip).limit(limit)).all()
    transactions = []
    for tx, user_email, row_applicant_id in rows:
        created = getattr(tx, "created_at", None)
        transactions.append(
            {
                "id": tx.id,
                "transaction_type": getattr(tx, "transaction_type", None),
                "amount": getattr(tx, "amount", None),
                "balance_after": getattr(tx, "balance_after", None),
                "activity_type": getattr(tx, "activity_type", None),
                "description": getattr(tx, "description", None),
                "account_id": getattr(tx, "account_id", None),
                "applicant_id": row_applicant_id,
                "user_email": user_email,
                "created_at": created.isoformat() if created else None,
            }
        )
    response: dict = {"transactions": transactions, "total": total}
    if applicant_id is not None or user_id is not None:
        resolved_applicant_id = applicant_id
        if resolved_applicant_id is not None and user_id is not None:
            resolved_applicant_id = db.scalar(
                select(Applicant.id).where(
                    Applicant.id == resolved_applicant_id, Applicant.user_id == user_id
                )
            )
        elif resolved_applicant_id is None and user_id is not None:
            applicant = latest_applicant_for_user(db, user_id)
            resolved_applicant_id = applicant.id if applicant is not None else None

        current_credits = None
        if resolved_applicant_id is not None:
            account = db.scalars(
                select(CreditAccount).where(CreditAccount.applicant_id == resolved_applicant_id)
            ).first()
            if account is not None:
                current_credits = account.current_credits
        response["current_credits"] = current_credits
    return response


@router.post("/api/admin/credits/adjust")
def admin_adjust_credits(
    payload: AdminCreditAdjustment,
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("admin"))],
):
    """Manual credit adjustment for a user.

    Uses :meth:`CreditService.add_bonus_credits` — the same bonus-transaction
    path the student ``/api/credits/upgrade`` flow writes — so the balance
    update and the transaction row stay consistent.

    The balance change and its :class:`AuditLog` row are committed as one
    transaction: the service only flushes, so an audit write that fails rolls the
    adjustment back instead of leaving it applied but unaudited.
    """
    from ..core.credit_service import CreditService, commit_credits

    applicant = db.scalars(select(Applicant).where(Applicant.id == payload.applicant_id)).first()
    if not applicant:
        raise HTTPException(status_code=404, detail="Applicant not found")

    service = CreditService(db)
    account = service.get_or_create_account(applicant.id)
    # A read of `account.current_credits` is advisory: another request can spend
    # between the read and the write, and add_bonus_credits applies a signed
    # delta with an unconditional UPDATE. Lock the row with a no-op UPDATE whose
    # WHERE clause is the balance floor, then apply the delta under that lock.
    # rowcount 0 means the floor was crossed in the database, not in a stale ORM
    # object, and is a malformed adjustment (400).
    locked = db.execute(
        update(CreditAccount)
        .where(
            CreditAccount.id == account.id,
            func.coalesce(CreditAccount.current_credits, 0) + payload.amount >= 0,
        )
        .values(id=CreditAccount.id)
        .execution_options(synchronize_session=False)
    ).rowcount
    if not locked:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Adjustment would make the balance negative",
        )
    try:
        transaction = service.add_bonus_credits(
            applicant.id,
            payload.amount,
            admin_email=getattr(current_user, "email", "admin"),
            reason=payload.reason,
        )
        _write_audit(
            db,
            action="admin_credit_adjust",
            target_type="CreditAccount",
            target_id=account.id,
            user_id=current_user.id,
            details={
                "applicant_id": applicant.id,
                "amount": payload.amount,
                "reason": payload.reason,
                "balance_after": getattr(account, "current_credits", None),
            },
            commit=False,
        )
        commit_credits(db, context=f"admin credit adjustment for applicant {applicant.id}")
    except Exception:
        db.rollback()
        logger.error(
            "Admin credit adjustment for applicant %s failed; rolled back",
            applicant.id,
            exc_info=True,
        )
        raise
    db.refresh(account)
    logger.info(
        f"Admin {current_user.email} adjusted credits for applicant {applicant.id} by {payload.amount}"
    )
    created = getattr(transaction, "created_at", None)
    return {
        "applicant_id": applicant.id,
        "current_credits": getattr(account, "current_credits", None),
        "transaction": {
            "id": transaction.id,
            "transaction_type": getattr(transaction, "transaction_type", None),
            "amount": getattr(transaction, "amount", None),
            "balance_after": getattr(transaction, "balance_after", None),
            "activity_type": getattr(transaction, "activity_type", None),
            "description": getattr(transaction, "description", None),
            "created_at": created.isoformat() if created else None,
        },
    }


# ============================================================
# CONFIG + AUDIT LOGS
# ============================================================


@router.get("/api/admin/config", dependencies=[Depends(require_role("admin"))])
def admin_list_config(
    db: Annotated[Session, Depends(get_db)],
):
    """Read-only list of SystemConfiguration key/value entries."""
    entries = db.scalars(select(SystemConfiguration).order_by(SystemConfiguration.key.asc())).all()
    return {
        "config": [
            {
                "key": e.key,
                "value": e.value,
                "description": e.description,
                "category": e.category,
                "updated_by": e.updated_by,
            }
            for e in entries
        ]
    }


@router.get("/api/admin/audit-logs", dependencies=[Depends(require_role("admin"))])
def admin_list_audit_logs(
    db: Annotated[Session, Depends(get_db)],
    skip: int = 0,
    limit: int = 20,
    actor: Annotated[int | None, Query(description="Filter by user id")] = None,
    action: Annotated[str | None, Query(description="Filter by action name")] = None,
):
    """Paginated audit logs, newest first, filterable by actor or action."""
    skip, limit = _clamp_pagination(skip, limit)
    stmt = select(AuditLog)
    if actor is not None:
        stmt = stmt.where(AuditLog.user_id == actor)
    if action:
        stmt = stmt.where(AuditLog.action == action)
    total = db.scalar(select(func.count()).select_from(stmt.subquery())) or 0
    rows = db.scalars(stmt.order_by(desc(AuditLog.id)).offset(skip).limit(limit)).all()
    return {
        "logs": [
            {
                "id": r.id,
                "action": r.action,
                "target_type": r.target_type,
                "target_id": r.target_id,
                "user_id": r.user_id,
                "details": r.details,
                "created_at": r.created_at.isoformat() if r.created_at else None,
            }
            for r in rows
        ],
        "total": total,
    }
