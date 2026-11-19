from typing import Any, List, Optional
import datetime

from sqlalchemy import (
    Integer, String, DateTime, JSON, Boolean, Enum,
    ForeignKey, Index,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from .base import Base
from ..core.time import utcnow


# ============================================================
# CREDIT SYSTEM & QUOTA MANAGEMENT
# ============================================================

class CreditAccount(Base):
    """Tracks interview credits for each applicant"""
    __tablename__ = 'credit_accounts'

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    applicant_id: Mapped[int] = mapped_column(Integer, ForeignKey('applicants.id', ondelete='CASCADE'), nullable=False, unique=True, index=True)

    # Credit balance
    current_credits: Mapped[int] = mapped_column(Integer, default=60, nullable=False)  # Default 60 credits
    total_earned: Mapped[int] = mapped_column(Integer, default=60, nullable=False)  # Lifetime earned
    total_spent: Mapped[int] = mapped_column(Integer, default=0, nullable=False)  # Lifetime spent

    # Refill tracking
    last_refill_at: Mapped[datetime.datetime] = mapped_column(DateTime, default=utcnow, nullable=False)
    next_refill_at: Mapped[datetime.datetime] = mapped_column(DateTime, nullable=False)  # Auto-calculated
    weekly_credit_limit: Mapped[int] = mapped_column(Integer, default=60, nullable=False)  # Configurable by admin

    # Premium status
    is_premium: Mapped[Optional[bool]] = mapped_column(Boolean, default=False)
    premium_expires_at: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime, nullable=True)

    # Admin adjustments
    admin_bonus_credits: Mapped[Optional[int]] = mapped_column(Integer, default=0)  # Admin can add bonus credits

    created_at: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime, default=utcnow)
    updated_at: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime, default=utcnow, onupdate=utcnow)

    # Relationships
    transactions: Mapped[List['CreditTransaction']] = relationship('CreditTransaction', back_populates='account', cascade='all, delete-orphan')
    usage_stats: Mapped[Optional['CreditUsageStats']] = relationship('CreditUsageStats', back_populates='account', uselist=False, cascade='all, delete-orphan')


class CreditTransaction(Base):
    """Log of all credit transactions"""
    __tablename__ = 'credit_transactions'

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    account_id: Mapped[int] = mapped_column(Integer, ForeignKey('credit_accounts.id', ondelete='CASCADE'), nullable=False, index=True)

    # Transaction details
    transaction_type: Mapped[str] = mapped_column(Enum('spend', 'refill', 'bonus', 'refund', name='transaction_type'), nullable=False, index=True)
    amount: Mapped[int] = mapped_column(Integer, nullable=False)  # Positive for earn, negative for spend
    balance_after: Mapped[int] = mapped_column(Integer, nullable=False)

    # Context
    activity_type: Mapped[Optional[str]] = mapped_column(Enum(
        'full_interview', 'micro_session', 'coding_question',
        'project_idea', 'weekly_refill', 'admin_adjustment',
        'learning_path_generation', 'recommendation_refresh',
        'refund', 'bonus_credits',
        name='activity_type'
    ), nullable=True, index=True)

    reference_id: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)  # Links to session/assessment ID
    reference_type: Mapped[Optional[str]] = mapped_column(String(50), nullable=True)  # 'interview_session', 'skill_assessment'

    description: Mapped[Optional[str]] = mapped_column(String(255), nullable=True)
    transaction_metadata: Mapped[Optional[Any]] = mapped_column(JSON, nullable=True)  # Additional context (renamed from metadata to avoid SQLAlchemy conflict)

    created_at: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime, default=utcnow, index=True)

    # Relationships
    account: Mapped[Optional['CreditAccount']] = relationship('CreditAccount', back_populates='transactions')

    __table_args__ = (
        Index('idx_account_type_date', 'account_id', 'activity_type', 'created_at'),
    )


class CreditUsageStats(Base):
    """Rolling usage statistics for rate limiting"""
    __tablename__ = 'credit_usage_stats'

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    account_id: Mapped[int] = mapped_column(Integer, ForeignKey('credit_accounts.id', ondelete='CASCADE'), nullable=False, unique=True, index=True)

    # Daily stats (reset at midnight)
    credits_used_today: Mapped[Optional[int]] = mapped_column(Integer, default=0)
    micro_sessions_today: Mapped[Optional[int]] = mapped_column(Integer, default=0)
    coding_questions_today: Mapped[Optional[int]] = mapped_column(Integer, default=0)
    last_daily_reset: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime, default=utcnow)

    # Weekly stats (reset every 7 days)
    credits_used_this_week: Mapped[Optional[int]] = mapped_column(Integer, default=0)
    full_interviews_this_week: Mapped[Optional[int]] = mapped_column(Integer, default=0)
    project_ideas_this_week: Mapped[Optional[int]] = mapped_column(Integer, default=0)
    last_weekly_reset: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime, default=utcnow)

    # Session timestamps for cooldowns
    last_full_interview_at: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime, nullable=True)
    last_micro_session_at: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime, nullable=True)
    last_coding_question_at: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime, nullable=True)

    updated_at: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime, default=utcnow, onupdate=utcnow)

    # Relationships
    account: Mapped[Optional['CreditAccount']] = relationship('CreditAccount', back_populates='usage_stats')
