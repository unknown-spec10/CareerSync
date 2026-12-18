"""add pending primary email change columns to users

Adds ``pending_email`` (indexed), ``pending_email_token`` (unique, indexed),
and ``pending_email_created_at`` so users can verify a new primary email address
via a 6-digit code without overwriting ``users.email`` before confirmation.

Idempotent: a database created by ``create_all`` from the current models may
already carry these columns/indexes.

Revision ID: 0015
Revises: 0014
Create Date: 2026-12-18 00:00:00.000000

"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "0015"
down_revision: Union[str, Sequence[str], None] = "0014"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def _has_column(bind, table: str, column: str) -> bool:
    return column in {c["name"] for c in sa.inspect(bind).get_columns(table)}


def _has_index(bind, table: str, index_name: str) -> bool:
    return index_name in {idx["name"] for idx in sa.inspect(bind).get_indexes(table)}


def upgrade() -> None:
    bind = op.get_bind()
    with op.batch_alter_table("users", schema=None) as batch_op:
        if not _has_column(bind, "users", "pending_email"):
            batch_op.add_column(sa.Column("pending_email", sa.String(length=255), nullable=True))
        if not _has_column(bind, "users", "pending_email_token"):
            batch_op.add_column(
                sa.Column("pending_email_token", sa.String(length=255), nullable=True)
            )
        if not _has_column(bind, "users", "pending_email_created_at"):
            batch_op.add_column(sa.Column("pending_email_created_at", sa.DateTime(), nullable=True))
    if not _has_index(bind, "users", "ix_users_pending_email"):
        op.create_index("ix_users_pending_email", "users", ["pending_email"])
    if not _has_index(bind, "users", "ix_users_pending_email_token"):
        op.create_index(
            "ix_users_pending_email_token", "users", ["pending_email_token"], unique=True
        )


def downgrade() -> None:
    bind = op.get_bind()
    if _has_index(bind, "users", "ix_users_pending_email_token"):
        op.drop_index("ix_users_pending_email_token", table_name="users")
    if _has_index(bind, "users", "ix_users_pending_email"):
        op.drop_index("ix_users_pending_email", table_name="users")
    with op.batch_alter_table("users", schema=None) as batch_op:
        for column in (
            "pending_email_created_at",
            "pending_email_token",
            "pending_email",
        ):
            if _has_column(bind, "users", column):
                batch_op.drop_column(column)
