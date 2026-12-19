"""Learning-path retention: the purge, the normaliser, and the reads that used to purge.

``GET /api/learning-paths/applicant/{applicant_id}`` used to hard-delete rows whose
``skill_gaps.deleted_at`` was 30+ days old and commit inside the read, while
``GET /api/learning-paths/{path_id}`` happily served a soft-deleted row. These tests pin
the split: reads only read, and ``purge_expired`` (called from the startup lifespan) owns
the hard delete.

Soft delete itself used to be bookkeeping inside ``learning_paths.skill_gaps``. It is now
two columns, and ``normalize_legacy_bookkeeping`` is the one-time move from the JSON-era
rows; both halves are pinned here.
"""

from __future__ import annotations

import datetime as dt
import logging
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import app.api_deps as api_deps  # noqa: E402
from app.auth import get_current_user, get_current_user_optional  # noqa: E402
from app.core.time import utcnow  # noqa: E402
from app.db import Applicant, Base, LearningPath, User  # noqa: E402
from app.learning.paths import (  # noqa: E402
    SOFT_DELETE_RETENTION_DAYS,
    is_deleted,
    normalize_legacy_bookkeeping,
    purge_expired,
    restore,
    soft_delete,
)
from app.main import app, get_db  # noqa: E402

STUDENT_ID = 501

engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


@pytest.fixture()
def env():
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()

    db.add(
        User(
            id=STUDENT_ID,
            email="purge.student@example.com",
            password_hash="not-a-real-hash",
            role="student",
            is_active=True,
            is_verified=True,
        )
    )
    db.commit()

    applicant = Applicant(
        user_id=STUDENT_ID,
        applicant_id="app_" + "e" * 32,
        display_name="Purge Student",
    )
    db.add(applicant)
    db.commit()
    db.refresh(applicant)

    now = utcnow()
    active = LearningPath(
        applicant_id=applicant.id,
        skill_gaps={"python": "weak"},
        created_at=now - dt.timedelta(minutes=1),
    )
    recent = LearningPath(
        applicant_id=applicant.id,
        skill_gaps={"python": "weak"},
        is_deleted=True,
        deleted_at=now - dt.timedelta(days=1),
        created_at=now - dt.timedelta(minutes=2),
    )
    expired = LearningPath(
        applicant_id=applicant.id,
        skill_gaps={"python": "weak"},
        is_deleted=True,
        deleted_at=now - dt.timedelta(days=SOFT_DELETE_RETENTION_DAYS + 1),
        created_at=now - dt.timedelta(minutes=3),
    )
    db.add_all([active, recent, expired])
    db.commit()
    for path in (active, recent, expired):
        db.refresh(path)

    def override_db():
        yield db

    def override_user():
        return db.scalars(select(User).where(User.id == STUDENT_ID)).first()

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[api_deps.get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user
    app.dependency_overrides[get_current_user_optional] = override_user

    client = TestClient(app)
    try:
        yield {
            "client": client,
            "db": db,
            "applicant": applicant,
            "active_id": active.id,
            "recent_id": recent.id,
            "expired_id": expired.id,
        }
    finally:
        app.dependency_overrides.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)


# ---------------------------------------------------------------------------
# The columns own the state
# ---------------------------------------------------------------------------


def test_soft_delete_and_restore_write_the_columns_only():
    path = LearningPath(skill_gaps={"python": "weak"}, is_deleted=False, deleted_at=None)

    soft_delete(path)
    assert path.is_deleted is True
    assert path.deleted_at is not None
    assert path.skill_gaps == {"python": "weak"}

    assert restore(path) is True
    assert path.is_deleted is False
    assert path.deleted_at is None
    assert path.skill_gaps == {"python": "weak"}


def test_restore_is_a_no_op_on_an_active_path():
    path = LearningPath(skill_gaps={"python": "weak"}, is_deleted=False, deleted_at=None)

    assert restore(path) is False


