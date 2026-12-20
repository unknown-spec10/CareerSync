"""add job_preferences JSON column to applicants

Adds ``applicants.job_preferences`` (nullable JSON) to store structured student
job preferences (target roles, preferred locations, work types, experience tiers,
visa sponsorship, and optional minimum salary) alongside ``preferred_locations``.

Idempotent: guarded with a column check so databases created via ``create_all``
can still be stamped and upgraded. Uses ``op.batch_alter_table`` for SQLite
compatibility.

Revision ID: 0019
Revises: 0018
Create Date: 2026-12-20 00:00:00.000000
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0019"
down_revision: str | Sequence[str] | None = "0018"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _has_column(bind, table: str, column: str) -> bool:
    return column in {c["name"] for c in sa.inspect(bind).get_columns(table)}


def upgrade() -> None:
    bind = op.get_bind()
    if not _has_column(bind, "applicants", "job_preferences"):
        with op.batch_alter_table("applicants", schema=None) as batch_op:
            batch_op.add_column(sa.Column("job_preferences", sa.JSON(), nullable=True))


def downgrade() -> None:
    bind = op.get_bind()
    if _has_column(bind, "applicants", "job_preferences"):
        with op.batch_alter_table("applicants", schema=None) as batch_op:
            batch_op.drop_column("job_preferences")
