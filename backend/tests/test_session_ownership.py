"""One owner for "this user's interview session".

`get_owned_session` is the single definition of an applicant-scoped interview-session
lookup. These tests pin the contract every call site relies on:

- a missing session answers 404 *before* ownership is considered, so the error never
  reveals whether the id exists;
- someone else's session answers 403;
- the owner gets the row back;
- `required=False` means "missing is None", never "someone else's is fine".

The last test pins the call site the audit called out: `POST /api/interview/abandon/{id}`
used to answer 204 and do nothing for another applicant's session.

The engine is private to this module. The shared application engine would leave rows (and
connections) behind for later suites; see `test_interview_completion_state.py` for the
same shape.
"""
from __future__ import annotations

import sys
import uuid
from pathlib import Path

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.db import Applicant, Base, InterviewSession, User  # noqa: E402
from app.interview.common import get_owned_session  # noqa: E402
from app.interview.sessions import abandon_session  # noqa: E402

engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


@pytest.fixture()
def db():
    Base.metadata.create_all(bind=engine)
    session = TestingSessionLocal()
    try:
        yield session
    finally:
        session.close()
        Base.metadata.drop_all(bind=engine)


@pytest.fixture()
def people(db):
    """The owner, a second applicant, and the users behind both."""
    owner_user = User(
        id=1, email="owner@example.com", password_hash="x", role="student",
        name="Owner", is_active=True, is_verified=True,
    )
    other_user = User(
        id=2, email="other@example.com", password_hash="x", role="student",
        name="Other", is_active=True, is_verified=True,
    )
    owner = Applicant(user_id=1, applicant_id="app_owner", display_name="Owner")
    other = Applicant(user_id=2, applicant_id="app_other", display_name="Other")
    db.add_all([owner_user, other_user, owner, other])
    db.commit()
    for row in (owner_user, other_user, owner, other):
        db.refresh(row)
    return {"owner_user": owner_user, "other_user": other_user, "owner": owner, "other": other}


def _make_session(db, applicant) -> InterviewSession:
    session = InterviewSession(
        id=str(uuid.uuid4()),
        applicant_id=applicant.id,
        interview_type="technical",
        difficulty="medium",
        total_questions=3,
        status="active",
    )
    db.add(session)
    db.commit()
    db.refresh(session)
    return session


# ---------------------------------------------------------------------------
# The helper's contract
# ---------------------------------------------------------------------------

def test_missing_session_is_404(db, people):
    with pytest.raises(HTTPException) as exc:
        get_owned_session(str(uuid.uuid4()), people["owner"], db)

    assert exc.value.status_code == 404
    assert exc.value.detail == "Interview session not found."


def test_another_applicants_session_is_403(db, people):
    session = _make_session(db, people["other"])

    with pytest.raises(HTTPException) as exc:
        get_owned_session(session.id, people["owner"], db)

    assert exc.value.status_code == 403
    assert exc.value.detail == "Not your session."


def test_owner_gets_the_session_back(db, people):
    session = _make_session(db, people["owner"])

    returned = get_owned_session(session.id, people["owner"], db)

    assert returned is not None
    assert returned.id == session.id


def test_required_false_returns_none_for_a_missing_session(db, people):
    assert get_owned_session(str(uuid.uuid4()), people["owner"], db, required=False) is None


def test_required_false_still_403s_for_someone_elses_session(db, people):
    """`required=False` is about absence, not authorisation."""
    session = _make_session(db, people["other"])

    with pytest.raises(HTTPException) as exc:
        get_owned_session(session.id, people["owner"], db, required=False)

    assert exc.value.status_code == 403
    assert exc.value.detail == "Not your session."


# ---------------------------------------------------------------------------
# The call site the audit flagged
# ---------------------------------------------------------------------------

def test_abandon_refuses_another_applicants_session(db, people):
    """The old code answered 204 here and silently did nothing — success for a non-owner."""
    session = _make_session(db, people["other"])

    with pytest.raises(HTTPException) as exc:
        abandon_session(
            session.id,
            abandon_token=None,
            db=db,
            current_user=people["owner_user"],
        )

    assert exc.value.status_code == 403
    assert exc.value.detail == "Not your session."
    db.refresh(session)
    assert session.status == "active", "a refused abandon must not change the session"

    # And the owner still can abandon their own session.
    own = _make_session(db, people["owner"])
    abandon_session(own.id, abandon_token=None, db=db, current_user=people["owner_user"])
    db.refresh(own)
    assert own.status == "abandoned"
