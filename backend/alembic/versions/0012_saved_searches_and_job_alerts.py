"""saved_searches and job_alert_notifications tables

Adds:
* ``saved_searches`` — named per-student job filter sets (``q``, ``location``,
  ``work_type``, ``sort``) with an ``alerts_enabled`` subscription flag.
* ``job_alert_notifications`` — persisted per-student in-app job alerts created
  when a matching job is approved, deduplicated on ``(user_id, job_id)``.

Idempotent: guarded with table/index checks so a database created via
``create_all`` from the current models can still be stamped and upgraded.

Revision ID: 0012
Revises: 0011
Create Date: 2026-12-17 00:00:00.000000

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0012"
down_revision: str | Sequence[str] | None = "0011"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _has_table(bind, table: str) -> bool:
    return table in set(sa.inspect(bind).get_table_names())


def _has_index(bind, table: str, index_name: str) -> bool:
    return index_name in {idx["name"] for idx in sa.inspect(bind).get_indexes(table)}


def upgrade() -> None:
    bind = op.get_bind()

    if not _has_table(bind, "saved_searches"):
        op.create_table(
            "saved_searches",
            sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
            sa.Column("user_id", sa.Integer(), nullable=False),
            sa.Column("name", sa.String(length=100), nullable=False),
            sa.Column("q", sa.String(length=200), nullable=True),
            sa.Column("location", sa.String(length=120), nullable=True),
            sa.Column("work_type", sa.String(length=50), nullable=True),
            sa.Column("sort", sa.String(length=32), nullable=True),
            sa.Column(
                "alerts_enabled",
                sa.Boolean(),
                nullable=False,
                server_default=sa.true(),
            ),
            sa.Column("created_at", sa.DateTime(), nullable=True),
            sa.Column("updated_at", sa.DateTime(), nullable=True),
            sa.ForeignKeyConstraint(["user_id"], ["users.id"], ondelete="CASCADE"),
            sa.PrimaryKeyConstraint("id"),
        )

    if not _has_index(bind, "saved_searches", "ix_saved_searches_user_id"):
        op.create_index("ix_saved_searches_user_id", "saved_searches", ["user_id"], unique=False)
    if not _has_index(bind, "saved_searches", "ix_saved_searches_alerts_enabled"):
        op.create_index(
            "ix_saved_searches_alerts_enabled",
            "saved_searches",
            ["alerts_enabled", "user_id"],
            unique=False,
        )

    if not _has_table(bind, "job_alert_notifications"):
        op.create_table(
            "job_alert_notifications",
            sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
            sa.Column("user_id", sa.Integer(), nullable=False),
            sa.Column("job_id", sa.Integer(), nullable=False),
            sa.Column("saved_search_id", sa.Integer(), nullable=True),
            sa.Column("title", sa.String(length=255), nullable=False),
            sa.Column("body", sa.Text(), nullable=False),
            sa.Column(
                "is_read",
                sa.Boolean(),
                nullable=False,
                server_default=sa.false(),
            ),
            sa.Column("created_at", sa.DateTime(), nullable=True),
            sa.Column("read_at", sa.DateTime(), nullable=True),
            sa.ForeignKeyConstraint(["user_id"], ["users.id"], ondelete="CASCADE"),
            sa.ForeignKeyConstraint(["job_id"], ["jobs.id"], ondelete="CASCADE"),
            sa.ForeignKeyConstraint(
                ["saved_search_id"], ["saved_searches.id"], ondelete="SET NULL"
            ),
            sa.PrimaryKeyConstraint("id"),
        )

    if not _has_index(bind, "job_alert_notifications", "ix_job_alert_notifications_user_id"):
        op.create_index(
            "ix_job_alert_notifications_user_id",
            "job_alert_notifications",
            ["user_id"],
            unique=False,
        )
    if not _has_index(bind, "job_alert_notifications", "ix_job_alert_notifications_job_id"):
        op.create_index(
            "ix_job_alert_notifications_job_id",
            "job_alert_notifications",
            ["job_id"],
            unique=False,
        )
    if not _has_index(bind, "job_alert_notifications", "ix_job_alert_notifications_saved_search_id"):
        op.create_index(
            "ix_job_alert_notifications_saved_search_id",
            "job_alert_notifications",
            ["saved_search_id"],
            unique=False,
        )
    if not _has_index(bind, "job_alert_notifications", "uq_job_alert_notifications_user_job"):
        op.create_index(
            "uq_job_alert_notifications_user_job",
            "job_alert_notifications",
            ["user_id", "job_id"],
            unique=True,
        )
    if not _has_index(
        bind, "job_alert_notifications", "ix_job_alert_notifications_user_unread_created"
    ):
        op.create_index(
            "ix_job_alert_notifications_user_unread_created",
            "job_alert_notifications",
            ["user_id", "is_read", "created_at"],
            unique=False,
        )


def downgrade() -> None:
    bind = op.get_bind()

    if _has_table(bind, "job_alert_notifications"):
        for idx in (
            "ix_job_alert_notifications_user_unread_created",
            "uq_job_alert_notifications_user_job",
            "ix_job_alert_notifications_saved_search_id",
            "ix_job_alert_notifications_job_id",
            "ix_job_alert_notifications_user_id",
        ):
            if _has_index(bind, "job_alert_notifications", idx):
                op.drop_index(idx, table_name="job_alert_notifications")
        op.drop_table("job_alert_notifications")

    if _has_table(bind, "saved_searches"):
        for idx in (
            "ix_saved_searches_alerts_enabled",
            "ix_saved_searches_user_id",
        ):
            if _has_index(bind, "saved_searches", idx):
                op.drop_index(idx, table_name="saved_searches")
        op.drop_table("saved_searches")