def test_is_deleted_reads_the_column():
    assert is_deleted(LearningPath(skill_gaps={"python": "weak"}, is_deleted=True)) is True
    assert is_deleted(LearningPath(skill_gaps={"python": "weak"}, is_deleted=False)) is False


# ---------------------------------------------------------------------------
# The legacy JSON normaliser
# ---------------------------------------------------------------------------


def test_normalize_moves_legacy_bookkeeping_onto_the_columns():
    db = TestingSessionLocal()
    Base.metadata.create_all(bind=engine)
    try:
        applicant = Applicant(applicant_id="app_" + "d" * 32, display_name="Legacy")
        db.add(applicant)
        db.commit()
        db.refresh(applicant)

        deleted_at = utcnow() - dt.timedelta(days=3)
        path = LearningPath(
            applicant_id=applicant.id,
            skill_gaps={
                "DBMS": "weak",
                "session_id": "abc-123",
                "is_deleted": True,
                "deleted_at": deleted_at.isoformat(),
            },
        )
        db.add(path)
        db.commit()
        db.refresh(path)

        assert normalize_legacy_bookkeeping(db) == 1
        db.refresh(path)

        # The map is pure, and the state is on the row.
        assert path.skill_gaps == {"DBMS": "weak"}
        assert path.is_deleted is True
        assert path.deleted_at == deleted_at

        # Idempotent: a second pass changes nothing.
        assert normalize_legacy_bookkeeping(db) == 0
    finally:
        db.close()
        Base.metadata.drop_all(bind=engine)


def test_normalize_keeps_a_row_whose_legacy_deleted_at_is_unreadable(caplog):
    db = TestingSessionLocal()
    Base.metadata.create_all(bind=engine)
    try:
        applicant = Applicant(applicant_id="app_" + "c" * 32, display_name="Broken")
        db.add(applicant)
        db.commit()
        db.refresh(applicant)

        path = LearningPath(
            applicant_id=applicant.id,
            skill_gaps={"python": "weak", "is_deleted": True, "deleted_at": "not-a-date"},
        )
        db.add(path)
        db.commit()
        db.refresh(path)

        with caplog.at_level(logging.WARNING, logger="app.learning.paths"):
            assert normalize_legacy_bookkeeping(db) == 1
        db.refresh(path)

        assert path.skill_gaps == {"python": "weak"}
        assert path.is_deleted is True
        assert path.deleted_at is None
        assert any("deleted_at" in record.getMessage() for record in caplog.records)

        # No readable date means no retention window: the purge keeps it.
        assert purge_expired(db) == 0
        assert db.get(LearningPath, path.id) is not None
    finally:
        db.close()
        Base.metadata.drop_all(bind=engine)


# ---------------------------------------------------------------------------
# The purge
# ---------------------------------------------------------------------------


def test_purge_expired_removes_only_rows_past_the_retention_window(env):
    db = env["db"]

    assert purge_expired(db) == 1

    remaining = {path.id for path in db.scalars(select(LearningPath)).all()}
    assert remaining == {env["active_id"], env["recent_id"]}


def test_startup_wrapper_purges_through_its_own_session(env, monkeypatch):
    import app.background_tasks as background_tasks

    monkeypatch.setattr(background_tasks, "SessionLocal", TestingSessionLocal)

    assert background_tasks.purge_expired_learning_paths_async() == 1

    env["db"].expire_all()
    remaining = {path.id for path in env["db"].scalars(select(LearningPath)).all()}
    assert remaining == {env["active_id"], env["recent_id"]}


def test_startup_wrapper_swallows_a_purge_failure(monkeypatch):
    import app.background_tasks as background_tasks
    import app.learning.paths as paths

    def boom(db):
        raise RuntimeError("disk full")

    monkeypatch.setattr(paths, "purge_expired", boom)

    assert background_tasks.purge_expired_learning_paths_async() == 0


