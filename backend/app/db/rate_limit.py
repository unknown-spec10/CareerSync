from sqlalchemy import String, Float
from sqlalchemy.orm import Mapped, mapped_column

from .base import Base


class RateLimitState(Base):
    """Shared AI rate limiting and circuit breaker state across instances."""
    __tablename__ = "rate_limit_state"

    name: Mapped[str] = mapped_column(String, primary_key=True)
    last_call_at: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    state: Mapped[str] = mapped_column(String, nullable=False, default="CLOSED")
    last_state_change: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    trial_start_time: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
