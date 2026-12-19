"""external ATS jobs, tracked companies, and account-scoped application tracking

Adds:
* ``tracked_companies`` — configured external ATS boards and sync health.
* ``external_job_sources`` — 1:1 ATS extension for canonical ``jobs`` rows.
* ``jobs.source_type`` / ``jobs.experience_tier`` — source discriminator and
  unified board filter field. Existing rows default to internal/unknown and the
  tier is backfilled from the existing title/description.
* ``job_applications.user_id``, nullable ``applicant_id``, ``clicked_at`` and
  ``notes`` — bookmarks, external redirects and no-resume tracking. A partial
  unique index on ``(user_id, job_id)`` covers every account-scoped row; legacy
  rows without a resolvable user stay outside it.

Idempotent: guarded with column/index checks so a database created via
``create_all`` from the current models can still be stamped and upgraded.
Uses ``op.batch_alter_table`` for SQLite compatibility.

Revision ID: 0017
Revises: 0016
Create Date: 2026-12-17 00:00:00.000000
"""

from collections.abc import Sequence
import re

import sqlalchemy as sa
from alembic import op

revision: str = "0017"
down_revision: str | Sequence[str] | None = "0016"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_SENIOR_RE = re.compile(
    r"\b(senior|sr\.?|staff|principal|lead|manager|director|vp|vice president|"
    r"head of|architect|distinguished|fellow|iii|iv|l5|l6)\b",
    re.IGNORECASE,
)
_INTERN_RE = re.compile(r"\b(intern|internship|co-op|summer analyst|apprentice)\b", re.IGNORECASE)


def _has_table(bind, name: str) -> bool:
    return name in sa.inspect(bind).get_table_names()


def _has_column(bind, table: str, column: str) -> bool:
    return column in {c["name"] for c in sa.inspect(bind).get_columns(table)}


def _has_index(bind, table: str, name: str) -> bool:
    return name in {idx["name"] for idx in sa.inspect(bind).get_indexes(table)}


def _internal_tier(title: str, description: str) -> str:
    text = f"{title or ''}\n{description or ''}"
    if _INTERN_RE.search(title or ""):
        return "intern"
    if _SENIOR_RE.search(title or "") or re.search(r"\b(4|5|6|7)\+?\s*years?\b", text, re.I):
        return "experienced"
    return "early_career"


