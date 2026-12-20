from __future__ import annotations

import datetime
from typing import Any

from sqlalchemy import (
    JSON,
    Boolean,
    CheckConstraint,
    DateTime,
    Enum,
    Float,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    false,
    text,
    true,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from ..core.time import utcnow
from .base import LOCAL_EMBEDDING_DIM, Base, _vector_column


class JobEmbedding(Base):
    """Persisted job embedding generated asynchronously by worker."""

    __tablename__ = "job_embeddings"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    job_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("jobs.id", ondelete="CASCADE"), nullable=False, unique=True, index=True
    )
    embedding_vector: Mapped[list[float] | None] = _vector_column(
        LOCAL_EMBEDDING_DIM
    )  # vector(384) via pgvector
    embedding_provider: Mapped[str | None] = mapped_column(String(32), nullable=True)
    embedding_model: Mapped[str | None] = mapped_column(String(128), nullable=True)
    source_hash: Mapped[str | None] = mapped_column(String(64), nullable=True, index=True)
    created_at: Mapped[datetime.datetime | None] = mapped_column(DateTime, default=utcnow)
    updated_at: Mapped[datetime.datetime | None] = mapped_column(
        DateTime, default=utcnow, onupdate=utcnow
    )

    job: Mapped[Job | None] = relationship("Job")


class JobEmbeddingsCache(Base):
    """Cached job embeddings for the redesigned recommendation engine."""

    __tablename__ = "job_embeddings_cache"

    job_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("jobs.id", ondelete="CASCADE"), primary_key=True
    )
    source_hash: Mapped[str] = mapped_column(String(64), primary_key=True, default="")
    embedding: Mapped[list[float] | None] = _vector_column(
        LOCAL_EMBEDDING_DIM
    )  # vector(384) via pgvector
    computed_at: Mapped[datetime.datetime | None] = mapped_column(DateTime, default=utcnow)

    job: Mapped[Job | None] = relationship("Job")


# ============================================================
# JOB-SIDE TABLES
# ============================================================


class Job(Base):
    """Job postings (requires admin approval)"""

    __tablename__ = "jobs"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    employer_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("employers.id", ondelete="CASCADE"), nullable=False, index=True
    )
    title: Mapped[str | None] = mapped_column(String(255))
    description: Mapped[str | None] = mapped_column(Text)
    location_city: Mapped[str | None] = mapped_column(String(100), index=True)
    location_state: Mapped[str | None] = mapped_column(String(100))
    work_type: Mapped[str | None] = mapped_column(
        Enum("remote", "on-site", "hybrid", name="work_type")
    )
    min_experience_years: Mapped[float | None] = mapped_column(Float, default=0)
    min_cgpa: Mapped[float | None] = mapped_column(Float, nullable=True)
    required_skills: Mapped[Any | None] = mapped_column(
        JSON, nullable=True
    )  # Array of {"name", "level"}
    optional_skills: Mapped[Any | None] = mapped_column(JSON, nullable=True)
    status: Mapped[str | None] = mapped_column(
        Enum("pending", "approved", "rejected", "expired", name="job_status"),
        default="pending",
        index=True,
    )
    source_type: Mapped[str] = mapped_column(
        String(20), default="internal", server_default="internal", nullable=False, index=True
    )
    experience_tier: Mapped[str] = mapped_column(
        String(20), default="unknown", server_default="unknown", nullable=False
    )
    rejection_reason: Mapped[str | None] = mapped_column(Text, nullable=True)
    reviewed_by: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("users.id", ondelete="SET NULL"), nullable=True
    )
    reviewed_at: Mapped[datetime.datetime | None] = mapped_column(DateTime, nullable=True)
    created_at: Mapped[datetime.datetime | None] = mapped_column(DateTime, default=utcnow)
    updated_at: Mapped[datetime.datetime | None] = mapped_column(
        DateTime, default=utcnow, onupdate=utcnow
    )
    expires_at: Mapped[datetime.datetime | None] = mapped_column(DateTime, nullable=True)

    # Relationships
    employer: Mapped[Employer | None] = relationship("Employer", back_populates="jobs")
    reviewer: Mapped[User | None] = relationship("User", foreign_keys=[reviewed_by])
    meta: Mapped[JobMetadata | None] = relationship(
        "JobMetadata", back_populates="job", uselist=False, cascade="all, delete-orphan"
    )
    recommendations: Mapped[list[JobRecommendation]] = relationship(
        "JobRecommendation", back_populates="job", cascade="all, delete-orphan"
    )
    applications: Mapped[list[JobApplication]] = relationship(
        "JobApplication", back_populates="job", passive_deletes=True
    )
    learning_paths: Mapped[list[LearningPath]] = relationship(
        "LearningPath", back_populates="job", cascade="all, delete-orphan"
    )

    __table_args__ = (
        # ``/api/jobs`` filters on status and orders by created_at. The single-column
        # status index forced SQLite to sort the whole approved set into a temp B-tree;
        # this composite serves the filter and the order (13.9 ms -> 0.12 ms at 5,000
        # rows). The shim below creates the same name in databases that predate it.
        Index("ix_jobs_status_created_at", "status", "created_at"),
        CheckConstraint("source_type IN ('internal', 'external')", name="ck_jobs_source_type"),
    )


