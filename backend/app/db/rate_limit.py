import datetime

from sqlalchemy import DateTime, Float, Integer, String
from sqlalchemy.orm import Mapped, mapped_column

from ..core.time import utcnow
from .base import Base


class RateLimitState(Base):
    """Shared AI rate limiting and circuit breaker state across instances."""

    __tablename__ = "rate_limit_state"

    name: Mapped[str] = mapped_column(String, primary_key=True)
    last_call_at: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    state: Mapped[str] = mapped_column(String, nullable=False, default="CLOSED")
    last_state_change: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    trial_start_time: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)


class LlmCallBudget(Base):
    """Durable daily LLM-call ceiling, shared across restarts and instances."""

    __tablename__ = "llm_call_budget"

    # UTC YYYY-MM-DD. A string key sorts correctly and is identical on SQLite
    # and Postgres; a DATE column would need a dialect-specific cast in tests.
    day: Mapped[str] = mapped_column(String(10), primary_key=True)
    calls: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    updated_at: Mapped[datetime.datetime] = mapped_column(
        DateTime, nullable=False, default=utcnow, onupdate=utcnow
    )
