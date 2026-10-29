from sqlalchemy import Column, String, Float
from .base import Base


class RateLimitState(Base):
    """Shared AI rate limiting and circuit breaker state across instances."""
    __tablename__ = "rate_limit_state"

    name = Column(String, primary_key=True)
    last_call_at = Column(Float, nullable=False, default=0.0)
    state = Column(String, nullable=False, default="CLOSED")
    last_state_change = Column(Float, nullable=False, default=0.0)
    trial_start_time = Column(Float, nullable=False, default=0.0)
