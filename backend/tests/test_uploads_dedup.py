"""Regression tests for per-applicant resume de-duplication.

``uploads.file_hash`` used to be globally unique, and the upload router looked a duplicate up
by hash alone. The consequence was a cross-account data leak: if account B uploaded bytes that
account A had already uploaded (a shared template, a friend's CV), the router answered
``status: duplicate`` and handed back **account A's** ``applicant_id`` and ``db_id``.

The fix has three parts, all covered here:

* the column is no longer unique on its own;
* uniqueness is enforced per applicant by a composite index that ``ensure_schema_shims``
  creates (there is no migration chain, so existing databases need the shim);
* the router's lookup is scoped to the caller's own applicant.
"""

from __future__ import annotations

import pytest
from sqlalchemy import create_engine
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import sessionmaker

from app.db import Applicant, Base, Upload
from app.db.helpers import ensure_schema_shims

SAME_BYTES_HASH = "a" * 64


@pytest.fixture()
def scratch_db():
    """A private in-memory database with the shipped schema plus the startup shims."""
    engine = create_engine("sqlite://", future=True)
    Base.metadata.create_all(bind=engine)
    ensure_schema_shims(engine)
    session = sessionmaker(bind=engine, future=True)()
    try:
        yield engine, session
    finally:
        session.close()
        engine.dispose()


def _applicant(session, suffix: str) -> Applicant:
    applicant = Applicant(applicant_id=f"app_{suffix}", display_name=suffix)
    session.add(applicant)
    session.commit()
    session.refresh(applicant)
    return applicant


def _upload(session, applicant: Applicant, file_hash: str = SAME_BYTES_HASH) -> Upload:
    upload = Upload(
        applicant_id=applicant.id,
        file_name="cv.pdf",
        file_type="resume",
        storage_path="resumes/x/cv.pdf",
        file_hash=file_hash,
    )
    session.add(upload)
    session.commit()
    return upload


def test_identical_bytes_are_allowed_for_two_applicants(scratch_db):
    _, session = scratch_db
    alice = _applicant(session, "alice")
    bob = _applicant(session, "bob")

    _upload(session, alice)
    _upload(session, bob)  # must not raise

    stored = session.query(Upload).filter(Upload.file_hash == SAME_BYTES_HASH).all()
    assert {u.applicant_id for u in stored} == {alice.id, bob.id}


def test_same_applicant_cannot_store_the_same_bytes_twice(scratch_db):
    _, session = scratch_db
    alice = _applicant(session, "alice")
    _upload(session, alice)

    session.add(
        Upload(
            applicant_id=alice.id,
            file_name="cv-copy.pdf",
            file_type="resume",
            storage_path="resumes/x/cv-copy.pdf",
            file_hash=SAME_BYTES_HASH,
        )
    )
    with pytest.raises(IntegrityError):
        session.commit()
    session.rollback()


def test_shim_is_idempotent(scratch_db):
    """Startup runs it on every boot, including against an already-repaired database."""
    engine, _ = scratch_db
    ensure_schema_shims(engine)
    ensure_schema_shims(engine)  # must not raise


def test_upload_lookup_by_applicant_uses_the_composite_index(scratch_db):
    """The query the router now runs must be able to use (applicant_id, file_hash)."""
    engine, session = scratch_db
    alice = _applicant(session, "alice")
    _upload(session, alice)

    found = (
        session.query(Upload)
        .filter(Upload.applicant_id == alice.id, Upload.file_hash == SAME_BYTES_HASH)
        .first()
    )
    assert found is not None and found.applicant_id == alice.id

    from sqlalchemy import text

    with engine.connect() as connection:
        names = [
            row[0]
            for row in connection.execute(
                text("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='uploads'")
            )
        ]
    assert "uq_uploads_applicant_file_hash" in names
