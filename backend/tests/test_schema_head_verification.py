"""Startup must verify the Alembic head (non-negotiable 8).

``verify_schema_at_head`` is the only thing standing between a stale/missing
``alembic_version`` row and serving queries against a schema the models do not
understand. ``CI_SKIP_DB_VALIDATION=true`` is a test-only escape hatch; it must
not silently become the production path. These tests pin both halves:

* the verifier itself rejects a missing or stale revision and returns the head
  when the stamp is current, driving it against private engines (never the
  shared test stub);
* the application lifespan *calls* the verifier and lets its ``RuntimeError``
  propagate out of startup when the CI skip flag is off.

Startup's other sweeps are stubbed out so this file proves the schema check in
isolation without mutating process-wide breaker state or the shared stub DB.
"""

from __future__ import annotations

import sys
from pathlib import Path
from unittest.mock import MagicMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text
from sqlalchemy.engine import Engine

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

import app.admin_seed as admin_seed  # noqa: E402
import app.background_tasks as background_tasks  # noqa: E402
import app.db as app_db  # noqa: E402
import app.db.helpers as helpers  # noqa: E402
import app.main as main  # noqa: E402
from app.core import llm_budget  # noqa: E402
from app.db.schema_version import SCHEMA_HEAD  # noqa: E402


def _engine_with_revision(revision: str | None) -> Engine:
    """Private SQLite engine with no version table, or one stamped at ``revision``."""
    engine = create_engine("sqlite:///:memory:")
    if revision is not None:
        with engine.begin() as connection:
            connection.execute(
                text("CREATE TABLE alembic_version (version_num VARCHAR(32) NOT NULL)")
            )
            connection.execute(
                text("INSERT INTO alembic_version (version_num) VALUES (:v)"),
                {"v": revision},
            )
    return engine


def test_missing_alembic_version_is_a_failed_boot(monkeypatch):
    engine = _engine_with_revision(None)
    monkeypatch.setattr(helpers, "engine", engine)
    with pytest.raises(RuntimeError, match="alembic_version is missing"):
        helpers.verify_schema_at_head()
    engine.dispose()


def test_stale_revision_is_a_failed_boot(monkeypatch):
    engine = _engine_with_revision("0002")
    monkeypatch.setattr(helpers, "engine", engine)
    with pytest.raises(RuntimeError, match=f"expected {SCHEMA_HEAD!r}"):
        helpers.verify_schema_at_head()
    engine.dispose()


def test_head_revision_is_returned(monkeypatch):
    engine = _engine_with_revision(SCHEMA_HEAD)
    monkeypatch.setattr(helpers, "engine", engine)
    assert helpers.verify_schema_at_head() == SCHEMA_HEAD
    engine.dispose()


@pytest.fixture()
def isolated_startup(monkeypatch):
    """Lifespan plumbing with the schema verifier as a mock and side effects stubbed."""
    verifier = MagicMock(return_value=SCHEMA_HEAD)
    monkeypatch.setattr(helpers, "verify_schema_at_head", verifier)
    monkeypatch.setattr(main, "_ci_skip_db_validation", lambda: False)
    monkeypatch.setattr(main, "validate_env", lambda: None)
    monkeypatch.setattr(admin_seed, "seed_admin_from_env", lambda: None)
    monkeypatch.setattr(background_tasks, "cleanup_expired_jobs_async", lambda: 0)
    monkeypatch.setattr(background_tasks, "normalize_learning_path_bookkeeping", lambda: 0)
    monkeypatch.setattr(background_tasks, "purge_expired_learning_paths_async", lambda: 0)
    monkeypatch.setattr(background_tasks, "purge_due_scheduled_deletions_async", lambda: 0)
    monkeypatch.setattr(llm_budget, "prune_llm_budget", lambda: 0)
    # Shutdown disposes the app engine when the CI flag is off; give it a private
    # one so the shared in-memory test stub survives.
    private_engine = create_engine("sqlite:///:memory:")
    monkeypatch.setattr(app_db, "engine", private_engine)
    try:
        yield verifier
    finally:
        private_engine.dispose()


def _app_with_lifespan() -> FastAPI:
    return FastAPI(lifespan=main.lifespan)


def test_lifespan_calls_the_verifier_when_the_ci_flag_is_off(isolated_startup):
    with TestClient(_app_with_lifespan()) as client:
        assert client.get("/does-not-exist").status_code == 404
    isolated_startup.assert_called_once_with()


def test_lifespan_skips_the_verifier_when_the_ci_flag_is_set(isolated_startup, monkeypatch):
    monkeypatch.setattr(main, "_ci_skip_db_validation", lambda: True)
    with TestClient(_app_with_lifespan()) as client:
        assert client.get("/does-not-exist").status_code == 404
    isolated_startup.assert_not_called()


def test_lifespan_propagates_a_schema_failure(isolated_startup):
    isolated_startup.side_effect = RuntimeError("database was not migrated")
    with pytest.raises(RuntimeError, match="database was not migrated"):
        with TestClient(_app_with_lifespan()):
            pass
    isolated_startup.assert_called_once_with()


def test_lifespan_runs_scheduled_deletion_sweep_best_effort(isolated_startup, monkeypatch):
    sweep = MagicMock(side_effect=RuntimeError("transient purge error"))
    monkeypatch.setattr(background_tasks, "purge_due_scheduled_deletions_async", sweep)
    with TestClient(_app_with_lifespan()) as client:
        assert client.get("/does-not-exist").status_code == 404
    sweep.assert_called_once_with()