def upgrade() -> None:
    bind = op.get_bind()

    if not _has_table(bind, "tracked_companies"):
        op.create_table(
            "tracked_companies",
            sa.Column("id", sa.Integer(), primary_key=True, autoincrement=True),
            sa.Column("name", sa.String(length=255), nullable=False),
            sa.Column("ats_type", sa.String(length=20), nullable=False),
            sa.Column("board_token", sa.String(length=255), nullable=False),
            sa.Column("region_hint", sa.String(length=20), nullable=True),
            sa.Column("careers_url", sa.String(length=512), nullable=True),
            sa.Column("employer_id", sa.Integer(), nullable=False, unique=True),
            sa.Column(
                "is_active", sa.Boolean(), nullable=False, server_default=sa.true()
            ),
            sa.Column("last_synced_at", sa.DateTime(), nullable=True),
            sa.Column("last_sync_status", sa.String(length=20), nullable=True),
            sa.Column("last_error", sa.Text(), nullable=True),
            sa.Column(
                "consecutive_failures", sa.Integer(), nullable=False, server_default="0"
            ),
            sa.Column(
                "consecutive_empty_syncs", sa.Integer(), nullable=False, server_default="0"
            ),
            sa.Column("created_at", sa.DateTime(), nullable=True),
            sa.Column("updated_at", sa.DateTime(), nullable=True),
            sa.ForeignKeyConstraint(["employer_id"], ["employers.id"], ondelete="CASCADE"),
            sa.UniqueConstraint("ats_type", "board_token", name="uq_tracked_companies_ats_token"),
            sa.CheckConstraint(
                "ats_type IN ('greenhouse', 'lever', 'ashby')",
                name="ck_tracked_companies_ats_type",
            ),
            sa.CheckConstraint(
                "last_sync_status IS NULL OR last_sync_status IN ('ok', 'error')",
                name="ck_tracked_companies_sync_status",
            ),
        )

    if not _has_table(bind, "external_job_sources"):
        op.create_table(
            "external_job_sources",
            sa.Column("job_id", sa.Integer(), primary_key=True),
            sa.Column("company_id", sa.Integer(), nullable=True),
            sa.Column("ats_type", sa.String(length=20), nullable=False),
            sa.Column("board_token", sa.String(length=255), nullable=False),
            sa.Column("external_job_id", sa.String(length=255), nullable=False),
            sa.Column("apply_url", sa.Text(), nullable=False),
            sa.Column("department", sa.String(length=255), nullable=True),
            sa.Column("locations", sa.JSON(), nullable=True),
            sa.Column(
                "workplace_type",
                sa.String(length=20),
                nullable=False,
                server_default="unknown",
            ),
            sa.Column("description_html", sa.Text(), nullable=True),
            sa.Column("compensation_text", sa.Text(), nullable=True),
            sa.Column(
                "is_india_eligible", sa.Boolean(), nullable=False, server_default=sa.false()
            ),
            sa.Column(
                "experience_tier",
                sa.String(length=20),
                nullable=False,
                server_default="unknown",
            ),
            sa.Column("posted_at", sa.DateTime(), nullable=True),
            sa.Column("first_seen_at", sa.DateTime(), nullable=False),
            sa.Column("last_seen_at", sa.DateTime(), nullable=False),
            sa.Column("content_hash", sa.String(length=64), nullable=False),
            sa.Column("is_active", sa.Boolean(), nullable=False, server_default=sa.true()),
            sa.Column("created_at", sa.DateTime(), nullable=True),
            sa.Column("updated_at", sa.DateTime(), nullable=True),
            sa.ForeignKeyConstraint(["job_id"], ["jobs.id"], ondelete="CASCADE"),
            sa.ForeignKeyConstraint(
                ["company_id"], ["tracked_companies.id"], ondelete="SET NULL"
            ),
            sa.UniqueConstraint(
                "ats_type",
                "board_token",
                "external_job_id",
                name="uq_external_job_sources_identity",
            ),
            sa.CheckConstraint(
                "ats_type IN ('greenhouse', 'lever', 'ashby')",
                name="ck_external_job_sources_ats_type",
            ),
            sa.CheckConstraint(
                "experience_tier IN ('intern', 'fresher', 'early_career', 'experienced', 'unknown')",
                name="ck_external_job_sources_experience_tier",
            ),
            sa.CheckConstraint(
                "workplace_type IN ('remote', 'hybrid', 'onsite', 'unknown')",
                name="ck_external_job_sources_workplace_type",
            ),
        )
        op.create_index(
            "ix_external_job_sources_company_id",
            "external_job_sources",
            ["company_id"],
            unique=False,
        )
        op.create_index(
            "ix_external_job_sources_active",
            "external_job_sources",
            ["is_active"],
            unique=False,
        )

    needs_source_type = not _has_column(bind, "jobs", "source_type")
    needs_experience_tier = not _has_column(bind, "jobs", "experience_tier")
    if needs_source_type or needs_experience_tier:
        with op.batch_alter_table("jobs", schema=None) as batch_op:
            if needs_source_type:
                batch_op.add_column(
                    sa.Column(
                        "source_type",
                        sa.String(length=20),
                        nullable=False,
                        server_default="internal",
                    )
                )
            if needs_experience_tier:
                batch_op.add_column(
                    sa.Column(
                        "experience_tier",
                        sa.String(length=20),
                        nullable=False,
                        server_default="unknown",
                    )
                )
    if not _has_index(bind, "jobs", "ix_jobs_source_type"):
        op.create_index("ix_jobs_source_type", "jobs", ["source_type"], unique=False)

    # Backfill the new canonical tier for existing internal listings. Rows that
    # never get a classifier result stay 'unknown' (still selectable in the UI).
    if needs_experience_tier or _has_column(bind, "jobs", "experience_tier"):
        rows = bind.execute(
            sa.text("SELECT id, title, description FROM jobs WHERE experience_tier = 'unknown'")
        ).all()
        for job_id, title, description in rows:
            tier = _internal_tier(title or "", description or "")
            if tier != "unknown":
                bind.execute(
                    sa.text("UPDATE jobs SET experience_tier = :tier WHERE id = :job_id"),
                    {"tier": tier, "job_id": job_id},
                )

    needs_user_id = not _has_column(bind, "job_applications", "user_id")
    needs_clicked_at = not _has_column(bind, "job_applications", "clicked_at")
    needs_notes = not _has_column(bind, "job_applications", "notes")
    applicant_col = next(
        (c for c in sa.inspect(bind).get_columns("job_applications") if c["name"] == "applicant_id"),
        None,
    )
    needs_nullable = bool(applicant_col and not applicant_col["nullable"])

    if needs_user_id or needs_clicked_at or needs_notes or needs_nullable:
        with op.batch_alter_table("job_applications", schema=None) as batch_op:
            if needs_user_id:
                batch_op.add_column(sa.Column("user_id", sa.Integer(), nullable=True))
                batch_op.create_foreign_key(
                    "fk_job_applications_user_id",
                    "users",
                    ["user_id"],
                    ["id"],
                    ondelete="CASCADE",
                )
            if needs_clicked_at:
                batch_op.add_column(sa.Column("clicked_at", sa.DateTime(), nullable=True))
            if needs_notes:
                batch_op.add_column(sa.Column("notes", sa.Text(), nullable=True))
            if needs_nullable:
                batch_op.alter_column(
                    "applicant_id", existing_type=sa.Integer(), nullable=True
                )

    if _has_column(bind, "job_applications", "user_id"):
        bind.execute(
            sa.text(
                "UPDATE job_applications "
                "SET user_id = (SELECT applicants.user_id FROM applicants "
                "WHERE applicants.id = job_applications.applicant_id) "
                "WHERE user_id IS NULL AND applicant_id IS NOT NULL"
            )
        )

    if not _has_index(bind, "job_applications", "uq_job_applications_user_job"):
        op.create_index(
            "uq_job_applications_user_job",
            "job_applications",
            ["user_id", "job_id"],
            unique=True,
            sqlite_where=sa.text("user_id IS NOT NULL"),
            postgresql_where=sa.text("user_id IS NOT NULL"),
        )


