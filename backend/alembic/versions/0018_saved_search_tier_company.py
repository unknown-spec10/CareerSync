"""add experience_tiers and company_id columns to saved_searches

Adds:
* ``saved_searches.experience_tiers`` — nullable JSON list of experience tier
  filter values (e.g. ``["intern", "fresher"]``).
* ``saved_searches.company_id`` — nullable foreign key to ``employers.id`` with
  ``ON DELETE SET NULL`` and supporting index ``ix_saved_searches_company_id``.

Idempotent: guarded with column/index checks so a database created via
``create_all`` from the current models can still be stamped and upgraded.
Uses ``op.batch_alter_table`` for SQLite compatibility.

Revision ID: 0018
Revises: 0017
Create Date: 2026-12-20 00:00:00.000000
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0018"
down_revision: str | Sequence[str] | None = "0017"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _has_column(bind, table: str, column: str) -> bool:
    return column in {c["name"] for c in sa.inspect(bind).get_columns(table)}


def _has_index(bind, table: str, name: str) -> bool:
    return name in {idx["name"] for idx in sa.inspect(bind).get_indexes(table)}


def _has_company_fk(bind) -> bool:
    return any(
        fk.get("constrained_columns") == ["company_id"]
        for fk in sa.inspect(bind).get_foreign_keys("saved_searches")
    )


def upgrade() -> None:
    bind = op.get_bind()

    needs_tiers = not _has_column(bind, "saved_searches", "experience_tiers")
    needs_company = not _has_column(bind, "saved_searches", "company_id")
    needs_fk = not _has_company_fk(bind)
    if needs_tiers or needs_company or needs_fk:
        with op.batch_alter_table("saved_searches", schema=None) as batch_op:
            if needs_tiers:
                batch_op.add_column(sa.Column("experience_tiers", sa.JSON(), nullable=True))
            if needs_company:
                batch_op.add_column(sa.Column("company_id", sa.Integer(), nullable=True))
            if needs_fk:
                batch_op.create_foreign_key(
                    "fk_saved_searches_company_id",
                    "employers",
                    ["company_id"],
                    ["id"],
                    ondelete="SET NULL",
                )

    if not _has_index(bind, "saved_searches", "ix_saved_searches_company_id"):
        op.create_index(
            "ix_saved_searches_company_id",
            "saved_searches",
            ["company_id"],
            unique=False,
        )


def downgrade() -> None:
    bind = op.get_bind()

    if _has_index(bind, "saved_searches", "ix_saved_searches_company_id"):
        op.drop_index("ix_saved_searches_company_id", table_name="saved_searches")

    has_company = _has_column(bind, "saved_searches", "company_id")
    has_tiers = _has_column(bind, "saved_searches", "experience_tiers")
    named_fk = any(
        fk.get("name") == "fk_saved_searches_company_id"
        and fk.get("constrained_columns") == ["company_id"]
        for fk in sa.inspect(bind).get_foreign_keys("saved_searches")
    )
    if has_company or has_tiers:
        with op.batch_alter_table("saved_searches", schema=None) as batch_op:
            if has_company:
                if named_fk:
                    batch_op.drop_constraint("fk_saved_searches_company_id", type_="foreignkey")
                batch_op.drop_column("company_id")
            if has_tiers:
                batch_op.drop_column("experience_tiers")
