"""multi-resume document library columns on uploads and job_applications

Adds:
* ``uploads.label`` — nullable ``String(120)`` holding the student-facing name
  for each resume document (falls back to filename stem when ``NULL``).
* ``uploads.is_primary`` — non-null ``Boolean`` defaulting to ``False``; one
  active resume per applicant is marked primary (existing rows are backfilled
  so each applicant's newest active resume becomes primary).
* ``uploads.archived_at`` — nullable ``DateTime`` for soft-archiving deleted
  resumes that are still referenced by historical ``job_applications``.
* ``job_applications.upload_id`` — nullable ``Integer`` FK to ``uploads.id``
  (``ON DELETE SET NULL``), indexed, recording which resume was attached.

Idempotent: guarded with column/index checks so a database created via
``create_all`` from the current models can still be stamped and upgraded.
Uses ``op.batch_alter_table`` for SQLite compatibility.

Revision ID: 0011
Revises: 0009
Create Date: 2026-12-16 00:00:00.000000

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0011"
down_revision: str | Sequence[str] | None = "0010"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _has_column(bind, table: str, column: str) -> bool:
    return column in {c["name"] for c in sa.inspect(bind).get_columns(table)}


def _has_index(bind, table: str, index_name: str) -> bool:
    return index_name in {idx["name"] for idx in sa.inspect(bind).get_indexes(table)}


def upgrade() -> None:
    bind = op.get_bind()

    needs_label = not _has_column(bind, "uploads", "label")
    needs_is_primary = not _has_column(bind, "uploads", "is_primary")
    needs_archived_at = not _has_column(bind, "uploads", "archived_at")

    if needs_label or needs_is_primary or needs_archived_at:
        with op.batch_alter_table("uploads", schema=None) as batch_op:
            if needs_label:
                batch_op.add_column(sa.Column("label", sa.String(length=120), nullable=True))
            if needs_is_primary:
                batch_op.add_column(
                    sa.Column(
                        "is_primary",
                        sa.Boolean(),
                        nullable=False,
                        server_default=sa.false(),
                    )
                )
            if needs_archived_at:
                batch_op.add_column(sa.Column("archived_at", sa.DateTime(), nullable=True))

    # Backfill: mark the newest active resume upload per applicant as primary
    # when that applicant does not yet have a primary active resume.
    op.execute(
        sa.text(
            """
            UPDATE uploads
            SET is_primary = TRUE
            WHERE id IN (
                SELECT MAX(u.id)
                FROM uploads u
                WHERE u.file_type = 'resume'
                  AND u.archived_at IS NULL
                  AND NOT EXISTS (
                      SELECT 1
                      FROM uploads p
                      WHERE p.applicant_id = u.applicant_id
                        AND p.file_type = 'resume'
                        AND p.archived_at IS NULL
                        AND p.is_primary = TRUE
                  )
                GROUP BY u.applicant_id
            )
            """
        )
    )

    # Archived rows are immutable: allow a fresh active copy of the same hash by
    # scoping the per-applicant uniqueness index to non-archived uploads. Rebuild
    # the legacy non-partial index from earlier databases.
    if _has_index(bind, "uploads", "uq_uploads_applicant_file_hash"):
        op.drop_index("uq_uploads_applicant_file_hash", table_name="uploads")
    op.create_index(
        "uq_uploads_applicant_file_hash",
        "uploads",
        ["applicant_id", "file_hash"],
        unique=True,
        sqlite_where=sa.text("archived_at IS NULL"),
        postgresql_where=sa.text("archived_at IS NULL"),
    )

    needs_upload_id = not _has_column(bind, "job_applications", "upload_id")
    needs_upload_idx = not _has_index(bind, "job_applications", "ix_job_applications_upload_id")

    if needs_upload_id or needs_upload_idx:
        with op.batch_alter_table("job_applications", schema=None) as batch_op:
            if needs_upload_id:
                batch_op.add_column(sa.Column("upload_id", sa.Integer(), nullable=True))
                batch_op.create_foreign_key(
                    "fk_job_applications_upload_id",
                    "uploads",
                    ["upload_id"],
                    ["id"],
                    ondelete="SET NULL",
                )
            if needs_upload_idx:
                batch_op.create_index("ix_job_applications_upload_id", ["upload_id"], unique=False)


def downgrade() -> None:
    bind = op.get_bind()

    has_upload_id = _has_column(bind, "job_applications", "upload_id")
    has_upload_idx = _has_index(bind, "job_applications", "ix_job_applications_upload_id")
    if has_upload_id or has_upload_idx:
        with op.batch_alter_table("job_applications", schema=None) as batch_op:
            if has_upload_idx:
                batch_op.drop_index("ix_job_applications_upload_id")
            if has_upload_id:
                batch_op.drop_constraint("fk_job_applications_upload_id", type_="foreignkey")
                batch_op.drop_column("upload_id")

    if _has_index(bind, "uploads", "uq_uploads_applicant_file_hash"):
        op.drop_index("uq_uploads_applicant_file_hash", table_name="uploads")
    with op.batch_alter_table("uploads", schema=None) as batch_op:
        for column in ("archived_at", "is_primary", "label"):
            if _has_column(bind, "uploads", column):
                batch_op.drop_column(column)
    op.create_index(
        "uq_uploads_applicant_file_hash",
        "uploads",
        ["applicant_id", "file_hash"],
        unique=True,
    )
