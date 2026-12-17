"""Alembic baseline, bootstrap and schema-parity tests.

The demo ships a baked SQLite file and Litestream replicas that predate Alembic.
They contain all 26 tables but no ``alembic_version`` row, so the bootstrap is as
important as the migration itself:

* a blank database runs ``upgrade head``;
* a legacy ``create_all`` database is converged once and stamped, preserving rows;
* a partial/foreign database is refused, not silently stamped;
* a stamped database is a no-op;
* every migration's table/column/index shape matches ``Base.metadata``.

The migration is exercised in a subprocess so the app's module-level engine and
the test process's ``CI_SKIP_DB_VALIDATION`` stub cannot leak into it.
"""

from __future__ import annotations

import os
import re
import subprocess
import sys
from pathlib import Path

from sqlalchemy import create_engine, inspect, text
from sqlalchemy.orm import sessionmaker

BACKEND = Path(__file__).resolve().parents[1]
VERSIONS = BACKEND / "alembic" / "versions"

from app.db import Base, User  # noqa: E402
from app.db.schema_version import SCHEMA_BASELINE_TABLES, SCHEMA_HEAD  # noqa: E402

SECRET = "test_secret_key_at_least_32_characters_long_for_signing_jwt"


def _env(db_path: Path) -> dict[str, str]:
    env = dict(os.environ)
    env.update(
        {
            "DB_BACKEND": "sqlite",
            "SQLITE_PATH": str(db_path),
            "CI_SKIP_DB_VALIDATION": "true",
            "SECRET_KEY": SECRET,
            "PYTHONPATH": str(BACKEND),
        }
    )
    # A caller's Postgres DSN must not win over the explicit SQLite path.
    env.pop("PG_DSN", None)
    env.pop("DATABASE_URL", None)
    return env


def _run(db_path: Path, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, *args],
        cwd=BACKEND,
        env=_env(db_path),
        capture_output=True,
        text=True,
        timeout=120,
    )


def _bootstrap(db_path: Path) -> subprocess.CompletedProcess[str]:
    return _run(db_path, "-m", "app.db.alembic_bootstrap")


def _upgrade(db_path: Path) -> subprocess.CompletedProcess[str]:
    return _run(
        db_path,
        "-m",
        "alembic",
        "-c",
        str(BACKEND / "alembic.ini"),
        "upgrade",
        "head",
    )


def _snapshot(engine) -> dict:
    """Tables, columns and named indexes, excluding Alembic's bookkeeping table."""
    insp = inspect(engine)
    out = {}
    for table in insp.get_table_names():
        if table == "alembic_version":
            continue
        out[table] = {
            "columns": {
                c["name"]: (str(c["type"]), bool(c["nullable"]), bool(c["primary_key"]))
                for c in insp.get_columns(table)
            },
            "indexes": {
                i["name"]: (bool(i["unique"]), tuple(i["column_names"]))
                for i in insp.get_indexes(table)
                if i.get("name")
            },
        }
    return out


def _version(engine) -> str | None:
    with engine.connect() as connection:
        if not inspect(engine).has_table("alembic_version"):
            return None
        return connection.execute(text("SELECT version_num FROM alembic_version")).scalar()


def test_schema_head_matches_the_latest_revision_file():
    """A drift between SCHEMA_HEAD and the migration dir is a startup outage."""
    revisions = {}
    for path in VERSIONS.glob("*.py"):
        if path.name == "__init__.py":
            continue
        source = path.read_text(encoding="utf-8")
        revision = re.search(r"^revision(?:: str)? = ['\"]([^'\"]+)['\"]", source, re.M)
        down = re.search(r"^down_revision[^=]*= (?:None|['\"]([^'\"]+)['\"])", source, re.M)
        if revision:
            revisions[revision.group(1)] = down.group(1) if down and down.group(1) else None

    referenced = {down for down in revisions.values() if down}
    heads = set(revisions) - referenced
    assert len(heads) == 1, f"expected exactly one migration head, got {heads}"
    assert heads == {SCHEMA_HEAD}, (
        f"SCHEMA_HEAD={SCHEMA_HEAD!r} but the migration head is {heads.pop()!r}; "
        "update app/db/schema_version.py"
    )


