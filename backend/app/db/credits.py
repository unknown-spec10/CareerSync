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
    text,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from ..core.time import utcnow
from .base import Base

# ============================================================
# CREDIT SYSTEM & QUOTA MANAGEMENT
# ============================================================


class CreditAccount(Base):
    """Tracks interview credits for each applicant"""

    __tablename__ = "credit_accounts"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    applicant_id: Mapped[int] = mapped_column(
        Integer,
        ForeignKey("applicants.id", ondelete="CASCADE"),
        nullable=False,
        unique=True,
        index=True,
    )

    # Credit balance
    current_credits: Mapped[int] = mapped_column(
        Integer, default=60, nullable=False
    )  # Default 60 credits
    total_earned: Mapped[int] = mapped_column(
        Integer, default=60, nullable=False
    )  # Lifetime earned
    total_spent: Mapped[int] = mapped_column(Integer, default=0, nullable=False)  # Lifetime spent

    # Refill tracking
    last_refill_at: Mapped[datetime.datetime] = mapped_column(
        DateTime, default=utcnow, nullable=False
    )
    next_refill_at: Mapped[datetime.datetime] = mapped_column(
        DateTime, nullable=False
    )  # Auto-calculated
    weekly_credit_limit: Mapped[int] = mapped_column(
        Integer, default=60, nullable=False
    )  # Configurable by admin

    # Premium status & Stripe billing linkage
    is_premium: Mapped[bool | None] = mapped_column(Boolean, default=False)
    premium_expires_at: Mapped[datetime.datetime | None] = mapped_column(DateTime, nullable=True)
    stripe_customer_id: Mapped[str | None] = mapped_column(String(255), nullable=True, index=True)
    stripe_subscription_id: Mapped[str | None] = mapped_column(
        String(255), nullable=True, index=True
    )
    subscription_status: Mapped[str | None] = mapped_column(String(50), nullable=True)

    # Admin adjustments
    admin_bonus_credits: Mapped[int | None] = mapped_column(
        Integer, default=0
    )  # Admin can add bonus credits

    created_at: Mapped[datetime.datetime | None] = mapped_column(DateTime, default=utcnow)
    updated_at: Mapped[datetime.datetime | None] = mapped_column(
        DateTime, default=utcnow, onupdate=utcnow
    )

    # Relationships
    transactions: Mapped[list[CreditTransaction]] = relationship(
        "CreditTransaction", back_populates="account", cascade="all, delete-orphan"
    )
    usage_stats: Mapped[CreditUsageStats | None] = relationship(
        "CreditUsageStats", back_populates="account", uselist=False, cascade="all, delete-orphan"
    )


