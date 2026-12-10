"""llm call budget

Adds the durable daily LLM-call counter. The old counter lived in process
memory, so a Cloud Run cold start reset it; this table is shared by every
restart and instance and is consumed with a conditional UPDATE.

Idempotent: a database created by ``create_all`` from the current models may
already have the table, and the bootstrap runs this migration after stamping a
legacy file at 0001.

Revision ID: 0004
Revises: 0003
Create Date: 2026-11-25 03:30:00.000000

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = '0004'
down_revision: Union[str, Sequence[str], None] = '0003'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

_TABLE = 'llm_call_budget'


def _has_table(bind, name: str) -> bool:
    return sa.inspect(bind).has_table(name)


def upgrade() -> None:
    if _has_table(op.get_bind(), _TABLE):
        return
    op.create_table(
        _TABLE,
        sa.Column('day', sa.String(length=10), nullable=False),
        sa.Column('calls', sa.Integer(), nullable=False),
        sa.Column('updated_at', sa.DateTime(), nullable=False),
        sa.PrimaryKeyConstraint('day'),
    )


def downgrade() -> None:
    if _has_table(op.get_bind(), _TABLE):
        op.drop_table(_TABLE)
