"""live interview role context and interview mode

Adds the role-first interview contract:

* ``live_problems.mode`` — ``coding`` or ``discussion`` (plain String: no
  native Postgres enum). Backfill is ``coding``, which is what every existing
  bank row is.
* ``live_sessions.mode`` — copied from the chosen problem at create time.
* ``live_sessions.job_id`` — nullable FK with ``ON DELETE SET NULL`` so deleting
  a job never deletes (or rewrites) an interview that mentioned it.
* ``live_sessions.role_source`` / ``role_title`` / ``role_context`` — the role
  *snapshot* (source, denormalised title, and the JSON the prompts read).

Types mirror ``app/db/live_interview.py`` exactly; the parity test compares the
migrated schema against ``create_all``.

Idempotent: a database created by ``create_all`` from the current models may
already carry these columns, so each add is guarded.

Revision ID: 0007
Revises: 0006
Create Date: 2026-12-13 00:00:00.000000

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = '0007'
down_revision: Union[str, Sequence[str], None] = '0006'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

_INDEX = 'ix_live_sessions_job_id'


def _has_column(bind, table: str, column: str) -> bool:
    return column in {c["name"] for c in sa.inspect(bind).get_columns(table)}


def _has_index(bind, table: str, index: str) -> bool:
    return index in {i["name"] for i in sa.inspect(bind).get_indexes(table)}


def upgrade() -> None:
    bind = op.get_bind()

    if not _has_column(bind, 'live_problems', 'mode'):
        with op.batch_alter_table('live_problems', schema=None) as batch_op:
            batch_op.add_column(
                sa.Column('mode', sa.String(length=20), nullable=False, server_default='coding')
            )

    with op.batch_alter_table('live_sessions', schema=None) as batch_op:
        if not _has_column(bind, 'live_sessions', 'mode'):
            batch_op.add_column(
                sa.Column('mode', sa.String(length=20), nullable=False, server_default='coding')
            )
        if not _has_column(bind, 'live_sessions', 'job_id'):
            batch_op.add_column(sa.Column('job_id', sa.Integer(), nullable=True))
        if not _has_column(bind, 'live_sessions', 'role_source'):
            batch_op.add_column(sa.Column('role_source', sa.String(length=20), nullable=True))
        if not _has_column(bind, 'live_sessions', 'role_title'):
            batch_op.add_column(sa.Column('role_title', sa.String(length=80), nullable=True))
        if not _has_column(bind, 'live_sessions', 'role_context'):
            batch_op.add_column(sa.Column('role_context', sa.JSON(), nullable=True))

    # The FK is created separately: SQLite cannot add one in place, so the
    # batch copy rebuilds the table with it on that dialect.
    has_job_fk = 'job_id' in {
        (fk.get('constrained_columns') or [''])[0]
        for fk in sa.inspect(bind).get_foreign_keys('live_sessions')
    }
    if _has_column(bind, 'live_sessions', 'job_id') and not has_job_fk:
        with op.batch_alter_table('live_sessions', schema=None) as batch_op:
            batch_op.create_foreign_key(
                'fk_live_sessions_job_id', 'jobs', ['job_id'], ['id'], ondelete='SET NULL'
            )

    if not _has_index(bind, 'live_sessions', _INDEX):
        op.create_index(_INDEX, 'live_sessions', ['job_id'], unique=False)


def downgrade() -> None:
    bind = op.get_bind()
    if _has_index(bind, 'live_sessions', _INDEX):
        op.drop_index(_INDEX, table_name='live_sessions')
    with op.batch_alter_table('live_sessions', schema=None) as batch_op:
        for column in ('role_context', 'role_title', 'role_source', 'job_id', 'mode'):
            if _has_column(bind, 'live_sessions', column):
                batch_op.drop_column(column)
    with op.batch_alter_table('live_problems', schema=None) as batch_op:
        if _has_column(bind, 'live_problems', 'mode'):
            batch_op.drop_column('mode')