class JobMetadata(Base):
    """Job enrichment + embeddings"""

    __tablename__ = "job_metadata"

    job_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("jobs.id", ondelete="CASCADE"), primary_key=True
    )
    vector_store_id: Mapped[str | None] = mapped_column(String(128), nullable=True)
    tags: Mapped[Any | None] = mapped_column(JSON, nullable=True)  # ["ml", "backend"]
    popularity: Mapped[float | None] = mapped_column(Float, nullable=True)

    # Relationships
    job: Mapped[Job | None] = relationship("Job", back_populates="meta")


class JobRecommendation(Base):
    """System-generated job recommendations"""

    __tablename__ = "job_recommendations"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    applicant_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("applicants.id", ondelete="CASCADE"), nullable=False
    )
    job_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("jobs.id", ondelete="CASCADE"), nullable=False, index=True
    )
    score: Mapped[float | None] = mapped_column(Float)
    explain: Mapped[Any | None] = mapped_column(JSON, nullable=True)  # Structured explanation
    # Tracking pipeline vocabulary (kept in step with the frontend applications board).
    # Legacy DBs only defined the first three values; widening is handled by migration 0002.
    status: Mapped[str | None] = mapped_column(
        Enum(
            "recommended",
            "viewed",
            "dismissed",
            "applied",
            "interviewing",
            "offered",
            "accepted",
            "declined",
            "rejected",
            "withdrawn",
            name="job_rec_status",
        ),
        default="recommended",
    )
    created_at: Mapped[datetime.datetime | None] = mapped_column(DateTime, default=utcnow)

    score_breakdown: Mapped[Any | None] = mapped_column(JSON, nullable=True)
    explanation: Mapped[str | None] = mapped_column(Text, nullable=True)
    computed_at: Mapped[datetime.datetime | None] = mapped_column(DateTime, default=utcnow)
    engine_version: Mapped[str | None] = mapped_column(String(10), default="v2")
    is_saved: Mapped[bool | None] = mapped_column(Boolean, default=False)
    is_fallback: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    fallback_source: Mapped[str | None] = mapped_column(String(100), nullable=True)

    # Relationships
    applicant: Mapped[Applicant | None] = relationship(
        "Applicant", back_populates="job_recommendations"
    )
    job: Mapped[Job | None] = relationship("Job", back_populates="recommendations")

    __table_args__ = (
        # One row per (applicant, job). Declared here so a fresh create_all database
        # enforces it; the name must match ensure_schema_shims()'s CREATE UNIQUE INDEX
        # ... IF NOT EXISTS, which repairs databases created before this declaration.
        # It starts with applicant_id, so applicant-only lookups use it too; the
        # retired single-column index and the plain idx_applicant_job duplicate added
        # write amplification only (the shim drops the latter from existing databases).
        Index("uq_job_recommendations_applicant_job", "applicant_id", "job_id", unique=True),
    )


class UserFeedback(Base):
    """User interactions (clicks, applies, saves, dismissals) for personalization."""

    __tablename__ = "user_feedback"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    applicant_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("applicants.id", ondelete="CASCADE"), nullable=False, index=True
    )
    job_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("jobs.id", ondelete="CASCADE"), nullable=False, index=True
    )
    action_type: Mapped[str] = mapped_column(
        String(20), nullable=False
    )  # 'click', 'apply', 'dismiss', 'save'
    timestamp: Mapped[datetime.datetime | None] = mapped_column(DateTime, default=utcnow)

    applicant: Mapped[Applicant | None] = relationship("Applicant")
    job: Mapped[Job | None] = relationship("Job")


