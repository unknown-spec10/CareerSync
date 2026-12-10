"""live interview tables

Adds the Cadence-style live interview schema: problems bank, live sessions
(Notepad JSON column, plain-string status — deliberately no native Postgres
enum), turns, durable session events, and one debrief per session.

Types mirror ``app/db/live_interview.py`` exactly (the parity test compares
the migrated schema against ``create_all``). JSON columns are portable
(TEXT on SQLite, JSONB on Postgres); no dialect-specific DDL.

Idempotent: a database created by ``create_all`` from the current models may
already carry these tables, and the bootstrap runs this migration after
stamping a legacy file at 0001.

Revision ID: 0006
Revises: 0005
Create Date: 2026-12-10 00:00:00.000000

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = '0006'
down_revision: Union[str, Sequence[str], None] = '0005'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def _has_table(bind, name: str) -> bool:
    return sa.inspect(bind).has_table(name)


# (table, [(index_name, [columns])]) — mirrors index=True in the models.
_INDEXES = {
    'live_sessions': [
        ('ix_live_sessions_applicant_id', ['applicant_id']),
        ('ix_live_sessions_problem_id', ['problem_id']),
        ('ix_live_sessions_status', ['status']),
        ('ix_live_sessions_created_at', ['created_at']),
    ],
    'live_turns': [
        ('ix_live_turns_session_id', ['session_id']),
    ],
    'live_session_events': [
        ('ix_live_session_events_session_id', ['session_id']),
    ],
}


def _create_indexes(table: str) -> None:
    for name, columns in _INDEXES.get(table, []):
        op.create_index(name, table, columns, unique=False)


def upgrade() -> None:
    bind = op.get_bind()

    if not _has_table(bind, 'live_problems'):
        op.create_table(
            'live_problems',
            sa.Column('id', sa.String(length=64), nullable=False),
            sa.Column('title', sa.String(length=200), nullable=False),
            sa.Column('statement', sa.Text(), nullable=False),
            sa.Column('difficulty', sa.String(length=20), nullable=False),
            sa.Column('duration_sec', sa.Integer(), nullable=False),
            sa.Column('starter_code', sa.JSON(), nullable=False),
            sa.Column('test_harness', sa.JSON(), nullable=False),
            sa.PrimaryKeyConstraint('id'),
        )

    if not _has_table(bind, 'live_sessions'):
        op.create_table(
            'live_sessions',
            sa.Column('id', sa.String(length=36), nullable=False),
            sa.Column('applicant_id', sa.Integer(), nullable=False),
            sa.Column('problem_id', sa.String(length=64), nullable=False),
            sa.Column('status', sa.String(length=20), nullable=False),
            sa.Column('duration_sec', sa.Integer(), nullable=False),
            sa.Column('notepad', sa.JSON(), nullable=False),
            sa.Column('overall_score', sa.Float(), nullable=True),
            sa.Column('started_at', sa.DateTime(), nullable=True),
            sa.Column('ended_at', sa.DateTime(), nullable=True),
            sa.Column('completed_at', sa.DateTime(), nullable=True),
            sa.Column('created_at', sa.DateTime(), nullable=False),
            sa.ForeignKeyConstraint(['applicant_id'], ['applicants.id'], ondelete='CASCADE'),
            sa.ForeignKeyConstraint(['problem_id'], ['live_problems.id']),
            sa.PrimaryKeyConstraint('id'),
        )
        _create_indexes('live_sessions')

    if not _has_table(bind, 'live_turns'):
        op.create_table(
            'live_turns',
            sa.Column('id', sa.Integer(), nullable=False),
            sa.Column('session_id', sa.String(length=36), nullable=False),
            sa.Column('role', sa.String(length=20), nullable=False),
            sa.Column('text', sa.Text(), nullable=False),
            sa.Column('ts', sa.DateTime(), nullable=False),
            sa.ForeignKeyConstraint(['session_id'], ['live_sessions.id'], ondelete='CASCADE'),
            sa.PrimaryKeyConstraint('id'),
        )
        _create_indexes('live_turns')

    if not _has_table(bind, 'live_session_events'):
        op.create_table(
            'live_session_events',
            sa.Column('id', sa.Integer(), nullable=False),
            sa.Column('session_id', sa.String(length=36), nullable=False),
            sa.Column('type', sa.String(length=40), nullable=False),
            sa.Column('payload', sa.JSON(), nullable=False),
            sa.Column('created_at', sa.DateTime(), nullable=False),
            sa.ForeignKeyConstraint(['session_id'], ['live_sessions.id'], ondelete='CASCADE'),
            sa.PrimaryKeyConstraint('id'),
        )
        _create_indexes('live_session_events')

    if not _has_table(bind, 'live_debriefs'):
        op.create_table(
            'live_debriefs',
            sa.Column('session_id', sa.String(length=36), nullable=False),
            sa.Column('payload', sa.JSON(), nullable=False),
            sa.Column('created_at', sa.DateTime(), nullable=False),
            sa.ForeignKeyConstraint(['session_id'], ['live_sessions.id'], ondelete='CASCADE'),
            sa.PrimaryKeyConstraint('session_id'),
        )


def downgrade() -> None:
    bind = op.get_bind()
    for table in ('live_debriefs', 'live_session_events', 'live_turns', 'live_sessions', 'live_problems'):
        if _has_table(bind, table):
            op.drop_table(table)