def test_baseline_table_set_matches_the_initial_migration():
    """The bootstrap refuses a partial legacy DB against this exact list."""
    source = (VERSIONS / "0001_initial_schema.py").read_text(encoding="utf-8")
    created = set(re.findall(r"op\.create_table\('([^']+)'", source))
    assert created == set(SCHEMA_BASELINE_TABLES)


def test_blank_database_upgrades_to_head(tmp_path):
    db_path = tmp_path / "blank.db"
    result = _upgrade(db_path)
    assert result.returncode == 0, result.stderr

    engine = create_engine(f"sqlite:///{db_path}")
    try:
        assert _version(engine) == SCHEMA_HEAD
        assert len(inspect(engine).get_table_names()) == len(Base.metadata.tables) + 1
    finally:
        engine.dispose()


def test_migrated_schema_matches_create_all(tmp_path):
    migrated_path = tmp_path / "migrated.db"
    fresh_path = tmp_path / "fresh.db"
    result = _upgrade(migrated_path)
    assert result.returncode == 0, result.stderr

    fresh_engine = create_engine(f"sqlite:///{fresh_path}")
    Base.metadata.create_all(fresh_engine)
    migrated_engine = create_engine(f"sqlite:///{migrated_path}")
    try:
        assert _snapshot(migrated_engine) == _snapshot(fresh_engine)
    finally:
        fresh_engine.dispose()
        migrated_engine.dispose()


def test_upgrade_backfills_learning_path_generation_source(tmp_path):
    """A row written before 0005 gets the provenance default when it runs."""
    db_path = tmp_path / "provenance.db"
    before = _run(
        db_path,
        "-m",
        "alembic",
        "-c",
        str(BACKEND / "alembic.ini"),
        "upgrade",
        "0004",
    )
    assert before.returncode == 0, before.stderr

    engine = create_engine(f"sqlite:///{db_path}")
    with engine.begin() as connection:
        connection.execute(
            text("INSERT INTO learning_paths (applicant_id, skill_gaps) VALUES (1, '{}')")
        )
    engine.dispose()

    result = _upgrade(db_path)
    assert result.returncode == 0, result.stderr

    engine = create_engine(f"sqlite:///{db_path}")
    try:
        assert _version(engine) == SCHEMA_HEAD
        columns = {c["name"]: c for c in inspect(engine).get_columns("learning_paths")}
        column = columns["generation_source"]
        assert str(column["type"]) == "VARCHAR(32)"
        assert column["nullable"] is False
        assert "llm_generated" in str(column["default"])
        with engine.connect() as connection:
            assert (
                connection.execute(text("SELECT generation_source FROM learning_paths")).scalar()
                == "llm_generated"
            )
    finally:
        engine.dispose()


def test_upgrade_0008_adds_learning_path_title_and_backfills_completed_items(tmp_path):
    """A row written before 0008 gets nullable title and [] completed_items on upgrade."""
    db_path = tmp_path / "progress_0008.db"
    before = _run(
        db_path,
        "-m",
        "alembic",
        "-c",
        str(BACKEND / "alembic.ini"),
        "upgrade",
        "0007",
    )
    assert before.returncode == 0, before.stderr

    engine = create_engine(f"sqlite:///{db_path}")
    with engine.begin() as connection:
        connection.execute(
            text("INSERT INTO learning_paths (applicant_id, skill_gaps) VALUES (1, '{}')")
        )
    engine.dispose()

    result = _upgrade(db_path)
    assert result.returncode == 0, result.stderr

    engine = create_engine(f"sqlite:///{db_path}")
    try:
        assert _version(engine) == SCHEMA_HEAD
        columns = {c["name"]: c for c in inspect(engine).get_columns("learning_paths")}
        assert str(columns["title"]["type"]) == "VARCHAR(160)"
        assert columns["title"]["nullable"] is True
        assert str(columns["completed_items"]["type"]) == "JSON"
        assert columns["completed_items"]["nullable"] is False
        with engine.connect() as connection:
            row = connection.execute(
                text("SELECT title, completed_items FROM learning_paths")
            ).first()
            assert row[0] is None
            assert row[1] == "[]"
    finally:
        engine.dispose()


