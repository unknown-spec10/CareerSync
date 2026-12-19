import datetime
from typing import Any

from sqlalchemy import (
    JSON,
    Boolean,
    CheckConstraint,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from ..core.time import utcnow
from .base import Base

ATS_TYPES = ("greenhouse", "lever", "ashby")
EXPERIENCE_TIERS = ("intern", "fresher", "early_career", "experienced", "unknown")
WORKPLACE_TYPES = ("remote", "hybrid", "onsite", "unknown")


class TrackedCompany(Base):
    """A company whose public ATS board is ingested by the sync job."""

    __tablename__ = "tracked_companies"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    name: Mapped[str] = mapped_column(String(255), nullable=False)
    ats_type: Mapped[str] = mapped_column(String(20), nullable=False)
    board_token: Mapped[str] = mapped_column(String(255), nullable=False)
    region_hint: Mapped[str | None] = mapped_column(String(20), nullable=True)
    careers_url: Mapped[str | None] = mapped_column(String(512), nullable=True)
    employer_id: Mapped[int] = mapped_column(
        Integer,
        ForeignKey("employers.id", ondelete="CASCADE"),
        nullable=False,
        unique=True,
    )
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    last_synced_at: Mapped[datetime.datetime | None] = mapped_column(DateTime, nullable=True)
    last_sync_status: Mapped[str | None] = mapped_column(String(20), nullable=True)
    last_error: Mapped[str | None] = mapped_column(Text, nullable=True)
    consecutive_failures: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    # Empty-board guard state: two consecutive valid empty responses are required
    # before a previously populated board is allowed to deactivate its jobs.
    consecutive_empty_syncs: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    created_at: Mapped[datetime.datetime | None] = mapped_column(DateTime, default=utcnow)
    updated_at: Mapped[datetime.datetime | None] = mapped_column(
        DateTime, default=utcnow, onupdate=utcnow
    )

    employer: Mapped[Any] = relationship("Employer")
    external_sources: Mapped[list["ExternalJobSource"]] = relationship(
        "ExternalJobSource", back_populates="company"
    )

    __table_args__ = (
        UniqueConstraint("ats_type", "board_token", name="uq_tracked_companies_ats_token"),
        CheckConstraint(
            "ats_type IN ('greenhouse', 'lever', 'ashby')",
            name="ck_tracked_companies_ats_type",
        ),
        CheckConstraint(
            "last_sync_status IS NULL OR last_sync_status IN ('ok', 'error')",
            name="ck_tracked_companies_sync_status",
        ),
    )


class ExternalJobSource(Base):
    """1:1 external-source extension for a canonical ``jobs`` row.

    The canonical row owns visibility, matching, applications, learning paths and
    interview links; this table owns ingestion and ATS-specific fields.
    """

    __tablename__ = "external_job_sources"

    job_id: Mapped[int] = mapped_column(
        Integer,
        ForeignKey("jobs.id", ondelete="CASCADE"),
        primary_key=True,
    )
    company_id: Mapped[int | None] = mapped_column(
        Integer,
        ForeignKey("tracked_companies.id", ondelete="SET NULL"),
        nullable=True,
    )
    ats_type: Mapped[str] = mapped_column(String(20), nullable=False)
    board_token: Mapped[str] = mapped_column(String(255), nullable=False)
    external_job_id: Mapped[str] = mapped_column(String(255), nullable=False)
    apply_url: Mapped[str] = mapped_column(Text, nullable=False)
    department: Mapped[str | None] = mapped_column(String(255), nullable=True)
    locations: Mapped[list[str] | None] = mapped_column(JSON, nullable=True, default=list)
    workplace_type: Mapped[str] = mapped_column(String(20), default="unknown", nullable=False)
    description_html: Mapped[str | None] = mapped_column(Text, nullable=True)
    compensation_text: Mapped[str | None] = mapped_column(Text, nullable=True)
    is_india_eligible: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    experience_tier: Mapped[str] = mapped_column(String(20), default="unknown", nullable=False)
    posted_at: Mapped[datetime.datetime | None] = mapped_column(DateTime, nullable=True)
    first_seen_at: Mapped[datetime.datetime] = mapped_column(DateTime, nullable=False)
    last_seen_at: Mapped[datetime.datetime] = mapped_column(DateTime, nullable=False)
    content_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    created_at: Mapped[datetime.datetime | None] = mapped_column(DateTime, default=utcnow)
    updated_at: Mapped[datetime.datetime | None] = mapped_column(
        DateTime, default=utcnow, onupdate=utcnow
    )

    job: Mapped[Any] = relationship("Job")
    company: Mapped[Any] = relationship("TrackedCompany", back_populates="external_sources")

    __table_args__ = (
        UniqueConstraint(
            "ats_type",
            "board_token",
            "external_job_id",
            name="uq_external_job_sources_identity",
        ),
        Index("ix_external_job_sources_company_id", "company_id"),
        Index("ix_external_job_sources_active", "is_active"),
        CheckConstraint(
            "ats_type IN ('greenhouse', 'lever', 'ashby')",
            name="ck_external_job_sources_ats_type",
        ),
        CheckConstraint(
            "experience_tier IN ('intern', 'fresher', 'early_career', 'experienced', 'unknown')",
            name="ck_external_job_sources_experience_tier",
        ),
        CheckConstraint(
            "workplace_type IN ('remote', 'hybrid', 'onsite', 'unknown')",
            name="ck_external_job_sources_workplace_type",
        ),
    )
