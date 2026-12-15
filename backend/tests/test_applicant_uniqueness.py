"""One applicant profile per user, and one definition of "which row is mine".

`applicants.user_id` had no uniqueness, so two concurrent first uploads could create two
profiles for one account (the check-then-insert in `routers/resume.py` is not atomic), and the
fourteen call sites that resolve "the current user's applicant" disagreed about which row to
take — six newest, eight arbitrary. Profile data and credit data could come from different rows.

Two mechanisms cover it:

* a **partial unique index** on `user_id` (partial because legacy rows may have no owner),
  declared on the model so a fresh database gets it from `create_all`, and created by
  `ensure_schema_shims()` for databases that predate the declaration;
* `latest_applicant_for_user()`, the single resolver every caller now uses.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.db import Applicant, Base, User  # noqa: E402
from app.db.helpers import ensure_schema_shims, latest_applicant_for_user  # noqa: E402

engine = create_engine(
    "sqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


@pytest.fixture()
def db():
    Base.metadata.create_all(bind=engine)
    session = TestingSessionLocal()
    session.add(
        User(
            id=1,
            email="u1@example.com",
            password_hash="x",
            role="student",
            name="U1",
            is_active=True,
            is_verified=True,
        )
    )
    session.add(
        User(
            id=2,
            email="u2@example.com",
            password_hash="x",
            role="student",
            name="U2",
            is_active=True,
            is_verified=True,
        )
    )
    session.commit()
    try:
        yield session
    finally:
        session.close()
        Base.metadata.drop_all(bind=engine)


def test_a_user_cannot_have_two_profiles(db):
    db.add(Applicant(user_id=1, applicant_id="app_first", display_name="First"))
    db.commit()

    db.add(Applicant(user_id=1, applicant_id="app_second", display_name="Second"))
    with pytest.raises(IntegrityError):
        db.commit()
    db.rollback()


def test_unowned_profiles_are_still_allowed(db):
    """The index is partial: legacy rows with no user must survive, several of them."""
    db.add_all(
        [
            Applicant(user_id=None, applicant_id="app_orphan1", display_name="Orphan 1"),
            Applicant(user_id=None, applicant_id="app_orphan2", display_name="Orphan 2"),
        ]
    )
    db.commit()  # must not raise

    assert db.query(Applicant).filter(Applicant.user_id.is_(None)).count() == 2


def test_the_index_is_declared_on_the_model(db):
    with engine.connect() as connection:
        names = [
            row[0]
            for row in connection.execute(
                text("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='applicants'")
            )
        ]
    assert "uq_applicants_user_id" in names, names


def test_the_shim_recreates_a_missing_index(db):
    """A database created before the declaration gets repaired at startup."""
    with engine.begin() as connection:
        connection.execute(text("DROP INDEX IF EXISTS uq_applicants_user_id"))
    with engine.connect() as connection:
        names = [
            row[0]
            for row in connection.execute(
                text("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='applicants'")
            )
        ]
    assert "uq_applicants_user_id" not in names

    ensure_schema_shims(engine)

    with engine.connect() as connection:
        names = [
            row[0]
            for row in connection.execute(
                text("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='applicants'")
            )
        ]
    assert "uq_applicants_user_id" in names


def test_resolver_returns_the_newest_row(db):
    """Two rows can only exist on a pre-index database; the resolver must not pick at random."""
    with engine.begin() as connection:
        connection.execute(text("DROP INDEX IF EXISTS uq_applicants_user_id"))

    older = Applicant(user_id=1, applicant_id="app_older", display_name="Older")
    db.add(older)
    db.commit()
    newer = Applicant(user_id=1, applicant_id="app_newer", display_name="Newer")
    db.add(newer)
    db.commit()

    resolved = latest_applicant_for_user(db, 1)
    assert resolved is not None
    assert resolved.id == newer.id > older.id


def test_resolver_handles_absent_and_null_users(db):
    assert latest_applicant_for_user(db, 2) is None
    assert latest_applicant_for_user(db, None) is None