def test_upgrade_0009_allows_declined_status_on_applications_and_recommendations(tmp_path):
    """Upgrading from 0008 to 0009 widens status CHECK constraints to allow 'declined'."""
    db_path = tmp_path / "declined_0009.db"
    before = _run(
        db_path,
        "-m",
        "alembic",
        "-c",
        str(BACKEND / "alembic.ini"),
        "upgrade",
        "0008",
    )
    assert before.returncode == 0, before.stderr

    result = _upgrade(db_path)
    assert result.returncode == 0, result.stderr

    engine = create_engine(f"sqlite:///{db_path}")
    try:
        assert _version(engine) == SCHEMA_HEAD
        with engine.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO job_applications (applicant_id, job_id, status) "
                    "VALUES (1, 1, 'declined')"
                )
            )
            connection.execute(
                text(
                    "INSERT INTO job_recommendations (applicant_id, job_id, status, is_fallback) "
                    "VALUES (1, 1, 'declined', 0)"
                )
            )
            assert (
                connection.execute(text("SELECT status FROM job_applications")).scalar()
                == "declined"
            )
            assert (
                connection.execute(text("SELECT status FROM job_recommendations")).scalar()
                == "declined"
            )
    finally:
        engine.dispose()


def test_upgrade_0012_external_jobs_and_partial_unique_index(tmp_path):
    """Upgrading from 0011 makes job_id nullable, adds tracking columns, and enforces partial uniqueness."""
    db_path = tmp_path / "external_0012.db"
    before = _run(
        db_path,
        "-m",
        "alembic",
        "-c",
        str(BACKEND / "alembic.ini"),
        "upgrade",
        "0011",
    )
    assert before.returncode == 0, before.stderr

    engine = create_engine(f"sqlite:///{db_path}")
    with engine.begin() as connection:
        connection.execute(
            text(
                "INSERT INTO job_applications (applicant_id, job_id, status) VALUES (1, 10, 'applied')"
            )
        )
    engine.dispose()

    result = _upgrade(db_path)
    assert result.returncode == 0, result.stderr

    engine = create_engine(f"sqlite:///{db_path}")
    try:
        assert _version(engine) == SCHEMA_HEAD
        columns = {c["name"]: c for c in inspect(engine).get_columns("job_applications")}
        assert columns["job_id"]["nullable"] is True
        for col_name in (
            "external_title",
            "external_company",
            "external_url",
            "salary_range",
            "interview_date",
            "student_notes",
        ):
            assert col_name in columns
            assert columns[col_name]["nullable"] is True

        with engine.begin() as connection:
            # Multiple external applications (job_id IS NULL) are allowed for the same applicant.
            connection.execute(
                text(
                    "INSERT INTO job_applications "
                    "(applicant_id, job_id, external_title, external_company, status) "
                    "VALUES (1, NULL, 'Backend Engineer', 'Stripe', 'applied')"
                )
            )
            connection.execute(
                text(
                    "INSERT INTO job_applications "
                    "(applicant_id, job_id, external_title, external_company, status) "
                    "VALUES (1, NULL, 'Frontend Engineer', 'Linear', 'interviewing')"
                )
            )
            count = connection.execute(
                text("SELECT COUNT(*) FROM job_applications WHERE applicant_id = 1")
            ).scalar()
            assert count == 3

        # Duplicate internal (applicant_id, non-null job_id) must still fail.
        import pytest
        from sqlalchemy.exc import IntegrityError

        with pytest.raises(IntegrityError):
            with engine.begin() as connection:
                connection.execute(
                    text(
                        "INSERT INTO job_applications (applicant_id, job_id, status) "
                        "VALUES (1, 10, 'applied')"
                    )
                )
    finally:
        engine.dispose()