def test_startup_normaliser_wrapper_runs_through_its_own_session(env, monkeypatch):
    import app.background_tasks as background_tasks

    monkeypatch.setattr(background_tasks, "SessionLocal", TestingSessionLocal)

    # The fixture rows are already normal; the wrapper still reports a clean pass.
    assert background_tasks.normalize_learning_path_bookkeeping() == 0


# ---------------------------------------------------------------------------
# HTTP contract
# ---------------------------------------------------------------------------


def test_list_read_returns_deleted_rows_newest_first_and_does_not_purge(env):
    response = env["client"].get(f"/api/learning-paths/applicant/{env['applicant'].id}")

    assert response.status_code == 200, response.text
    rows = response.json()
    ids = [item["id"] for item in rows]
    assert ids == [env["active_id"], env["recent_id"], env["expired_id"]]
    # The 31-day-old row is trash, not a read-side delete: it must survive the GET.
    assert env["db"].get(LearningPath, env["expired_id"]) is not None

    # The trash split and countdown read top-level fields, and `skill_gaps` is clean.
    by_id = {item["id"]: item for item in rows}
    assert by_id[env["recent_id"]]["is_deleted"] is True
    assert by_id[env["recent_id"]]["deleted_at"] is not None
    assert by_id[env["active_id"]]["is_deleted"] is False
    assert by_id[env["active_id"]]["deleted_at"] is None
    for item in rows:
        assert "is_deleted" not in item["skill_gaps"]
        assert "deleted_at" not in item["skill_gaps"]


@pytest.mark.parametrize("row", ["recent_id", "expired_id"])
def test_detail_read_404s_a_soft_deleted_path(env, row):
    response = env["client"].get(f"/api/learning-paths/{env[row]}")

    assert response.status_code == 404
    assert response.json()["detail"] == "Learning path not found."


def test_detail_read_still_serves_an_active_path(env):
    response = env["client"].get(f"/api/learning-paths/{env['active_id']}")

    assert response.status_code == 200, response.text
    assert response.json()["id"] == env["active_id"]
    assert response.json()["is_deleted"] is False
    assert response.json()["deleted_at"] is None


def test_complete_rejects_a_trashed_path_without_mutating_it(env):
    response = env["client"].post(f"/api/learning-paths/{env['recent_id']}/complete")

    assert response.status_code == 409
    row = env["db"].get(LearningPath, env["recent_id"])
    env["db"].refresh(row)
    assert row.status == "active"
    assert row.progress_percentage == 0.0


def test_delete_rejects_an_already_deleted_path_and_keeps_deleted_at(env):
    row = env["db"].get(LearningPath, env["recent_id"])
    deleted_at_before = row.deleted_at

    response = env["client"].post(f"/api/learning-paths/{env['recent_id']}/delete")

    assert response.status_code == 409
    env["db"].refresh(row)
    assert row.is_deleted is True
    assert row.deleted_at == deleted_at_before


def test_restore_rejects_an_active_path_without_mutation(env):
    row = env["db"].get(LearningPath, env["active_id"])
    deleted_at_before = row.deleted_at

    response = env["client"].post(f"/api/learning-paths/{env['active_id']}/restore")

    assert response.status_code == 409
    env["db"].refresh(row)
    assert row.is_deleted is False
    assert row.deleted_at == deleted_at_before


def test_complete_active_path_still_succeeds(env):
    response = env["client"].post(f"/api/learning-paths/{env['active_id']}/complete")

    assert response.status_code == 200, response.text
    assert response.json()["status"] == "completed"
    assert response.json()["progress_percentage"] == 100.0


def test_delete_active_path_still_soft_deletes(env):
    response = env["client"].post(f"/api/learning-paths/{env['active_id']}/delete")

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["is_deleted"] is True
    assert body["deleted_at"] is not None
    assert body["skill_gaps"] == {"python": "weak"}


def test_restore_deleted_path_still_succeeds(env):
    response = env["client"].post(f"/api/learning-paths/{env['recent_id']}/restore")

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["is_deleted"] is False
    assert body["deleted_at"] is None
    assert body["skill_gaps"] == {"python": "weak"}
