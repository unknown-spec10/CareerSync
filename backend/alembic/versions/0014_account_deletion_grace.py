"""add deletion grace-period columns to users

Adds ``deletion_requested_at``, ``deletion_scheduled_for`` (indexed, swept by
the purge job) and ``deletion_cancel_token_hash`` so self-service account
deletion can deactivate immediately, email a cancellation link, and purge after
the grace window.

Idempotent: a database created by ``create_all`` from the current models may
already carry these columns/index.

Revision ID: 0014
Revises: 0013
Create Date: 2026-12-18 00:00:00.000000

"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "0014"
down_revision: Union[str, Sequence[str], None] = "0013"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def _has_column(bind, table: str, column: str) -> bool:
    return column in {c["name"] for c in sa.inspect(bind).get_columns(table)}


def _has_index(bind, table: str, index_name: str) -> bool:
    return index_name in {idx["name"] for idx in sa.inspect(bind).get_indexes(table)}


def upgrade() -> None:
    bind = op.get_bind()
    with op.batch_alter_table("users", schema=None) as batch_op:
        if not _has_column(bind, "users", "deletion_requested_at"):
            batch_op.add_column(sa.Column("deletion_requested_at", sa.DateTime(), nullable=True))
        if not _has_column(bind, "users", "deletion_scheduled_for"):
            batch_op.add_column(sa.Column("deletion_scheduled_for", sa.DateTime(), nullable=True))
        if not _has_column(bind, "users", "deletion_cancel_token_hash"):
            batch_op.add_column(
                sa.Column("deletion_cancel_token_hash", sa.String(length=64), nullable=True)
            )
    if not _has_index(bind, "users", "ix_users_deletion_scheduled_for"):
        op.create_index("ix_users_deletion_scheduled_for", "users", ["deletion_scheduled_for"])


def downgrade() -> None:
    bind = op.get_bind()
    if _has_index(bind, "users", "ix_users_deletion_scheduled_for"):
        op.drop_index("ix_users_deletion_scheduled_for", table_name="users")
    with op.batch_alter_table("users", schema=None) as batch_op:
        for column in (
            "deletion_cancel_token_hash",
            "deletion_scheduled_for",
            "deletion_requested_at",
        ):
            if _has_column(bind, "users", column):
                batch_op.drop_column(column)