def test_a_baseline_only_database_is_upgraded_to_head(tmp_path):
    """The baked/replicated demo file has the 0001 tables but not later ones."""
    db_path = tmp_path / "baseline.db"
    result = _run(
        db_path,
        "-m",
        "alembic",
        "-c",
        str(BACKEND / "alembic.ini"),
        "upgrade",
        "0001",
    )
    assert result.returncode == 0, result.stderr

    engine = create_engine(f"sqlite:///{db_path}")
    with engine.begin() as connection:
        connection.execute(
            text(
                "INSERT INTO users (id, email, password_hash, role, name, is_active, is_verified) "
                "VALUES (2, 'baseline@example.com', 'x', 'student', 'Baseline', 1, 1)"
            )
        )
    engine.dispose()

    result = _bootstrap(db_path)
    assert result.returncode == 0, result.stderr

    engine = create_engine(f"sqlite:///{db_path}")
    try:
        assert _version(engine) == SCHEMA_HEAD
        assert "unrecognized_skills_queue" in inspect(engine).get_table_names()
        with engine.connect() as connection:
            assert (
                connection.execute(text("SELECT email FROM users WHERE id = 2")).scalar()
                == "baseline@example.com"
            )
    finally:
        engine.dispose()


def test_legacy_database_is_stamped_without_losing_rows(tmp_path):
    db_path = tmp_path / "legacy.db"
    engine = create_engine(f"sqlite:///{db_path}")
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine)
    with Session() as db:
        db.add(
            User(
                id=1,
                email="legacy@example.com",
                password_hash="x",
                role="student",
                name="Legacy",
                is_active=True,
                is_verified=True,
            )
        )
        db.commit()
    engine.dispose()

    result = _bootstrap(db_path)
    assert result.returncode == 0, result.stderr
    output = (result.stdout + result.stderr).lower()
    assert "stamping" in output or "already at head" in output

    engine = create_engine(f"sqlite:///{db_path}")
    try:
        assert _version(engine) == SCHEMA_HEAD
        with engine.connect() as connection:
            assert (
                connection.execute(text("SELECT email FROM users WHERE id = 1")).scalar()
                == "legacy@example.com"
            )
    finally:
        engine.dispose()


def test_bootstrap_is_idempotent(tmp_path):
    db_path = tmp_path / "idempotent.db"
    first = _bootstrap(db_path)
    assert first.returncode == 0, first.stderr
    second = _bootstrap(db_path)
    assert second.returncode == 0, second.stderr
    assert "already at head" in (second.stdout + second.stderr).lower()


def test_partial_database_is_refused(tmp_path):
    db_path = tmp_path / "partial.db"
    engine = create_engine(f"sqlite:///{db_path}")
    Base.metadata.create_all(engine, tables=[User.__table__])
    engine.dispose()

    result = _bootstrap(db_path)
    assert result.returncode != 0
    assert "partial pre-Alembic schema" in result.stderr


def test_bootstrap_does_not_stamp_a_foreign_database(tmp_path):
    db_path = tmp_path / "foreign.db"
    engine = create_engine(f"sqlite:///{db_path}")
    with engine.begin() as connection:
        connection.execute(text("CREATE TABLE unrelated (id INTEGER PRIMARY KEY)"))
    engine.dispose()

    result = _bootstrap(db_path)
    assert result.returncode != 0
    assert "no 'users' table" in result.stderr


def test_upgrade_0011_multi_resume_library_backfills_primary(tmp_path):
    db_path = tmp_path / "upgrade_0011.db"
    alembic_ini = str(BACKEND / "alembic.ini")
    res_0009 = _run(db_path, "-m", "alembic", "-c", alembic_ini, "upgrade", "0009")
    assert res_0009.returncode == 0, res_0009.stderr

    engine = create_engine(f"sqlite:///{db_path}")
    with engine.begin() as conn:
        conn.execute(
            text(
                "INSERT INTO users (id, email, password_hash, role, name, is_active, is_verified) "
                "VALUES (1, 's@example.com', 'x', 'student', 'Student', 1, 1)"
            )
        )
        conn.execute(
            text("INSERT INTO applicants (id, applicant_id, user_id) VALUES (10, 'app_10', 1)")
        )
        conn.execute(
            text(
                "INSERT INTO uploads (id, applicant_id, file_type, file_name, storage_path, created_at) "
                "VALUES (101, 10, 'resume', 'older.pdf', 'resumes/app_10/older.pdf', '2026-01-01 00:00:00'), "
                "(102, 10, 'resume', 'newer.pdf', 'resumes/app_10/newer.pdf', '2026-02-01 00:00:00'), "
                "(103, 10, 'marksheet', 'm.pdf', 'marksheets/app_10/m.pdf', '2026-03-01 00:00:00')"
            )
        )
    engine.dispose()

    res_0011 = _run(db_path, "-m", "alembic", "-c", alembic_ini, "upgrade", "0011")
    assert res_0011.returncode == 0, res_0011.stderr

    engine = create_engine(f"sqlite:///{db_path}")
    try:
        assert _version(engine) == "0011"
        inspector = inspect(engine)
        upload_cols = {c["name"] for c in inspector.get_columns("uploads")}
        assert {"label", "is_primary", "archived_at"}.issubset(upload_cols)
        app_cols = {c["name"] for c in inspector.get_columns("job_applications")}
        assert "upload_id" in app_cols

        with engine.connect() as conn:
            rows = dict(
                conn.execute(
                    text("SELECT id, is_primary FROM uploads WHERE applicant_id = 10")
                ).all()
            )
            assert bool(rows[101]) is False
            assert bool(rows[102]) is True
            assert bool(rows[103]) is False
    finally:
        engine.dispose()


