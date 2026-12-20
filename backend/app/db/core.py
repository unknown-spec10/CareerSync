from __future__ import annotations

import datetime
from typing import Any

from sqlalchemy import (
    JSON,
    Boolean,
    DateTime,
    Enum,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    false,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from ..core.time import utcnow
from .base import Base

# ============================================================
# COMMON / CORE TABLES
# ============================================================


class User(Base):
    """Portal accounts (students, employers, and admins)"""

    __tablename__ = "users"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    email: Mapped[str] = mapped_column(String(255), unique=True, nullable=False, index=True)
    password_hash: Mapped[str] = mapped_column(String(255), nullable=False)
    role: Mapped[str | None] = mapped_column(
        Enum("student", "employer", "admin", name="user_role"), default="student"
    )
    name: Mapped[str | None] = mapped_column(String(200), nullable=True)
    phone: Mapped[str | None] = mapped_column(String(20), nullable=True)
    profile_picture_url: Mapped[str | None] = mapped_column(String(512), nullable=True)
    is_active: Mapped[bool | None] = mapped_column(Boolean, default=True)
    is_verified: Mapped[bool | None] = mapped_column(Boolean, default=False)
    # How this account signs in. 'password' accounts hold a real bcrypt hash;
    # provider accounts (google, later github/apple) hold the sentinel from
    # auth.OAUTH_PASSWORD_SENTINEL until the user sets a password. Keeping the
    # method on the row — rather than only inferring it from a provider id —
    # is what lets each login route decide whether it may serve this account.
    # Nullable matches the pre-Alembic shim's `ADD COLUMN` (which cannot add
    # NOT NULL without a table rebuild); every app write supplies the default.
    login_method: Mapped[str | None] = mapped_column(
        String(20), nullable=True, default="password", server_default="password"
    )
    # Stable subject id from the provider (Google `sub`). Null for password
    # accounts. A second linked provider needs a user_identities table; this
    # single column intentionally covers the one external provider we support.
    login_subject: Mapped[str | None] = mapped_column(String(255), nullable=True, index=True)
    verification_token: Mapped[str | None] = mapped_column(
        String(255), nullable=True, unique=True, index=True
    )
    verification_token_created_at: Mapped[datetime.datetime | None] = mapped_column(
        DateTime, nullable=True
    )
    # Verified primary email change flow: the active email stays unchanged until
    # the 6-digit code sent to pending_email is confirmed.
    pending_email: Mapped[str | None] = mapped_column(String(255), nullable=True, index=True)
    pending_email_token: Mapped[str | None] = mapped_column(
        String(255), nullable=True, unique=True, index=True
    )
    pending_email_created_at: Mapped[datetime.datetime | None] = mapped_column(
        DateTime, nullable=True
    )
    password_reset_token: Mapped[str | None] = mapped_column(
        String(255), nullable=True, unique=True, index=True
    )
    password_reset_expires: Mapped[datetime.datetime | None] = mapped_column(
        DateTime, nullable=True
    )
    # Set on password change/reset. JWTs issued before this instant are
    # rejected (see auth.get_current_user) so stolen tokens die with the
    # compromised credential.
    password_changed_at: Mapped[datetime.datetime | None] = mapped_column(DateTime, nullable=True)
    # 7-day deletion grace period: the account is deactivated immediately, a
    # cancellation link is emailed, and the row is only purged once the
    # deadline passes (see account_lifecycle.purge_due_scheduled_deletions).
    deletion_requested_at: Mapped[datetime.datetime | None] = mapped_column(DateTime, nullable=True)
    deletion_scheduled_for: Mapped[datetime.datetime | None] = mapped_column(
        DateTime, nullable=True, index=True
    )
    deletion_cancel_token_hash: Mapped[str | None] = mapped_column(String(64), nullable=True)
    created_at: Mapped[datetime.datetime | None] = mapped_column(DateTime, default=utcnow)
    updated_at: Mapped[datetime.datetime | None] = mapped_column(
        DateTime, default=utcnow, onupdate=utcnow
    )

    # Relationships
    applicant: Mapped[Applicant | None] = relationship(
        "Applicant", back_populates="user", uselist=False, cascade="all, delete-orphan"
    )
    employer: Mapped[Employer | None] = relationship(
        "Employer", back_populates="user", uselist=False, cascade="all, delete-orphan"
    )
    audit_logs: Mapped[list[AuditLog]] = relationship(
        "AuditLog", back_populates="user", cascade="all, delete-orphan"
    )
    human_reviews: Mapped[list[HumanReview]] = relationship(
        "HumanReview", back_populates="reviewer", foreign_keys="HumanReview.reviewer_id"
    )


class Applicant(Base):
    """Student profile (linked to uploads & parsed data)"""

    __tablename__ = "applicants"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    user_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=True, index=True
    )
    applicant_id: Mapped[str | None] = mapped_column(
        String(64), unique=True, index=True
    )  # Legacy compatibility
    display_name: Mapped[str | None] = mapped_column(String(200))
    location_city: Mapped[str | None] = mapped_column(String(100), index=True)
    location_state: Mapped[str | None] = mapped_column(String(100))
    country: Mapped[str | None] = mapped_column(String(100), default="India")
    preferred_locations: Mapped[Any | None] = mapped_column(
        JSON, nullable=True
    )  # Array of city/state
    job_preferences: Mapped[Any | None] = mapped_column(JSON, nullable=True)
    candidate_profile: Mapped[Any | None] = mapped_column(JSON, nullable=True)
    created_at: Mapped[datetime.datetime | None] = mapped_column(DateTime, default=utcnow)
    updated_at: Mapped[datetime.datetime | None] = mapped_column(
        DateTime, default=utcnow, onupdate=utcnow
    )

    # A user has at most one applicant profile. The index is partial because user_id is
    # nullable: legacy rows without an owner are allowed, two owned rows are not.
    # ensure_schema_shims() creates it for databases that predate this declaration.
    __table_args__ = (
        Index(
            "uq_applicants_user_id",
            "user_id",
            unique=True,
            sqlite_where=text("user_id IS NOT NULL"),
            postgresql_where=text("user_id IS NOT NULL"),
        ),
    )

    # Relationships
    user: Mapped[User | None] = relationship("User", back_populates="applicant")
    uploads: Mapped[list[Upload]] = relationship(
        "Upload", back_populates="applicant", cascade="all, delete-orphan"
    )
    parsed_record: Mapped[LLMParsedRecord | None] = relationship(
        "LLMParsedRecord", back_populates="applicant", uselist=False, cascade="all, delete-orphan"
    )
    job_recommendations: Mapped[list[JobRecommendation]] = relationship(
        "JobRecommendation", back_populates="applicant", cascade="all, delete-orphan"
    )
    job_applications: Mapped[list[JobApplication]] = relationship(
        "JobApplication", back_populates="applicant", cascade="all, delete-orphan"
    )
    human_reviews: Mapped[list[HumanReview]] = relationship(
        "HumanReview", back_populates="applicant", cascade="all, delete-orphan"
    )
    interview_sessions: Mapped[list[InterviewSession]] = relationship(
        "InterviewSession", back_populates="applicant", cascade="all, delete-orphan"
    )
    live_sessions: Mapped[list[LiveSession]] = relationship(
        "LiveSession", back_populates="applicant", cascade="all, delete-orphan"
    )
    ai_guru_coach_messages: Mapped[list[AiGuruCoachMessage]] = relationship(
        "AiGuruCoachMessage", back_populates="applicant", cascade="all, delete-orphan"
    )
    learning_paths: Mapped[list[LearningPath]] = relationship(
        "LearningPath", back_populates="applicant", cascade="all, delete-orphan"
    )
    credit_account: Mapped[CreditAccount | None] = relationship(
        "CreditAccount", uselist=False, cascade="all, delete-orphan"
    )


