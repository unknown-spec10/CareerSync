"""add target-date pacing and study schedule columns to learning_paths

Adds three nullable columns to ``learning_paths``:

* ``target_completion_date`` — nullable ``Date`` holding the student's target
  finish date for pacing calculations and calendar export.
* ``weekly_study_hours`` — nullable ``Integer`` holding planned study hours per
  week.
* ``preferred_study_days`` — nullable ``JSON`` list of canonical lowercase
  weekday codes (``mon``..``sun``).

Idempotent: a database created by ``create_all`` from the current models may
already carry these columns, so each add is guarded. Uses
``op.batch_alter_table`` for SQLite compatibility.

Revision ID: 0016
Revises: 0015
Create Date: 2026-12-19 00:00:00.000000

"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "0016"
down_revision: Union[str, Sequence[str], None] = "0015"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

_TABLE = "learning_paths"


def _has_column(bind, table: str, column: str) -> bool:
    return column in {c["name"] for c in sa.inspect(bind).get_columns(table)}


def upgrade() -> None:
    bind = op.get_bind()
    needs_target_date = not _has_column(bind, _TABLE, "target_completion_date")
    needs_hours = not _has_column(bind, _TABLE, "weekly_study_hours")
    needs_days = not _has_column(bind, _TABLE, "preferred_study_days")
    if not needs_target_date and not needs_hours and not needs_days:
        return

    with op.batch_alter_table(_TABLE, schema=None) as batch_op:
        if needs_target_date:
            batch_op.add_column(sa.Column("target_completion_date", sa.Date(), nullable=True))
        if needs_hours:
            batch_op.add_column(sa.Column("weekly_study_hours", sa.Integer(), nullable=True))
        if needs_days:
            batch_op.add_column(sa.Column("preferred_study_days", sa.JSON(), nullable=True))


def downgrade() -> None:
    bind = op.get_bind()
    with op.batch_alter_table(_TABLE, schema=None) as batch_op:
        for column in (
            "preferred_study_days",
            "weekly_study_hours",
            "target_completion_date",
        ):
            if _has_column(bind, _TABLE, column):
                batch_op.drop_column(column)
