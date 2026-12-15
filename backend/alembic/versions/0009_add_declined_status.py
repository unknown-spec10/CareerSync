"""add declined status to job_applications and job_recommendations

Adds ``declined`` to the ``job_app_status`` and ``job_rec_status`` enums so
student-declined offers are stored separately from employer rejections.

* PostgreSQL: ``ALTER TYPE ... ADD VALUE IF NOT EXISTS 'declined'`` (idempotent).
* SQLite: rebuilds ``job_applications`` and ``job_recommendations`` via
  ``op.batch_alter_table`` so the column ``CHECK`` constraint accepts
  ``'declined'`` while preserving rows and indexes.

Revision ID: 0009
Revises: 0008
Create Date: 2026-12-15 00:00:00.000000

"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "0009"
down_revision: Union[str, Sequence[str], None] = "0008"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

_OLD_JOB_APP_STATUS = sa.Enum(
    "applied",
    "under_review",
    "shortlisted",
    "interviewing",
    "offered",
    "accepted",
    "rejected",
    "withdrawn",
    name="job_app_status",
)
_NEW_JOB_APP_STATUS = sa.Enum(
    "applied",
    "under_review",
    "shortlisted",
    "interviewing",
    "offered",
    "accepted",
    "declined",
    "rejected",
    "withdrawn",
    name="job_app_status",
)

_OLD_JOB_REC_STATUS = sa.Enum(
    "recommended",
    "viewed",
    "dismissed",
    "applied",
    "interviewing",
    "offered",
    "accepted",
    "rejected",
    "withdrawn",
    name="job_rec_status",
)
_NEW_JOB_REC_STATUS = sa.Enum(
    "recommended",
    "viewed",
    "dismissed",
    "applied",
    "interviewing",
    "offered",
    "accepted",
    "declined",
    "rejected",
    "withdrawn",
    name="job_rec_status",
)


def upgrade() -> None:
    bind = op.get_bind()
    dialect = bind.dialect.name

    if dialect == "postgresql":
        op.execute("ALTER TYPE job_app_status ADD VALUE IF NOT EXISTS 'declined'")
        op.execute("ALTER TYPE job_rec_status ADD VALUE IF NOT EXISTS 'declined'")
        return

    with op.batch_alter_table("job_applications", schema=None) as batch_op:
        batch_op.alter_column(
            "status",
            existing_type=_OLD_JOB_APP_STATUS,
            type_=_NEW_JOB_APP_STATUS,
            existing_nullable=True,
        )

    with op.batch_alter_table("job_recommendations", schema=None) as batch_op:
        batch_op.alter_column(
            "status",
            existing_type=_OLD_JOB_REC_STATUS,
            type_=_NEW_JOB_REC_STATUS,
            existing_nullable=True,
        )


def downgrade() -> None:
    bind = op.get_bind()
    if bind.dialect.name == "postgresql":
        # PostgreSQL does not support dropping an individual enum value in place.
        return

    with op.batch_alter_table("job_applications", schema=None) as batch_op:
        batch_op.alter_column(
            "status",
            existing_type=_NEW_JOB_APP_STATUS,
            type_=_OLD_JOB_APP_STATUS,
            existing_nullable=True,
        )

    with op.batch_alter_table("job_recommendations", schema=None) as batch_op:
        batch_op.alter_column(
            "status",
            existing_type=_NEW_JOB_REC_STATUS,
            type_=_OLD_JOB_REC_STATUS,
            existing_nullable=True,
        )
