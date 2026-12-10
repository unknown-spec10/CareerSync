"""learning path generation source

Adds ``learning_paths.generation_source`` so a paid path that fell back to the
offline template (or used live YouTube results) stays auditable after the
response is gone. The column is NOT NULL with a server default of
``llm_generated``, so rows written before this revision are backfilled on
upgrade.

Idempotent: a database created by ``create_all`` from the current models may
already carry the column, and the bootstrap runs this migration after stamping a
legacy file at 0001.

Revision ID: 0005
Revises: 0004
Create Date: 2026-11-28 00:00:00.000000

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = '0005'
down_revision: Union[str, Sequence[str], None] = '0004'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

_TABLE = 'learning_paths'
_COLUMN = 'generation_source'
_DEFAULT = 'llm_generated'


def _has_column(bind, table: str, column: str) -> bool:
    return column in {c["name"] for c in sa.inspect(bind).get_columns(table)}


def upgrade() -> None:
    bind = op.get_bind()
    if _has_column(bind, _TABLE, _COLUMN):
        return
    with op.batch_alter_table(_TABLE, schema=None) as batch_op:
        batch_op.add_column(
            sa.Column(
                _COLUMN,
                sa.String(length=32),
                nullable=False,
                server_default=_DEFAULT,
            )
        )


def downgrade() -> None:
    bind = op.get_bind()
    if _has_column(bind, _TABLE, _COLUMN):
        with op.batch_alter_table(_TABLE, schema=None) as batch_op:
            batch_op.drop_column(_COLUMN)
