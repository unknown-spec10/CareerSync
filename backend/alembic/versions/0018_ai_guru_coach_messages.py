"""add ai_guru_coach_messages table

Persists per-applicant AI Guru coaching chat turns across refreshes and
navigation, indexed on ``(applicant_id, id)`` for fast chronological hydration.

Idempotent: guarded with table/index checks so a database created via
``create_all`` from the current models can still be stamped and upgraded.

Revision ID: 0018
Revises: 0017
Create Date: 2026-12-18 00:00:00.000000

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0018"
down_revision: str | Sequence[str] | None = "0017"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _has_table(bind, table: str) -> bool:
    return table in set(sa.inspect(bind).get_table_names())


def _has_index(bind, table: str, index_name: str) -> bool:
    return index_name in {idx["name"] for idx in sa.inspect(bind).get_indexes(table)}


def upgrade() -> None:
    bind = op.get_bind()

    if not _has_table(bind, "ai_guru_coach_messages"):
        op.create_table(
            "ai_guru_coach_messages",
            sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
            sa.Column("applicant_id", sa.Integer(), nullable=False),
            sa.Column("role", sa.String(length=20), nullable=False),
            sa.Column("text", sa.Text(), nullable=False),
            sa.Column("created_at", sa.DateTime(), nullable=False),
            sa.ForeignKeyConstraint(["applicant_id"], ["applicants.id"], ondelete="CASCADE"),
            sa.PrimaryKeyConstraint("id"),
        )

    if not _has_index(bind, "ai_guru_coach_messages", "ix_ai_guru_coach_messages_applicant_id"):
        op.create_index(
            "ix_ai_guru_coach_messages_applicant_id",
            "ai_guru_coach_messages",
            ["applicant_id"],
            unique=False,
        )
    if not _has_index(bind, "ai_guru_coach_messages", "ix_ai_guru_coach_messages_applicant_id_id"):
        op.create_index(
            "ix_ai_guru_coach_messages_applicant_id_id",
            "ai_guru_coach_messages",
            ["applicant_id", "id"],
            unique=False,
        )


def downgrade() -> None:
    bind = op.get_bind()

    if _has_table(bind, "ai_guru_coach_messages"):
        for idx in (
            "ix_ai_guru_coach_messages_applicant_id_id",
            "ix_ai_guru_coach_messages_applicant_id",
        ):
            if _has_index(bind, "ai_guru_coach_messages", idx):
                op.drop_index(idx, table_name="ai_guru_coach_messages")
        op.drop_table("ai_guru_coach_messages")