class CreditTransaction(Base):
    """Log of all credit transactions"""

    __tablename__ = "credit_transactions"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    # No index=True: ix_credit_transactions_account_created below starts with
    # account_id and serves every account-scoped read (including the covering
    # COUNT), so a single-column copy only added write amplification. Databases
    # built before the retirement are repaired by ensure_schema_shims().
    account_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("credit_accounts.id", ondelete="CASCADE"), nullable=False
    )

    # Transaction details
    transaction_type: Mapped[str] = mapped_column(
        Enum("spend", "refill", "bonus", "refund", name="transaction_type"),
        nullable=False,
        index=True,
    )
    amount: Mapped[int] = mapped_column(
        Integer, nullable=False
    )  # Positive for earn, negative for spend
    balance_after: Mapped[int] = mapped_column(Integer, nullable=False)

    # Context
    activity_type: Mapped[str | None] = mapped_column(
        Enum(
            "full_interview",
            "micro_session",
            "coding_question",
            "project_idea",
            "weekly_refill",
            "admin_adjustment",
            "learning_path_generation",
            "recommendation_refresh",
            "cover_letter_generation",
            "refund",
            "bonus_credits",
            name="activity_type",
        ),
        nullable=True,
        index=True,
    )

    reference_id: Mapped[int | None] = mapped_column(
        Integer, nullable=True
    )  # Links to session/assessment ID
    reference_type: Mapped[str | None] = mapped_column(
        String(50), nullable=True
    )  # 'interview_session', 'skill_assessment'

    # Client-supplied (or server-derived) idempotency key. The partial unique
    # index below is scoped to the account, so a retried paid request returns the
    # original spend instead of debiting twice. NULL rows (refills, refunds,
    # admin adjustments, and older callers) are not constrained.
    idempotency_key: Mapped[str | None] = mapped_column(String(128), nullable=True)

    description: Mapped[str | None] = mapped_column(String(255), nullable=True)
    transaction_metadata: Mapped[Any | None] = mapped_column(
        JSON, nullable=True
    )  # Additional context (renamed from metadata to avoid SQLAlchemy conflict)

    created_at: Mapped[datetime.datetime | None] = mapped_column(
        DateTime, default=utcnow, index=True
    )

    # Relationships
    account: Mapped[CreditAccount | None] = relationship(
        "CreditAccount", back_populates="transactions"
    )

    __table_args__ = (
        Index("idx_account_type_date", "account_id", "activity_type", "created_at"),
        # /api/credits/transactions filters account_id and orders by created_at. The
        # three-column index above cannot serve that order unless activity_type is
        # constrained, so SQLite sorted the account's history into a temp B-tree;
        # this composite serves both (0.66 ms -> 0.12 ms at 5,000 rows). The shim
        # below creates the same name in databases that predate it.
        Index("ix_credit_transactions_account_created", "account_id", "created_at"),
        # One spend per (account, idempotency key). Partial so the ordinary NULL
        # rows — refills, refunds, admin adjustments — are unconstrained.
        Index(
            "uq_credit_transactions_account_idempotency",
            "account_id",
            "idempotency_key",
            unique=True,
            sqlite_where=text("idempotency_key IS NOT NULL"),
            postgresql_where=text("idempotency_key IS NOT NULL"),
        ),
    )


class CreditUsageStats(Base):
    """Rolling usage statistics for rate limiting"""

    __tablename__ = "credit_usage_stats"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    account_id: Mapped[int] = mapped_column(
        Integer,
        ForeignKey("credit_accounts.id", ondelete="CASCADE"),
        nullable=False,
        unique=True,
        index=True,
    )

    # Daily stats (reset at midnight)
    credits_used_today: Mapped[int | None] = mapped_column(Integer, default=0)
    micro_sessions_today: Mapped[int | None] = mapped_column(Integer, default=0)
    coding_questions_today: Mapped[int | None] = mapped_column(Integer, default=0)
    last_daily_reset: Mapped[datetime.datetime | None] = mapped_column(DateTime, default=utcnow)

    # Weekly stats (reset every 7 days)
    credits_used_this_week: Mapped[int | None] = mapped_column(Integer, default=0)
    full_interviews_this_week: Mapped[int | None] = mapped_column(Integer, default=0)
    project_ideas_this_week: Mapped[int | None] = mapped_column(Integer, default=0)
    last_weekly_reset: Mapped[datetime.datetime | None] = mapped_column(DateTime, default=utcnow)

    # Session timestamps for cooldowns
    last_full_interview_at: Mapped[datetime.datetime | None] = mapped_column(
        DateTime, nullable=True
    )
    last_micro_session_at: Mapped[datetime.datetime | None] = mapped_column(DateTime, nullable=True)
    last_coding_question_at: Mapped[datetime.datetime | None] = mapped_column(
        DateTime, nullable=True
    )

    updated_at: Mapped[datetime.datetime | None] = mapped_column(
        DateTime, default=utcnow, onupdate=utcnow
    )

    # Relationships
    account: Mapped[CreditAccount | None] = relationship(
        "CreditAccount", back_populates="usage_stats"
    )
