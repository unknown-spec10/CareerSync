"""Schema convergence and dead-setting regression tests (audit P1-17..P1-20).

Three guarantees are pinned here:

* a fresh ``create_all`` database already carries the four uniqueness
  constraints the app depends on (``uploads`` applicant+hash,
  ``job_recommendations`` applicant+job, ``learning_paths`` source session,
  ``applicants`` user), the ``users.login_subject`` index Google login
  filters on, and the credit ledger's ``(account_id, created_at)`` index,
  instead of relying on the startup shim to add them later;
* a fresh database does not carry the single-column ``applicant_id`` indexes
  that a unique composite already covers, nor the two composites' redundant
  twins (``idx_applicant_job``, ``ix_credit_transactions_account_id``), and the
  shim drops them from a database that was built before they were retired;
* a fresh ``learning_paths`` table already carries ``generation_source`` (NOT
  NULL, default ``llm_generated``), so a template fallback is auditable without
  relying on the shim or a migration on a new database;
* ``ensure_schema_shims`` is idempotent and, on a database built by
  ``create_all``, a no-op: same index set before and after;
* the three retired tables (``interview_schedules``, ``interview_feedbacks``,
  ``skill_assessments``) are gone from a fresh database and dropped by the shim
  on an existing one, so a replica converges to the same 26-table pre-Alembic
  baseline (the queue table is added by migration ``0003``);
* the eleven settings the audit flagged as inert are gone from ``Settings``,
  including ``SEMANTIC_SIMILARITY_THRESHOLD``, whose only reader was a probe.

Every test owns a private in-memory engine. ``app.db.SessionLocal`` is the
running app's connection and is never touched.
"""

from __future__ import annotations

import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.config import Settings, settings
from app.db import Applicant, Base, JobRecommendation, Upload, User
from app.db.helpers import ensure_schema_shims

# P1-17: no reader anywhere in the tree (verified with grep, getattr() and
# os.environ lookups), so the fields must not come back.
DELETED_SETTINGS = (
    "API_HOST",
    "API_PORT",
    "CGPA_MISMATCH_THRESHOLD",
    "LLM_CONFIDENCE_THRESHOLD",
    "LONG_DOC_WORD_THRESHOLD",
    "MAX_PARSE_TOKENS",
    "MAX_SUMMARY_SENTENCES",
    "MAX_UNKNOWN_SKILLS",
    "SEMANTIC_MATCHING_ENABLED",
    "SEMANTIC_SIMILARITY_THRESHOLD",
    "SKILL_SEMANTIC_THRESHOLD",
)

# table -> index name that every path must produce.
REQUIRED_INDEXES = {
    "uploads": "uq_uploads_applicant_file_hash",
    "job_recommendations": "uq_job_recommendations_applicant_job",
    "learning_paths": "uq_learning_paths_source_session_id",
    "users": "ix_users_login_subject",
    "applicants": "uq_applicants_user_id",
    "credit_transactions": "ix_credit_transactions_account_created",
}

# Single-column applicant_id indexes retired because a unique composite already
# starts with applicant_id and serves every applicant-only lookup. Their
# replacement is the composite, so the old name must never come back.
RETIRED_APPLICANT_INDEXES = {
    "uploads": "ix_uploads_applicant_id",
    "job_recommendations": "ix_job_recommendations_applicant_id",
    "job_applications": "ix_job_applications_applicant_id",
    "applicant_embeddings": "ix_applicant_embeddings_applicant_id",
}

# Two more indexes a composite already covers exactly: ``idx_applicant_job`` is a plain
# copy of the unique (applicant_id, job_id) index, and ``ix_credit_transactions_account_id``
# is the first column of (account_id, created_at). The ``keeper`` must survive the drop and
# must still lead with the retired index's columns, or the drop loses a lookup path.
RETIRED_COVERED_INDEXES = {
    "job_recommendations": {
        "name": "idx_applicant_job",
        "columns": ["applicant_id", "job_id"],
        "keeper": "uq_job_recommendations_applicant_job",
    },
    "credit_transactions": {
        "name": "ix_credit_transactions_account_id",
        "columns": ["account_id"],
        "keeper": "ix_credit_transactions_account_created",
    },
}

UNIQUE_INDEXES = {
    "uploads": "uq_uploads_applicant_file_hash",
    "job_recommendations": "uq_job_recommendations_applicant_job",
    "learning_paths": "uq_learning_paths_source_session_id",
    "applicants": "uq_applicants_user_id",
}

# Tables whose models were deleted because nothing in app/, scripts/ or tests/
# read or wrote them. A fresh database must not create them, and the shim must
# drop them from a database (or Litestream replica) that still carries them.
RETIRED_TABLES = (
    "interview_feedbacks",
    "interview_schedules",
    "skill_assessments",
)


