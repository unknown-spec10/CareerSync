"""credit idempotency

Adds ``credit_transactions.idempotency_key`` and its partial unique index
``(account_id, idempotency_key)``. A retried paid request with the same key
returns the original spend instead of debiting twice; ordinary NULL rows
(refills, refunds, admin adjustments) are unconstrained.

The upgrade is defensive about the column/index already existing. The bootstrap
converges a pre-Alembic database to the 0001 shape, stamps 0001 and then runs
this migration; a database built by ``create_all`` from the current models may
already carry both objects.

Revision ID: 0002
Revises: 0001
Create Date: 2026-11-25 02:48:00.891639

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = '0002'
down_revision: Union[str, Sequence[str], None] = '0001'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

_INDEX = 'uq_credit_transactions_account_idempotency'
_TABLE = 'credit_transactions'


def _has_column(bind, table: str, column: str) -> bool:
    return column in {c["name"] for c in sa.inspect(bind).get_columns(table)}


def _has_index(bind, table: str, name: str) -> bool:
    return name in {i["name"] for i in sa.inspect(bind).get_indexes(table)}


def upgrade() -> None:
    bind = op.get_bind()
    if not _has_column(bind, _TABLE, 'idempotency_key'):
        with op.batch_alter_table(_TABLE, schema=None) as batch_op:
            batch_op.add_column(
                sa.Column('idempotency_key', sa.String(length=128), nullable=True)
            )
    if not _has_index(bind, _TABLE, _INDEX):
        with op.batch_alter_table(_TABLE, schema=None) as batch_op:
            batch_op.create_index(
                _INDEX,
                ['account_id', 'idempotency_key'],
                unique=True,
                sqlite_where=sa.text('idempotency_key IS NOT NULL'),
                postgresql_where=sa.text('idempotency_key IS NOT NULL'),
            )


def downgrade() -> None:
    bind = op.get_bind()
    if _has_index(bind, _TABLE, _INDEX):
        with op.batch_alter_table(_TABLE, schema=None) as batch_op:
            batch_op.drop_index(
                _INDEX,
                sqlite_where=sa.text('idempotency_key IS NOT NULL'),
                postgresql_where=sa.text('idempotency_key IS NOT NULL'),
            )
    if _has_column(bind, _TABLE, 'idempotency_key'):
        with op.batch_alter_table(_TABLE, schema=None) as batch_op:
            batch_op.drop_column('idempotency_key')
