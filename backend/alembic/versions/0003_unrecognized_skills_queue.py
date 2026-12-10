"""unrecognized-skills queue

Moves the curation queue off ``backend/data/unrecognized_skills_review.jsonl``.
The container image is read-only there and ``/tmp`` is per-instance, so the file
silently lost rows on Cloud Run. The table is keyed by the normalized skill and
increments ``seen_count`` on every parse that still cannot map it.

Idempotent: a database created by ``create_all`` from the current models may
already have the table, and the bootstrap runs this migration after stamping a
legacy file at 0001.

Revision ID: 0003
Revises: 0002
Create Date: 2026-11-25 02:56:00.000000

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = '0003'
down_revision: Union[str, Sequence[str], None] = '0002'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

_TABLE = 'unrecognized_skills_queue'


def _has_table(bind, name: str) -> bool:
    return sa.inspect(bind).has_table(name)


def upgrade() -> None:
    if _has_table(op.get_bind(), _TABLE):
        return
    op.create_table(
        _TABLE,
        sa.Column('skill_normalized', sa.String(length=255), nullable=False),
        sa.Column('raw_example', sa.String(length=255), nullable=True),
        sa.Column('seen_count', sa.Integer(), nullable=False),
        sa.Column('first_seen_at', sa.DateTime(), nullable=False),
        sa.Column('last_seen_at', sa.DateTime(), nullable=False),
        sa.PrimaryKeyConstraint('skill_normalized'),
    )


def downgrade() -> None:
    if _has_table(op.get_bind(), _TABLE):
        op.drop_table(_TABLE)
