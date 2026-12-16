"""add pause lifecycle columns to live_sessions

Adds ``paused_at`` and ``paused_total_sec`` to ``live_sessions`` so active
interviews can pause and resume without burning the countdown clock.

Types mirror ``app/db/live_interview.py`` exactly; the parity test compares the
migrated schema against ``create_all``.

Idempotent: a database created by ``create_all`` from the current models may
already carry these columns, so each add is guarded.

Revision ID: 0010
Revises: 0009
Create Date: 2026-12-16 00:00:00.000000

"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "0010"
down_revision: Union[str, Sequence[str], None] = "0009"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def _has_column(bind, table: str, column: str) -> bool:
    return column in {c["name"] for c in sa.inspect(bind).get_columns(table)}


def upgrade() -> None:
    bind = op.get_bind()
    with op.batch_alter_table("live_sessions", schema=None) as batch_op:
        if not _has_column(bind, "live_sessions", "paused_at"):
            batch_op.add_column(sa.Column("paused_at", sa.DateTime(), nullable=True))
        if not _has_column(bind, "live_sessions", "paused_total_sec"):
            batch_op.add_column(
                sa.Column("paused_total_sec", sa.Integer(), nullable=False, server_default="0")
            )


def downgrade() -> None:
    bind = op.get_bind()
    with op.batch_alter_table("live_sessions", schema=None) as batch_op:
        for column in ("paused_total_sec", "paused_at"):
            if _has_column(bind, "live_sessions", column):
                batch_op.drop_column(column)
