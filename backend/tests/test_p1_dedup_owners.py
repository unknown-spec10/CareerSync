"""Owners for the five duplicated behaviours de-duplicated in this remediation wave.

Every test drives the extracted owner directly against a private in-memory engine —
never ``SessionLocal`` and never a ``TestClient`` — so a future copy of the old inline
logic (a second cooldown calculation, a bespoke charge, a hardcoded 0.60) fails here.
"""
from __future__ import annotations

import datetime
import logging
import sys
from pathlib import Path
from urllib.parse import urlparse

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.core.credit_service import CreditService  # noqa: E402
from app.db import (  # noqa: E402
    Applicant,
    Base,
    CreditAccount,
    CreditTransaction,
    InterviewAnswer,
    InterviewQuestion,
    InterviewSession,
    JobRecommendation,
)
from app.email_verification import _send  # noqa: E402
from app.interview import service as interview_service  # noqa: E402
from app.interview.service import (  # noqa: E402
    get_weak_skills,
    get_weak_skills_for_sessions,
)
from app import email_verification  # noqa: E402
from app.routers.media import (  # noqa: E402
    avatar_key,
    avatar_object_key,
    avatar_public_url,
)
from app.routers.recommendations import cooldown_state  # noqa: E402


@pytest.fixture(name="db")
def fixture_db():
    """Private in-memory engine; the application's SessionLocal is never touched."""
    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)
    session = sessionmaker(autocommit=False, autoflush=False, bind=engine)()
    try:
        yield session
    finally:
        session.close()
        Base.metadata.drop_all(bind=engine)
        engine.dispose()


def _applicant(db, suffix: str = "dedup") -> Applicant:
    applicant = Applicant(applicant_id=f"app_{suffix}", display_name="Dedup Test")
    db.add(applicant)
    db.commit()
    db.refresh(applicant)
    return applicant


def _credit_account(db, applicant: Applicant, credits: int = 10) -> CreditAccount:
    account = CreditAccount(
        applicant_id=applicant.id,
        current_credits=credits,
        total_earned=credits,
        next_refill_at=datetime.datetime.utcnow() + datetime.timedelta(days=7),
    )
    db.add(account)
    db.commit()
    db.refresh(account)
    return account


# ---------------------------------------------------------------- P1-7 charge owner


def test_charge_for_success_spends_once_and_returns_none(db):
    applicant = _applicant(db)
    account = _credit_account(db, applicant)

    result = CreditService(db).charge_for_success(
        applicant.id,
        "full_interview",
        4,
        description="test charge",
        reference_type="interview_session",
    )

    assert result is None
    db.refresh(account)
    assert account.current_credits == 6
    transaction = db.query(CreditTransaction).filter_by(
        account_id=account.id, transaction_type="spend"
    ).one()
    assert transaction.amount == -4
    assert transaction.reference_type == "interview_session"


def test_charge_for_success_logs_with_traceback_and_reraises(db, monkeypatch, caplog):
    def boom(*_args, **_kwargs):
        raise RuntimeError("provider down")

    monkeypatch.setattr(CreditService, "spend_credits", boom)

    with caplog.at_level(logging.ERROR, logger="app.core.credit_service"):
        with pytest.raises(RuntimeError, match="provider down"):
            CreditService(db).charge_for_success(42, "full_interview", 5)

    failures = [
        record for record in caplog.records
        if record.levelno == logging.ERROR and "Credit charge failed" in record.getMessage()
    ]
    assert failures, caplog.text
    assert failures[0].exc_info, "the failure must be logged with its traceback"


# --------------------------------------------------------------- P1-6 cooldown owner


def test_cooldown_state_reports_window_expiry_and_absence(db):
    applicant = _applicant(db, "cooldown")

    fresh = datetime.datetime.utcnow() - datetime.timedelta(hours=2)
    db.add(JobRecommendation(
        applicant_id=applicant.id, job_id=1, score=0.5, computed_at=fresh,
    ))
    db.commit()

    last_computed, in_cooldown, expires_at = cooldown_state(applicant.id, db)
    assert last_computed == fresh
    assert in_cooldown is True
    assert expires_at == fresh + datetime.timedelta(hours=24)

    db.query(JobRecommendation).delete()
    stale = datetime.datetime.utcnow() - datetime.timedelta(hours=25)
    db.add(JobRecommendation(
        applicant_id=applicant.id, job_id=2, score=0.5, computed_at=stale,
    ))
    db.commit()
    assert cooldown_state(applicant.id, db) == (stale, False, None)

    db.query(JobRecommendation).delete()
    db.commit()
    assert cooldown_state(applicant.id, db) == (None, False, None)


# ---------------------------------------------------------------- P1-9 avatar owner