class Upload(Base):
    """Store raw files & hashes"""

    __tablename__ = "uploads"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    applicant_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("applicants.id", ondelete="CASCADE"), nullable=False
    )
    file_name: Mapped[str | None] = mapped_column(String(255))
    file_type: Mapped[str | None] = mapped_column(
        Enum("resume", "marksheet", "other", name="file_type")
    )
    storage_path: Mapped[str | None] = mapped_column(String(1024))
    # Not globally unique: identical bytes are a legitimate upload for a *different*
    # applicant. Uniqueness is per applicant, declared below as a named index so a fresh
    # ``create_all`` database gets it without the startup shim (the shim keeps the same
    # name for databases created before this declaration). A global unique constraint
    # here made a second account's upload resolve to the first owner's applicant when
    # that parse had been accepted.
    file_hash: Mapped[str | None] = mapped_column(String(64))
    label: Mapped[str | None] = mapped_column(String(120), nullable=True)
    is_primary: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default=false(), nullable=False
    )
    archived_at: Mapped[datetime.datetime | None] = mapped_column(DateTime, nullable=True)
    ocr_used: Mapped[bool | None] = mapped_column(Boolean, default=False)
    created_at: Mapped[datetime.datetime | None] = mapped_column(DateTime, default=utcnow)

    # Relationships
    applicant: Mapped[Applicant | None] = relationship("Applicant", back_populates="uploads")

    __table_args__ = (
        # Name must match ensure_schema_shims()'s CREATE UNIQUE INDEX ... IF NOT EXISTS.
        # The composite starts with applicant_id, so it also serves applicant-only
        # lookups; the retired single-column index added write amplification only.
        Index(
            "uq_uploads_applicant_file_hash",
            "applicant_id",
            "file_hash",
            unique=True,
            sqlite_where=text("archived_at IS NULL"),
            postgresql_where=text("archived_at IS NULL"),
        ),
    )