def test_upgrade_0013_adds_saved_searches_and_job_alerts(tmp_path):
    """Upgrading from 0012 creates both alert tables and their indexes."""
    db_path = tmp_path / "alerts_0013.db"
    before = _run(
        db_path,
        "-m",
        "alembic",
        "-c",
        str(BACKEND / "alembic.ini"),
        "upgrade",
        "0012",
    )
    assert before.returncode == 0, before.stderr

    result = _upgrade(db_path)
    assert result.returncode == 0, result.stderr

    engine = create_engine(f"sqlite:///{db_path}")
    try:
        assert _version(engine) == SCHEMA_HEAD
        inspector = inspect(engine)
        tables = set(inspector.get_table_names())
        assert {"saved_searches", "job_alert_notifications"}.issubset(tables)
        saved_cols = {c["name"] for c in inspector.get_columns("saved_searches")}
        assert {
            "user_id",
            "name",
            "q",
            "location",
            "work_type",
            "sort",
            "alerts_enabled",
        } <= saved_cols
        alert_cols = {c["name"] for c in inspector.get_columns("job_alert_notifications")}
        assert {"user_id", "job_id", "saved_search_id", "title", "body", "is_read"} <= alert_cols
        alert_indexes = {idx["name"] for idx in inspector.get_indexes("job_alert_notifications")}
        assert "uq_job_alert_notifications_user_job" in alert_indexes
    finally:
        engine.dispose()


def test_upgrade_0014_adds_deletion_grace_columns_without_losing_users(tmp_path):
    """Upgrading from 0013 adds nullable deletion columns and preserves existing rows."""
    db_path = tmp_path / "deletion_0014.db"
    before = _run(
        db_path,
        "-m",
        "alembic",
        "-c",
        str(BACKEND / "alembic.ini"),
        "upgrade",
        "0013",
    )
    assert before.returncode == 0, before.stderr

    engine = create_engine(f"sqlite:///{db_path}")
    with engine.begin() as connection:
        connection.execute(
            text(
                "INSERT INTO users (id, email, password_hash, role, name, is_active, is_verified) "
                "VALUES (7, 'grace@example.com', 'x', 'student', 'Grace', 1, 1)"
            )
        )
    engine.dispose()

    result = _upgrade(db_path)
    assert result.returncode == 0, result.stderr

    engine = create_engine(f"sqlite:///{db_path}")
    try:
        assert _version(engine) == SCHEMA_HEAD
        inspector = inspect(engine)
        columns = {c["name"]: c for c in inspector.get_columns("users")}
        for name in (
            "deletion_requested_at",
            "deletion_scheduled_for",
            "deletion_cancel_token_hash",
        ):
            assert name in columns
            assert columns[name]["nullable"] is True
        indexes = {idx["name"] for idx in inspector.get_indexes("users")}
        assert "ix_users_deletion_scheduled_for" in indexes
        with engine.connect() as connection:
            row = connection.execute(
                text(
                    "SELECT email, deletion_requested_at, deletion_scheduled_for, "
                    "deletion_cancel_token_hash FROM users WHERE id = 7"
                )
            ).first()
            assert row == ("grace@example.com", None, None, None)
    finally:
        engine.dispose()