class JobApplication(Base):
    """Student applications to jobs"""

    __tablename__ = "job_applications"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    applicant_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("applicants.id", ondelete="CASCADE"), nullable=True
    )
    user_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=True
    )
    job_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("jobs.id", ondelete="SET NULL"), nullable=True, index=True
    )
    upload_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("uploads.id", ondelete="SET NULL"), nullable=True, index=True
    )
    external_title: Mapped[str | None] = mapped_column(String(255), nullable=True)
    external_company: Mapped[str | None] = mapped_column(String(255), nullable=True)
    external_url: Mapped[str | None] = mapped_column(String(1000), nullable=True)
    salary_range: Mapped[str | None] = mapped_column(String(120), nullable=True)
    interview_date: Mapped[datetime.datetime | None] = mapped_column(DateTime, nullable=True)
    student_notes: Mapped[str | None] = mapped_column(Text, nullable=True)
    cover_letter: Mapped[str | None] = mapped_column(Text, nullable=True)
    status: Mapped[str | None] = mapped_column(
        Enum(
            "saved",
            "in_progress",
            "applied",
            "under_review",
            "shortlisted",
            "interviewing",
            "offered",
            "accepted",
            "declined",
            "rejected",
            "withdrawn",
            name="job_app_status",
        ),
        default="applied",
        index=True,
    )
    employer_notes: Mapped[str | None] = mapped_column(Text, nullable=True)
    notes: Mapped[str | None] = mapped_column(Text, nullable=True)
    clicked_at: Mapped[datetime.datetime | None] = mapped_column(DateTime, nullable=True)
    applied_at: Mapped[datetime.datetime | None] = mapped_column(DateTime, default=utcnow)
    updated_at: Mapped[datetime.datetime | None] = mapped_column(
        DateTime, default=utcnow, onupdate=utcnow
    )

    # Relationships
    applicant: Mapped[Applicant | None] = relationship(
        "Applicant", back_populates="job_applications"
    )
    user: Mapped[User | None] = relationship("User")
    job: Mapped[Job | None] = relationship("Job", back_populates="applications")
    upload: Mapped[Upload | None] = relationship("Upload", foreign_keys=[upload_id])

    __table_args__ = (
        # Starts with applicant_id, so applicant-only lookups use it too; scoped
        # to non-null job_id so external applications (job_id IS NULL) are
        # unrestricted while duplicate internal applies still conflict.
        Index(
            "uq_applicant_job_application",
            "applicant_id",
            "job_id",
            unique=True,
            sqlite_where=text("job_id IS NOT NULL"),
            postgresql_where=text("job_id IS NOT NULL"),
        ),
        # Account-scoped tracking rows (bookmarks, external clicks, no-resume rows)
        # are unique per user/job; legacy rows without a user are left outside the
        # partial index until the backfill can assign one.
        Index(
            "uq_job_applications_user_job",
            "user_id",
            "job_id",
            unique=True,
            sqlite_where=text("user_id IS NOT NULL"),
            postgresql_where=text("user_id IS NOT NULL"),
        ),
        Index("idx_job_status", "job_id", "status"),
    )


# ============================================================
# ADMIN / AUXILIARY TABLES (job-owned review trail)
# ============================================================


class HumanReview(Base):
    """Human-in-loop corrections"""

    __tablename__ = "human_reviews"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    applicant_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("applicants.id", ondelete="CASCADE"), nullable=False, index=True
    )
    field: Mapped[str | None] = mapped_column(String(128))
    original_value: Mapped[str | None] = mapped_column(Text)
    corrected_value: Mapped[str | None] = mapped_column(Text)
    reviewer_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("users.id", ondelete="SET NULL"), nullable=True
    )
    reason: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime.datetime | None] = mapped_column(DateTime, default=utcnow)

    # Relationships
    applicant: Mapped[Applicant | None] = relationship("Applicant", back_populates="human_reviews")
    reviewer: Mapped[User | None] = relationship(
        "User", back_populates="human_reviews", foreign_keys=[reviewer_id]
    )


class SavedSearch(Base):
    """Named student job search filters with optional in-app alert subscription."""

    __tablename__ = "saved_searches"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    user_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    name: Mapped[str] = mapped_column(String(100), nullable=False)
    q: Mapped[str | None] = mapped_column(String(200), nullable=True)
    location: Mapped[str | None] = mapped_column(String(120), nullable=True)
    work_type: Mapped[str | None] = mapped_column(String(50), nullable=True)
    experience_tiers: Mapped[list[str] | None] = mapped_column(JSON, nullable=True)
    company_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("employers.id", ondelete="SET NULL"), nullable=True, index=True
    )
    sort: Mapped[str | None] = mapped_column(String(32), nullable=True, default="recent")
    alerts_enabled: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=True, server_default=true()
    )
    created_at: Mapped[datetime.datetime | None] = mapped_column(DateTime, default=utcnow)
    updated_at: Mapped[datetime.datetime | None] = mapped_column(
        DateTime, default=utcnow, onupdate=utcnow
    )

    user: Mapped[User | None] = relationship("User")
    company: Mapped[Employer | None] = relationship("Employer")

    __table_args__ = (Index("ix_saved_searches_alerts_enabled", "alerts_enabled", "user_id"),)


class JobAlertNotification(Base):
    """Persisted in-app job alert notification for a student when a matching job is approved."""

    __tablename__ = "job_alert_notifications"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    user_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    job_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("jobs.id", ondelete="CASCADE"), nullable=False, index=True
    )
    saved_search_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("saved_searches.id", ondelete="SET NULL"), nullable=True, index=True
    )
    title: Mapped[str] = mapped_column(String(255), nullable=False)
    body: Mapped[str] = mapped_column(Text, nullable=False)
    is_read: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=false()
    )
    created_at: Mapped[datetime.datetime | None] = mapped_column(DateTime, default=utcnow)
    read_at: Mapped[datetime.datetime | None] = mapped_column(DateTime, nullable=True)

    user: Mapped[User | None] = relationship("User")
    job: Mapped[Job | None] = relationship("Job")
    saved_search: Mapped[SavedSearch | None] = relationship("SavedSearch")

    __table_args__ = (
        Index("uq_job_alert_notifications_user_job", "user_id", "job_id", unique=True),
        Index(
            "ix_job_alert_notifications_user_unread_created",
            "user_id",
            "is_read",
            "created_at",
        ),
    )
