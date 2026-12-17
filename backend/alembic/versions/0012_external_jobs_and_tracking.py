"""external job applications and student tracking fields on job_applications

Alters ``job_applications`` to support student-logged external applications and
self-service stage/interview tracking:

* ``job_id`` becomes nullable with ``ON DELETE SET NULL``.
* ``uq_applicant_job_application`` becomes a partial unique index on
  ``(applicant_id, job_id)`` where ``job_id IS NOT NULL`` so internal duplicate
  applications still conflict while external rows allow multiple null ``job_id``
  entries per applicant.
* Adds nullable columns: ``external_title``, ``external_company``,
  ``external_url``, ``salary_range``, ``interview_date``, ``student_notes``.

Idempotent: guarded with column/index/constraint checks so a database created via
``create_all`` from the current models can still be stamped and upgraded.
Uses ``op.batch_alter_table`` for SQLite compatibility.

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

_NEW_COLUMNS: tuple[tuple[str, sa.types.TypeEngine], ...] = (
    ("external_title", sa.String(length=255)),
    ("external_company", sa.String(length=255)),
    ("external_url", sa.String(length=1000)),
    ("salary_range", sa.String(length=120)),
    ("interview_date", sa.DateTime()),
    ("student_notes", sa.Text()),
)


def _has_column(bind, table: str, column: str) -> bool:
    return column in {c["name"] for c in sa.inspect(bind).get_columns(table)}


def _column_is_nullable(bind, table: str, column: str) -> bool:
    for col in sa.inspect(bind).get_columns(table):
        if col["name"] == column:
            return bool(col["nullable"])
    return True


def _has_unique_constraint(bind, table: str, name: str) -> bool:
    return name in {c["name"] for c in sa.inspect(bind).get_unique_constraints(table)}


def _has_index(bind, table: str, name: str) -> bool:
    return name in {idx["name"] for idx in sa.inspect(bind).get_indexes(table)}


def _job_id_fk_names(bind) -> list[str]:
    names = []
    for fk in sa.inspect(bind).get_foreign_keys("job_applications"):
        if fk.get("constrained_columns") == ["job_id"] and fk.get("name"):
            names.append(fk["name"])
    return names


def upgrade() -> None:
    bind = op.get_bind()
    dialect = bind.dialect.name

    missing_cols = [
        (name, col_type)
        for name, col_type in _NEW_COLUMNS
        if not _has_column(bind, "job_applications", name)
    ]
    needs_nullable_job_id = not _column_is_nullable(bind, "job_applications", "job_id")
    has_old_uq = _has_unique_constraint(bind, "job_applications", "uq_applicant_job_application")
    has_uq_idx = _has_index(bind, "job_applications", "uq_applicant_job_application")

    if has_uq_idx:
        op.drop_index("uq_applicant_job_application", table_name="job_applications")

    if missing_cols or needs_nullable_job_id or has_old_uq:
        fk_names = _job_id_fk_names(bind)
        recreate = "always" if dialect == "sqlite" else "auto"
        # SQLite reflects the legacy FK from 0001 as unnamed; a naming convention
        # gives the reflected constraint a stable name so batch drop_constraint can
        # replace the old ON DELETE CASCADE with SET NULL instead of keeping both.
        sqlite_unnamed_fk = dialect == "sqlite" and needs_nullable_job_id and not fk_names
        batch_kwargs = {"schema": None, "recreate": recreate}
        if sqlite_unnamed_fk:
            batch_kwargs["naming_convention"] = {
                "fk": "fk_%(table_name)s_%(column_0_name)s_%(referred_table_name)s"
            }
        with op.batch_alter_table("job_applications", **batch_kwargs) as batch_op:
            if has_old_uq:
                batch_op.drop_constraint("uq_applicant_job_application", type_="unique")
            if needs_nullable_job_id:
                if sqlite_unnamed_fk:
                    batch_op.drop_constraint(
                        "fk_job_applications_job_id_jobs", type_="foreignkey"
                    )
                else:
                    for fk_name in fk_names:
                        batch_op.drop_constraint(fk_name, type_="foreignkey")
                batch_op.alter_column(
                    "job_id",
                    existing_type=sa.Integer(),
                    nullable=True,
                )
                batch_op.create_foreign_key(
                    "fk_job_applications_job_id_jobs",
                    "jobs",
                    ["job_id"],
                    ["id"],
                    ondelete="SET NULL",
                )
            for name, col_type in missing_cols:
                batch_op.add_column(sa.Column(name, col_type, nullable=True))

    op.create_index(
        "uq_applicant_job_application",
        "job_applications",
        ["applicant_id", "job_id"],
        unique=True,
        sqlite_where=sa.text("job_id IS NOT NULL"),
        postgresql_where=sa.text("job_id IS NOT NULL"),
    )


def downgrade() -> None:
    bind = op.get_bind()
    dialect = bind.dialect.name

    if _has_index(bind, "job_applications", "uq_applicant_job_application"):
        op.drop_index("uq_applicant_job_application", table_name="job_applications")

    # Remove external rows that cannot satisfy a non-null job_id constraint.
    op.execute(sa.text("DELETE FROM job_applications WHERE job_id IS NULL"))

    fk_names = _job_id_fk_names(bind)
    recreate = "always" if dialect == "sqlite" else "auto"
    sqlite_unnamed_fk = dialect == "sqlite" and not fk_names
    batch_kwargs = {"schema": None, "recreate": recreate}
    if sqlite_unnamed_fk:
        batch_kwargs["naming_convention"] = {
            "fk": "fk_%(table_name)s_%(column_0_name)s_%(referred_table_name)s"
        }
    with op.batch_alter_table("job_applications", **batch_kwargs) as batch_op:
        for name, _ in reversed(_NEW_COLUMNS):
            if _has_column(bind, "job_applications", name):
                batch_op.drop_column(name)
        if sqlite_unnamed_fk:
            batch_op.drop_constraint("fk_job_applications_job_id_jobs", type_="foreignkey")
        else:
            for fk_name in fk_names:
                batch_op.drop_constraint(fk_name, type_="foreignkey")
        batch_op.alter_column(
            "job_id",
            existing_type=sa.Integer(),
            nullable=False,
        )
        batch_op.create_foreign_key(
            "fk_job_applications_job_id_jobs",
            "jobs",
            ["job_id"],
            ["id"],
            ondelete="CASCADE",
        )
        batch_op.create_unique_constraint(
            "uq_applicant_job_application",
            ["applicant_id", "job_id"],
        )