# ============================================================
# JOB-SIDE TABLES (employer profile lives here)
# ============================================================


class Employer(Base):
    """Companies/Employers (linked to user accounts)"""

    __tablename__ = "employers"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    user_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("users.id", ondelete="SET NULL"), nullable=True, index=True
    )
    company_name: Mapped[str] = mapped_column(String(255), nullable=False)
    website: Mapped[str | None] = mapped_column(String(512), nullable=True)
    location_city: Mapped[str | None] = mapped_column(String(100))
    location_state: Mapped[str | None] = mapped_column(String(100))
    description: Mapped[str | None] = mapped_column(Text, nullable=True)
    logo_url: Mapped[str | None] = mapped_column(String(512), nullable=True)
    is_verified: Mapped[bool | None] = mapped_column(Boolean, default=False)
    created_at: Mapped[datetime.datetime | None] = mapped_column(DateTime, default=utcnow)
    updated_at: Mapped[datetime.datetime | None] = mapped_column(
        DateTime, default=utcnow, onupdate=utcnow
    )

    # Relationships
    user: Mapped[User | None] = relationship("User", back_populates="employer")
    # Deliberately no `delete-orphan`: deleting a user account must not silently take the
    # company's job listings with it, because each job cascades on to every applicant's
    # `job_applications` and `job_recommendations` rows. `admin_delete_user` refuses while
    # the employer still owns jobs; the FK cascade remains the DB-level backstop for a
    # deliberate, checked deletion.
    jobs: Mapped[list[Job]] = relationship("Job", back_populates="employer")


# ============================================================
# ADMIN / AUXILIARY TABLES (core-owned)
# ============================================================


class SecurityAttempt(Base):
    """Failed security-code attempts (verification / reset lockouts).

    DB-backed so brute-force lockouts hold across multiple workers/processes
    (the previous in-memory defaultdict was per-process and dilutable).
    Rows older than the attempt window are pruned on touch.
    """

    __tablename__ = "security_attempts"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    # Identity-scoped key: e.g. "verify:<email>", "reset:<ip>", "forgot:<email>"
    attempt_key: Mapped[str] = mapped_column(String(255), nullable=False)
    created_at: Mapped[datetime.datetime] = mapped_column(
        DateTime, default=utcnow, nullable=False, index=True
    )

    __table_args__ = (Index("ix_security_attempts_key_time", "attempt_key", "created_at"),)


class AuditLog(Base):
    """Generic LLM / pipeline logs and user action audit trail"""

    __tablename__ = "audit_logs"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    entity_type: Mapped[str | None] = mapped_column(String(50))  # 'applicant' or 'job' (legacy)
    entity_id: Mapped[int | None] = mapped_column(Integer, index=True)  # Legacy field
    action: Mapped[str | None] = mapped_column(String(100), index=True)
    payload: Mapped[Any | None] = mapped_column(JSON, nullable=True)  # Legacy field
    # New fields for user action auditing
    target_type: Mapped[str | None] = mapped_column(
        String(50), nullable=True
    )  # 'JobRecommendation' or 'Job'
    target_id: Mapped[int | None] = mapped_column(Integer, nullable=True, index=True)
    user_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("users.id", ondelete="SET NULL"), nullable=True, index=True
    )
    details: Mapped[Any | None] = mapped_column(JSON, nullable=True)  # New structured details
    created_at: Mapped[datetime.datetime | None] = mapped_column(
        DateTime, default=utcnow, index=True
    )

    # Relationships
    user: Mapped[User | None] = relationship("User", back_populates="audit_logs")


class SystemConfiguration(Base):
    """Admin-configurable system settings"""

    __tablename__ = "system_configurations"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    key: Mapped[str] = mapped_column(String(100), unique=True, nullable=False, index=True)
    value: Mapped[Any] = mapped_column(JSON, nullable=False)  # Flexible value storage
    description: Mapped[str | None] = mapped_column(Text, nullable=True)
    category: Mapped[str | None] = mapped_column(
        String(50), default="general"
    )  # 'credits', 'limits', 'costs', etc.

    updated_by: Mapped[str | None] = mapped_column(String(100), nullable=True)  # Admin email
    updated_at: Mapped[datetime.datetime | None] = mapped_column(
        DateTime, default=utcnow, onupdate=utcnow
    )

    __table_args__ = (Index("idx_category_key", "category", "key"),)