def _private_engine():
    """A private, connection-backed in-memory database for one test only."""
    return create_engine(
        "sqlite:///:memory:",
        future=True,
        poolclass=StaticPool,
        connect_args={"check_same_thread": False},
    )


@pytest.fixture()
def fresh_engine():
    engine = _private_engine()
    Base.metadata.create_all(bind=engine)
    try:
        yield engine
    finally:
        engine.dispose()


def _index_rows(engine, table: str) -> dict[str, int]:
    """Map index name -> SQLite 'unique' flag (1/0) for one table."""
    with engine.connect() as connection:
        rows = connection.execute(text(f"PRAGMA index_list('{table}')")).all()
    return {row[1]: row[2] for row in rows}


def _index_columns(engine, index_name: str) -> list[str]:
    """Column names of one index, in index order."""
    with engine.connect() as connection:
        rows = connection.execute(text(f"PRAGMA index_info('{index_name}')")).all()
    return [row[2] for row in rows]


def _unique_applicant_prefix_indexes(engine, table: str) -> list[str]:
    """Unique indexes on ``table`` whose first column is applicant_id."""
    return [
        name
        for name, unique in _index_rows(engine, table).items()
        if unique and _index_columns(engine, name)[:1] == ["applicant_id"]
    ]


def _all_indexes(engine) -> set[tuple[str, str]]:
    with engine.connect() as connection:
        rows = connection.execute(
            text("SELECT name, tbl_name FROM sqlite_master WHERE type='index'")
        ).all()
    return {(name, table) for name, table in rows}


