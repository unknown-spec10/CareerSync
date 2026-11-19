"""Schema convergence and dead-setting regression tests (audit P1-17..P1-20).

Three guarantees are pinned here:

* a fresh ``create_all`` database already carries the four uniqueness
  constraints the app depends on (``uploads`` applicant+hash,
  ``job_recommendations`` applicant+job, ``learning_paths`` source session,
  ``applicants`` user) and the ``users.login_subject`` index Google login
  filters on, instead of relying on the startup shim to add them later;
* ``ensure_schema_shims`` is idempotent and, on a database built by
  ``create_all``, a no-op: same index set before and after;
* the three retired tables (``interview_schedules``, ``interview_feedbacks``,
  ``skill_assessments``) are gone from a fresh database and dropped by the shim
  on an existing one, so a replica converges to the same 26-table schema;
* the eleven settings the audit flagged as inert are gone from ``Settings`` —
  except ``SEMANTIC_SIMILARITY_THRESHOLD``, which a probe genuinely reads.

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
    "SKILL_SEMANTIC_THRESHOLD",
)

# Deliberately NOT in the deleted list: backend/tests/probe_semantic_indexing_strategy.py
# reads it as its --threshold default. Delete the reader first, then this field.
KEPT_SETTING_WITH_A_READER = "SEMANTIC_SIMILARITY_THRESHOLD"

# table -> index name that every path must produce.
REQUIRED_INDEXES = {
    "uploads": "uq_uploads_applicant_file_hash",
    "job_recommendations": "uq_job_recommendations_applicant_job",
    "learning_paths": "uq_learning_paths_source_session_id",
    "users": "ix_users_login_subject",
    "applicants": "uq_applicants_user_id",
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


def _all_indexes(engine) -> set[tuple[str, str]]:
    with engine.connect() as connection:
        rows = connection.execute(
            text("SELECT name, tbl_name FROM sqlite_master WHERE type='index'")
        ).all()
    return {(name, table) for name, table in rows}


def _table_names(engine) -> set[str]:
    with engine.connect() as connection:
        rows = connection.execute(
            text("SELECT name FROM sqlite_master WHERE type='table' "
                 "AND name NOT LIKE 'sqlite_%'")
        ).all()
    return {row[0] for row in rows}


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


def test_fresh_database_uniqueness_is_enforced_without_the_shim(fresh_engine):
    """create_all alone must reject the duplicate rows the shim used to police."""
    session = sessionmaker(bind=fresh_engine, future=True)()
    try:
        alice = Applicant(applicant_id="app_" + "a" * 32, display_name="alice")
        session.add(alice)
        session.commit()

        session.add(Upload(applicant_id=alice.id, file_name="cv.pdf",
                           file_type="resume", file_hash="f" * 64))
        session.commit()
        session.add(Upload(applicant_id=alice.id, file_name="cv-copy.pdf",
                           file_type="resume", file_hash="f" * 64))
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
        session.add_all([
            Applicant(applicant_id="app_" + "d" * 32, user_id=None),
            Applicant(applicant_id="app_" + "e" * 32, user_id=None),
        ])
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
        connection.execute(text(
            "CREATE TABLE interview_schedules ("
            "id INTEGER NOT NULL PRIMARY KEY, applicant_id INTEGER NOT NULL)"
        ))
        connection.execute(text(
            "CREATE TABLE interview_feedbacks ("
            "id INTEGER NOT NULL PRIMARY KEY, "
            "interview_schedule_id INTEGER REFERENCES interview_schedules (id))"
        ))
        connection.execute(text(
            "CREATE TABLE skill_assessments ("
            "id INTEGER NOT NULL PRIMARY KEY, applicant_id INTEGER NOT NULL)"
        ))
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


def test_the_one_setting_with_a_reader_is_kept():
    assert KEPT_SETTING_WITH_A_READER in Settings.model_fields
