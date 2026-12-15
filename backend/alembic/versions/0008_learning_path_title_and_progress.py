"""learning path title and item completion tracking

Adds two columns to ``learning_paths``:

* ``title`` — nullable ``String(160)`` holding the generated or student-edited
  descriptive title (legacy rows stay ``NULL`` and receive a readable fallback
  at serialization time).
* ``completed_items`` — non-null ``JSON`` list of completed item keys
  (``milestone:{idx}``, ``topic:{idx}``, ``course:{idx}``, ``project:{idx}``,
  ``practice:{idx}``), backfilled to ``[]`` for existing rows.

Idempotent: a database created by ``create_all`` from the current models may
already carry these columns, so each add is guarded. Uses
``op.batch_alter_table`` for SQLite compatibility.

Revision ID: 0008
Revises: 0007
Create Date: 2026-12-14 00:00:00.000000

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = '0008'
down_revision: Union[str, Sequence[str], None] = '0007'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

_TABLE = 'learning_paths'


def _has_column(bind, table: str, column: str) -> bool:
    return column in {c["name"] for c in sa.inspect(bind).get_columns(table)}


def upgrade() -> None:
    bind = op.get_bind()
    needs_title = not _has_column(bind, _TABLE, 'title')
    needs_completed = not _has_column(bind, _TABLE, 'completed_items')
    if not needs_title and not needs_completed:
        return

    with op.batch_alter_table(_TABLE, schema=None) as batch_op:
        if needs_title:
            batch_op.add_column(sa.Column('title', sa.String(length=160), nullable=True))
        if needs_completed:
            batch_op.add_column(
                sa.Column(
                    'completed_items',
                    sa.JSON(),
                    nullable=False,
                    server_default=sa.text("'[]'"),
                )
            )


def downgrade() -> None:
    bind = op.get_bind()
    with op.batch_alter_table(_TABLE, schema=None) as batch_op:
        for column in ('completed_items', 'title'):
            if _has_column(bind, _TABLE, column):
                batch_op.drop_column(column)
