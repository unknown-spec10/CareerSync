"""Add rate_limit_state table for cross-instance AI rate limiting.

Revision ID: 0008_rate_limit_state
Revises: 0007_security_attempts
Create Date: 2026-10-29

Shared pacing and circuit breaker state for LLM rate limiting across
autoscaled instances.
"""
from typing import Sequence, Union

from alembic import op
from sqlalchemy import text

revision: str = "0008_rate_limit_state"
down_revision: Union[str, None] = "0007_security_attempts"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    bind = op.get_bind()
    if bind.dialect.name == "postgresql":
        bind.execute(text("""
            CREATE TABLE IF NOT EXISTS rate_limit_state (
                name VARCHAR PRIMARY KEY,
                last_call_at DOUBLE PRECISION NOT NULL DEFAULT 0,
                state VARCHAR NOT NULL DEFAULT 'CLOSED',
                last_state_change DOUBLE PRECISION NOT NULL DEFAULT 0,
                trial_start_time DOUBLE PRECISION NOT NULL DEFAULT 0
            )
        """))
    # SQLite dev/test DBs get the table via Base.metadata.create_all.


def downgrade() -> None:
    bind = op.get_bind()
    if bind.dialect.name == "postgresql":
        bind.execute(text("DROP TABLE IF EXISTS rate_limit_state"))