def downgrade() -> None:
    bind = op.get_bind()

    if _has_index(bind, "job_applications", "uq_job_applications_user_job"):
        op.drop_index("uq_job_applications_user_job", table_name="job_applications")

    for column in ("notes", "clicked_at", "user_id"):
        if _has_column(bind, "job_applications", column):
            with op.batch_alter_table("job_applications", schema=None) as batch_op:
                if column == "user_id":
                    try:
                        batch_op.drop_constraint(
                            "fk_job_applications_user_id", type_="foreignkey"
                        )
                    except Exception:
                        pass
                batch_op.drop_column(column)

    applicant_col = next(
        (c for c in sa.inspect(bind).get_columns("job_applications") if c["name"] == "applicant_id"),
        None,
    )
    if applicant_col and applicant_col["nullable"]:
        bind.execute(
            sa.text("UPDATE job_applications SET applicant_id = 0 WHERE applicant_id IS NULL")
        )
        with op.batch_alter_table("job_applications", schema=None) as batch_op:
            batch_op.alter_column("applicant_id", existing_type=sa.Integer(), nullable=False)

    if _has_index(bind, "jobs", "ix_jobs_source_type"):
        op.drop_index("ix_jobs_source_type", table_name="jobs")
    for column in ("experience_tier", "source_type"):
        if _has_column(bind, "jobs", column):
            with op.batch_alter_table("jobs", schema=None) as batch_op:
                batch_op.drop_column(column)

    if _has_table(bind, "external_job_sources"):
        op.drop_table("external_job_sources")
    if _has_table(bind, "tracked_companies"):
        op.drop_table("tracked_companies")