def test_avatar_key_and_url_have_one_scheme():
    assert avatar_key(7, "me.jpg") == "avatars/7/me.jpg"
    assert urlparse(avatar_public_url(7)).path == "/api/media/avatar/7"


def test_avatar_object_key_accepts_keys_and_legacy_urls_but_not_foreign_users():
    assert avatar_object_key("avatars/7/me.jpg", 7) == "avatars/7/me.jpg"
    assert avatar_object_key("/static/avatars/7/old.png", 7) == "avatars/7/old.png"
    assert avatar_object_key(
        "https://storage.googleapis.com/bucket/avatars/7/old.png", 7
    ) == "avatars/7/old.png"
    assert avatar_object_key("avatars/8/other.png", 7) == ""
    assert avatar_object_key("", 7) == ""


# ------------------------------------------------------------------ P1-8 email owner


def _configured_smtp(monkeypatch):
    monkeypatch.setattr(email_verification.settings, "GMAIL_USER", "bot@example.com")
    monkeypatch.setattr(email_verification.settings, "GMAIL_APP_PASSWORD", "secret")


def test_send_builds_one_multipart_message(monkeypatch):
    _configured_smtp(monkeypatch)
    delivered = {}

    def fake_smtp(msg, user, password):
        delivered["msg"] = msg

    monkeypatch.setattr(email_verification, "_smtp_send", fake_smtp)

    assert _send(
        "Subject line", "<p>hi</p>",
        to_email="user@example.com", text="hi", what="verification email",
    ) is True

    msg = delivered["msg"]
    assert msg["To"] == "user@example.com"
    assert msg["Subject"] == "Subject line"
    assert len(msg.get_payload()) == 2, "plain-text and HTML alternatives must both ride along"


def test_send_returns_false_and_logs_the_sender_specific_message(monkeypatch, caplog):
    _configured_smtp(monkeypatch)

    def boom(*_args, **_kwargs):
        raise OSError("smtp down")

    monkeypatch.setattr(email_verification, "_smtp_send", boom)

    with caplog.at_level(logging.ERROR, logger="app.email_verification"):
        ok = _send(
            "Subject", "<p>x</p>",
            to_email="user@example.com", text="x", what="password reset code",
        )

    assert ok is False
    assert any(
        "Failed to send password reset code to user@example.com" in record.getMessage()
        and record.exc_info
        for record in caplog.records
    ), caplog.text


def test_send_without_credentials_returns_false(monkeypatch):
    monkeypatch.setattr(email_verification.settings, "GMAIL_USER", "")
    monkeypatch.setattr(email_verification.settings, "GMAIL_APP_PASSWORD", "")

    assert _send(
        "Subject", "<p>x</p>",
        to_email="user@example.com", text="x", what="verification code",
    ) is False


# ------------------------------------------------------------ P1-12 weak-skill owner


def _seed_interview(db, applicant: Applicant) -> None:
    db.add(InterviewSession(
        id="s1", applicant_id=applicant.id, interview_type="technical",
        difficulty="medium", total_questions=4,
    ))
    db.flush()
    for index, (tag, score) in enumerate(
        [("Python", 0.9), ("Python", 0.9), ("SQL", 0.2), ("React", 0.3)]
    ):
        question = InterviewQuestion(
            id=f"q{index}", session_id="s1", order_index=index,
            question_text=f"Question {index}", skill_tag=tag,
            difficulty_level="medium",
        )
        db.add(question)
        db.flush()
        db.add(InterviewAnswer(
            id=f"a{index}", session_id="s1", question_id=question.id,
            answer_text="answer", score=score, status="evaluated",
        ))
    db.commit()


def test_weak_skill_aggregation_is_one_config_driven_owner(db, monkeypatch):
    applicant = _applicant(db, "weak")
    _seed_interview(db, applicant)

    # Single-session shape (results payload) and multi-session shape (history
    # context) go through the same aggregation, weakest-first in question order.
    assert get_weak_skills("s1", db) == ["SQL", "React"]
    assert get_weak_skills_for_sessions(["s1"], db) == ["SQL", "React"]
    assert get_weak_skills_for_sessions(["s1", "missing-session"], db) == ["SQL", "React"]
    assert get_weak_skills_for_sessions([], db) == []

    # Callers that want a shortlist wrap the owner rather than re-deriving it.
    assert get_weak_skills_for_sessions(["s1"], db, limit=1) == ["SQL"]

    # The threshold is the configured one, not a hardcoded 0.60.
    monkeypatch.setitem(interview_service.INTERVIEW_CONFIG_V2, "WEAK_SKILL_THRESHOLD", 0.1)
    assert get_weak_skills("s1", db) == []
