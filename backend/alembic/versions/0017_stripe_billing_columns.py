"""stripe billing columns on credit_accounts

Adds:
* ``credit_accounts.stripe_customer_id`` — nullable ``String(255)``, indexed.
* ``credit_accounts.stripe_subscription_id`` — nullable ``String(255)``, indexed.
* ``credit_accounts.subscription_status`` — nullable ``String(50)``.

Idempotent: guarded with column/index checks so a database created via
``create_all`` from the current models can still be stamped and upgraded.
Uses ``op.batch_alter_table`` for SQLite and PostgreSQL compatibility.

Revision ID: 0017
Revises: 0016
Create Date: 2026-12-17 00:00:00.000000

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0017"
down_revision: str | Sequence[str] | None = "0016"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _has_column(bind, table: str, column: str) -> bool:
    return column in {c["name"] for c in sa.inspect(bind).get_columns(table)}


def _has_index(bind, table: str, index_name: str) -> bool:
    return index_name in {idx["name"] for idx in sa.inspect(bind).get_indexes(table)}


def upgrade() -> None:
    bind = op.get_bind()

    needs_customer = not _has_column(bind, "credit_accounts", "stripe_customer_id")
    needs_subscription = not _has_column(bind, "credit_accounts", "stripe_subscription_id")
    needs_status = not _has_column(bind, "credit_accounts", "subscription_status")
    needs_customer_idx = not _has_index(
        bind, "credit_accounts", "ix_credit_accounts_stripe_customer_id"
    )
    needs_sub_idx = not _has_index(
        bind, "credit_accounts", "ix_credit_accounts_stripe_subscription_id"
    )

    if (
        needs_customer
        or needs_subscription
        or needs_status
        or needs_customer_idx
        or needs_sub_idx
    ):
        with op.batch_alter_table("credit_accounts", schema=None) as batch_op:
            if needs_customer:
                batch_op.add_column(
                    sa.Column("stripe_customer_id", sa.String(length=255), nullable=True)
                )
            if needs_subscription:
                batch_op.add_column(
                    sa.Column("stripe_subscription_id", sa.String(length=255), nullable=True)
                )
            if needs_status:
                batch_op.add_column(
                    sa.Column("subscription_status", sa.String(length=50), nullable=True)
                )
            if needs_customer_idx:
                batch_op.create_index(
                    "ix_credit_accounts_stripe_customer_id",
                    ["stripe_customer_id"],
                    unique=False,
                )
            if needs_sub_idx:
                batch_op.create_index(
                    "ix_credit_accounts_stripe_subscription_id",
                    ["stripe_subscription_id"],
                    unique=False,
                )


def downgrade() -> None:
    bind = op.get_bind()

    has_customer_idx = _has_index(
        bind, "credit_accounts", "ix_credit_accounts_stripe_customer_id"
    )
    has_sub_idx = _has_index(
        bind, "credit_accounts", "ix_credit_accounts_stripe_subscription_id"
    )
    has_customer = _has_column(bind, "credit_accounts", "stripe_customer_id")
    has_subscription = _has_column(bind, "credit_accounts", "stripe_subscription_id")
    has_status = _has_column(bind, "credit_accounts", "subscription_status")

    if has_customer_idx or has_sub_idx or has_customer or has_subscription or has_status:
        with op.batch_alter_table("credit_accounts", schema=None) as batch_op:
            if has_sub_idx:
                batch_op.drop_index("ix_credit_accounts_stripe_subscription_id")
            if has_customer_idx:
                batch_op.drop_index("ix_credit_accounts_stripe_customer_id")
            if has_status:
                batch_op.drop_column("subscription_status")
            if has_subscription:
                batch_op.drop_column("stripe_subscription_id")
            if has_customer:
                batch_op.drop_column("stripe_customer_id")