def _table_names(engine) -> set[str]:
    with engine.connect() as connection:
        rows = connection.execute(
            text("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        ).all()
    return {row[0] for row in rows}


def _table_columns(engine, table: str) -> set[str]:
    with engine.connect() as connection:
        rows = connection.execute(text(f"PRAGMA table_info('{table}')")).all()
    return {row[1] for row in rows}


def _table_column_info(engine, table: str, column: str) -> tuple:
    """One PRAGMA table_info row: (cid, name, type, notnull, default, pk)."""
    with engine.connect() as connection:
        rows = connection.execute(text(f"PRAGMA table_info('{table}')")).all()
    return next(row for row in rows if row[1] == column)


# --------------------------------------------------------------- create_all


def test_create_all_creates_the_required_indexes(fresh_engine):
    for table, index_name in REQUIRED_INDEXES.items():
        assert index_name in _index_rows(fresh_engine, table), (
            f"{index_name} missing from a fresh {table} table; fresh databases "
            "must not depend on the startup shim for it"
        )


def test_create_all_creates_the_uniqueness_guarantees(fresh_engine):
    for table, index_name in UNIQUE_INDEXES.items():
        assert _index_rows(fresh_engine, table)[index_name] == 1, (
            f"{index_name} exists but is not UNIQUE"
        )


def test_create_all_records_generation_source_on_learning_paths(fresh_engine):
    """The provenance column is part of the fresh table shape, not a shim extra."""
    column = _table_column_info(fresh_engine, "learning_paths", "generation_source")
    assert column[2].upper() == "VARCHAR(32)"
    assert column[3] == 1  # NOT NULL
    assert "llm_generated" in str(column[4])

    with fresh_engine.begin() as connection:
        connection.execute(
            text("INSERT INTO learning_paths (applicant_id, skill_gaps) VALUES (1, '{}')")
        )
        assert (
            connection.execute(text("SELECT generation_source FROM learning_paths")).scalar()
            == "llm_generated"
        )


def test_create_all_does_not_create_retired_applicant_indexes(fresh_engine):
    for table, index_name in RETIRED_APPLICANT_INDEXES.items():
        assert index_name not in _index_rows(fresh_engine, table), (
            f"{index_name} is redundant: a unique {table} index already starts "
            "with applicant_id, so the single-column index adds write "
            "amplification only"
        )


def test_create_all_does_not_create_retired_covered_indexes(fresh_engine):
    for table, spec in RETIRED_COVERED_INDEXES.items():
        indexes = _index_rows(fresh_engine, table)
        assert spec["name"] not in indexes, (
            f"{spec['name']} duplicates {spec['keeper']}; a fresh database must not carry both"
        )
        assert spec["keeper"] in indexes, (
            f"{spec['keeper']} is the only index serving {table}'s {spec['columns']} "
            "lookups and must exist"
        )


def test_fresh_database_uniqueness_is_enforced_without_the_shim(fresh_engine):
    """create_all alone must reject the duplicate rows the shim used to police."""
    session = sessionmaker(bind=fresh_engine, future=True)()
    try:
        alice = Applicant(applicant_id="app_" + "a" * 32, display_name="alice")
        session.add(alice)
        session.commit()

        session.add(
            Upload(
                applicant_id=alice.id, file_name="cv.pdf", file_type="resume", file_hash="f" * 64
            )
        )
        session.commit()
        session.add(
            Upload(
                applicant_id=alice.id,
                file_name="cv-copy.pdf",
                file_type="resume",
                file_hash="f" * 64,
            )
        )
        with pytest.raises(IntegrityError):
            session.commit()
        session.rollback()

        session.add(JobRecommendation(applicant_id=alice.id, job_id=10, score=1.0))
        session.commit()
        session.add(JobRecommendation(applicant_id=alice.id, job_id=10, score=2.0))
        with pytest.raises(IntegrityError):
            session.commit()
        session.rollback()
    finally:
        session.close()


def test_fresh_database_allows_one_applicant_per_user(fresh_engine):
    """The applicants index is partial: two owned rows are rejected, legacy
    ownerless rows are not, which is exactly what the model declares."""
    session = sessionmaker(bind=fresh_engine, future=True)()
    try:
        owner = User(email="owner@example.com", password_hash="x", role="student")
        session.add(owner)
        session.commit()

        session.add(Applicant(applicant_id="app_" + "b" * 32, user_id=owner.id))
        session.commit()
        session.add(Applicant(applicant_id="app_" + "c" * 32, user_id=owner.id))
        with pytest.raises(IntegrityError):
            session.commit()
        session.rollback()

        # Legacy profiles with no owner must still be able to coexist.
        session.add_all(
            [
                Applicant(applicant_id="app_" + "d" * 32, user_id=None),
                Applicant(applicant_id="app_" + "e" * 32, user_id=None),
            ]
        )
        session.commit()
    finally:
        session.close()


# --------------------------------------------------------------- shim behaviour


def test_shim_is_idempotent(fresh_engine):
    ensure_schema_shims(fresh_engine)
    after_first = _all_indexes(fresh_engine)
    ensure_schema_shims(fresh_engine)
    ensure_schema_shims(fresh_engine)
    assert _all_indexes(fresh_engine) == after_first


def test_fresh_database_and_shim_converge(fresh_engine):
    """A database built by create_all must look identical after the shim runs."""
    before = _all_indexes(fresh_engine)
    ensure_schema_shims(fresh_engine)
    assert _all_indexes(fresh_engine) == before


def test_shim_repairs_a_database_that_predates_the_indexes(fresh_engine):
    """The shipped demo file is such a database: the shim must add every index back."""
    with fresh_engine.begin() as connection:
        for index_name in REQUIRED_INDEXES.values():
            connection.execute(text(f"DROP INDEX {index_name}"))
    for table, index_name in REQUIRED_INDEXES.items():
        assert index_name not in _index_rows(fresh_engine, table)

    ensure_schema_shims(fresh_engine)

    for table, index_name in REQUIRED_INDEXES.items():
        assert index_name in _index_rows(fresh_engine, table)

    # The repaired indexes must be UNIQUE, not just present — the applicants
    # one is the one-profile-per-user guarantee the rest of the app assumes.
    for table, index_name in UNIQUE_INDEXES.items():
        assert _index_rows(fresh_engine, table)[index_name] == 1, (
            f"{index_name} was repaired but is not UNIQUE"
        )


def test_shim_adds_the_learning_path_soft_delete_columns():
    """A database created before soft delete moved onto the row must converge.

    The demo profile has no migration tool, so this ALTER pair is the migration.
    The table is built by hand with only the pre-change columns; the other shim
    statements fail harmlessly because their tables are absent.
    """
    engine = _private_engine()
    try:
        with engine.begin() as connection:
            connection.execute(
                text("CREATE TABLE learning_paths (id INTEGER PRIMARY KEY, skill_gaps JSON)")
            )

        assert not {"is_deleted", "deleted_at"} & _table_columns(engine, "learning_paths")

        ensure_schema_shims(engine)

        assert {"is_deleted", "deleted_at"} <= _table_columns(engine, "learning_paths")
        assert "ix_learning_paths_is_deleted" in _index_rows(engine, "learning_paths")
    finally:
        engine.dispose()


def test_shim_drops_retired_applicant_indexes_and_keeps_the_composite(fresh_engine):
    """A database built before the retirement must converge, not lose its lookup path."""
    for table, index_name in RETIRED_APPLICANT_INDEXES.items():
        if index_name not in _index_rows(fresh_engine, table):
            with fresh_engine.begin() as connection:
                connection.execute(text(f"CREATE INDEX {index_name} ON {table} (applicant_id)"))
    for table, index_name in RETIRED_APPLICANT_INDEXES.items():
        assert index_name in _index_rows(fresh_engine, table)

    ensure_schema_shims(fresh_engine)

    for table, index_name in RETIRED_APPLICANT_INDEXES.items():
        assert index_name not in _index_rows(fresh_engine, table), (
            f"the shim must drop {index_name} from an existing database"
        )
        assert _unique_applicant_prefix_indexes(fresh_engine, table), (
            f"dropping {index_name} left {table} with no applicant_id index at all"
        )


def test_shim_drops_retired_covered_indexes_and_keeps_the_composite(fresh_engine):
    """A database carrying the duplicates must converge on the composite alone."""
    with fresh_engine.begin() as connection:
        for table, spec in RETIRED_COVERED_INDEXES.items():
            assert spec["name"] not in _index_rows(fresh_engine, table)
            connection.execute(
                text(f"CREATE INDEX {spec['name']} ON {table} ({', '.join(spec['columns'])})")
            )
    for table, spec in RETIRED_COVERED_INDEXES.items():
        assert spec["name"] in _index_rows(fresh_engine, table)

    ensure_schema_shims(fresh_engine)

    for table, spec in RETIRED_COVERED_INDEXES.items():
        assert spec["name"] not in _index_rows(fresh_engine, table), (
            f"the shim must drop {spec['name']} from an existing database"
        )
        assert spec["keeper"] in _index_rows(fresh_engine, table), (
            f"dropping {spec['name']} left {table} without {spec['keeper']}"
        )
        assert (
            _index_columns(fresh_engine, spec["keeper"])[: len(spec["columns"])]
            == (spec["columns"])
        ), (
            f"{spec['keeper']} no longer leads with {spec['columns']}; the index the "
            f"shim just dropped has no replacement"
        )


def test_the_composites_serve_the_dropped_indexes_lookups(fresh_engine):
    """No table scan and no temp B-tree: SQLite reaches the composite on its own.

    These are the four reads the retired indexes could have served, written as the app
    writes them (applicant-only page, one recommendation, ledger page, ledger count).
    """
    plans = {
        "SELECT id FROM job_recommendations WHERE applicant_id = 1": "uq_job_recommendations_applicant_job",
        "SELECT id FROM job_recommendations WHERE applicant_id = 1 AND job_id = 1": "uq_job_recommendations_applicant_job",
        "SELECT COUNT(*) FROM credit_transactions WHERE account_id = 1": "ix_credit_transactions_account_created",
        "SELECT id FROM credit_transactions WHERE account_id = 1 "
        "ORDER BY created_at DESC LIMIT 5": "ix_credit_transactions_account_created",
    }
    with fresh_engine.connect() as connection:
        for query, needle in plans.items():
            details = [row[-1] for row in connection.execute(text("EXPLAIN QUERY PLAN " + query))]
            assert any(needle in detail for detail in details), (query, details)
            assert not any("SCAN" in detail for detail in details), (query, details)
            assert not any("TEMP B-TREE" in detail for detail in details), (query, details)


# --------------------------------------------------------------- retired tables


def test_create_all_does_not_create_retired_tables(fresh_engine):
    present = _table_names(fresh_engine)
    for table in RETIRED_TABLES:
        assert table not in present, (
            f"{table} has no reader and no writer; create_all must not recreate it"
        )


def test_retired_model_classes_are_not_exported():
    import app.db as db_package

    for name in ("InterviewSchedule", "InterviewFeedback", "SkillAssessment"):
        assert not hasattr(db_package, name), f"app.db still exports {name}"


def test_shim_drops_retired_tables_and_converges(fresh_engine):
    """An existing database still carrying the dead tables must end up with exactly
    the tables the models define — no dead table left, no live one dropped."""
    with fresh_engine.begin() as connection:
        connection.execute(
            text(
                "CREATE TABLE interview_schedules ("
                "id INTEGER NOT NULL PRIMARY KEY, applicant_id INTEGER NOT NULL)"
            )
        )
        connection.execute(
            text(
                "CREATE TABLE interview_feedbacks ("
                "id INTEGER NOT NULL PRIMARY KEY, "
                "interview_schedule_id INTEGER REFERENCES interview_schedules (id))"
            )
        )
        connection.execute(
            text(
                "CREATE TABLE skill_assessments ("
                "id INTEGER NOT NULL PRIMARY KEY, applicant_id INTEGER NOT NULL)"
            )
        )
    assert set(RETIRED_TABLES) <= _table_names(fresh_engine)

    ensure_schema_shims(fresh_engine)

    assert _table_names(fresh_engine) == set(Base.metadata.tables), (
        "the shim must drop the retired tables and leave every live table alone"
    )


# --------------------------------------------------------------- settings list


def test_deleted_settings_are_not_declared():
    still_declared = [name for name in DELETED_SETTINGS if name in Settings.model_fields]
    assert still_declared == [], (
        f"Settings still declares fields with no reader: {still_declared}; "
        "either give them a reader or delete them"
    )
    for name in DELETED_SETTINGS:
        assert not hasattr(settings, name), f"settings.{name} is still reachable"
