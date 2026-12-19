"""AI Guru provenance: the profile's bookkeeping is server truth.

The provider used to be asked for ``sessions_count`` and ``last_updated``. It
copied the date from the previous profile and incremented the seeded counter,
so the page reported a June snapshot no matter how many interviews were graded
(the demo profile sat at "last analyzed 2026-06-05" with three READY sessions).
These tests pin the override.
"""

from __future__ import annotations

import datetime
import sys
from pathlib import Path

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.core.time import utcnow  # noqa: E402
from app.db import Applicant, Base, LiveProblem, LiveSession, LLMParsedRecord, User  # noqa: E402
from app.live_interview import ai_guru as ai_guru_module  # noqa: E402

BOGUS_PROFILE = {
    "summary": "A merged behavioural picture.",
    "strengths": ["Explains trade-offs"],
    "weaknesses": ["Needs more edge cases"],
    "answer_patterns": {
        "explanation_depth": "detailed",
        "example_coverage": "concrete",
        "time_pressure": "steady",
        "context_assumption": "assumes less",
    },
    "technical_skills": {
        "Communication": {"level": "Good", "score_history": [0.6], "trend_summary": "Rising."}
    },
    "role_readiness": {"junior": 80, "mid_level": 55, "senior": 20, "verdict": "Junior-ready."},
    # The model's guesses: both must be overwritten.
    "sessions_count": 99,
    "last_updated": "2026-06-05T18:45:00.000000",
}


@pytest.fixture()
def db():
    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)
    session = sessionmaker(autocommit=False, autoflush=False, bind=engine)()
    session.add(
        User(
            id=1,
            email="guru.provenance@example.com",
            password_hash="x",
            role="student",
            name="Provenance",
            is_active=True,
            is_verified=True,
        )
    )
    session.add(Applicant(user_id=1, applicant_id="app_" + "9" * 32, display_name="Provenance"))
    session.commit()
    try:
        yield session
    finally:
        session.close()
        Base.metadata.drop_all(bind=engine)
        engine.dispose()


def _ready_session(db, applicant_id: int, *, score, completed_at, status="ready") -> LiveSession:
    row = LiveSession(
        applicant_id=applicant_id,
        problem_id="rate-limiter",
        status=status,
        duration_sec=2700,
        overall_score=score,
        completed_at=completed_at,
    )
    db.add(row)
    db.commit()
    db.refresh(row)
    return row


def test_sessions_count_and_last_updated_come_from_the_rows(db, monkeypatch):
    applicant = db.scalars(select(Applicant).filter_by(user_id=1)).first()
    db.add(LiveProblem(id="rate-limiter", title="Rate Limiter", statement="s"))
    db.commit()

    yesterday = utcnow() - datetime.timedelta(days=1)
    _ready_session(db, applicant.id, score=0.4, completed_at=yesterday)
    newest = _ready_session(db, applicant.id, score=0.7, completed_at=utcnow())
    # Neither of these is a graded session: abandoned, and READY-but-unscored.
    _ready_session(db, applicant.id, score=0.9, completed_at=utcnow(), status="abandoned")
    _ready_session(db, applicant.id, score=None, completed_at=utcnow())

    monkeypatch.setattr(ai_guru_module.llm_router, "is_chat_available", lambda: True)
    monkeypatch.setattr(ai_guru_module, "_evaluate_with_llm", lambda **_: dict(BOGUS_PROFILE))

    result = ai_guru_module.generate_live_ai_guru_profile(applicant.id, db)

    assert result is not None
    assert result["sessions_count"] == 2, "only READY + scored sessions count"
    assert result["generated_from_session_id"] == newest.id
    assert result["last_updated"] != BOGUS_PROFILE["last_updated"]
    assert result["last_updated"].startswith(utcnow().date().isoformat())

    db.expire_all()
    stored = db.scalars(select(Applicant).filter_by(user_id=1)).first().candidate_profile
    assert stored["sessions_count"] == 2
    assert stored["generated_from_session_id"] == newest.id


def test_answer_ai_guru_question_grounds_pre_mock_candidate_in_parsed_resume(db, monkeypatch):
    applicant = db.scalars(select(Applicant).filter_by(user_id=1)).first()
    db.add(
        LLMParsedRecord(
            applicant_id=applicant.id,
            raw_llm_output={},
            normalized={
                "personal": {"name": "Asha Rao"},
                "experience": [
                    {
                        "title": "Backend Engineer",
                        "company": "Acme",
                        "start_date": "2023-01",
                        "end_date": "present",
                    }
                ],
                "skills": ["Python", "FastAPI", "PostgreSQL"],
                "projects": [{"name": "Distributed Task Queue"}],
            },
        )
    )
    db.commit()

    captured = {}

    def _fake_chat(**kwargs):
        captured["messages"] = kwargs["messages"]
        return {"content": "- Review PostgreSQL indexing and FastAPI async patterns."}

    monkeypatch.setattr(ai_guru_module.llm_router, "is_chat_available", lambda: True)
    monkeypatch.setattr(ai_guru_module.llm_router, "generate_chat_completion", _fake_chat)

    answer = ai_guru_module.answer_ai_guru_question(applicant.id, db, "What should I review first?")

    assert answer == "- Review PostgreSQL indexing and FastAPI async patterns."
    system_prompt = captured["messages"][0]["content"]
    assert "CANDIDATE RESUME CONTEXT:" in system_prompt
    assert '"has_resume": true' in system_prompt
    assert "Backend Developer" in system_prompt
    assert "PostgreSQL" in system_prompt
    assert "Distributed Task Queue" in system_prompt


def test_answer_ai_guru_question_handles_missing_resume_and_no_mock_sessions(db, monkeypatch):
    applicant = db.scalars(select(Applicant).filter_by(user_id=1)).first()
    captured = {}

    def _fake_chat(**kwargs):
        captured["messages"] = kwargs["messages"]
        return {"content": "Start by uploading your resume or trying a 45-minute mock session."}

    monkeypatch.setattr(ai_guru_module.llm_router, "is_chat_available", lambda: True)
    monkeypatch.setattr(ai_guru_module.llm_router, "generate_chat_completion", _fake_chat)

    answer = ai_guru_module.answer_ai_guru_question(applicant.id, db, "How should I start?")

    assert answer is not None
    system_prompt = captured["messages"][0]["content"]
    assert '"has_resume": false' in system_prompt
    assert '"skills": []' in system_prompt


def test_build_practice_links_routes_behavioral_weaknesses_to_behavioral_mode():
    links = ai_guru_module.build_practice_links(
        [
            "Needs clearer STAR structure when describing cross-functional conflict",
            "Could demonstrate stronger personal ownership and leadership under ambiguity",
            "Improve communication during stakeholder disagreements",
        ]
    )
    assert len(links) == 3
    for link in links:
        assert link["mode"] == "behavioral"
        assert link["url"] == f"/dashboard/interview?problem={link['problem_slug']}&mode=behavioral"
    assert len({link["problem_slug"] for link in links}) == 3


def test_practice_links_do_not_hijack_generic_communication_or_substrings():
    links = ai_guru_module.build_practice_links(
        [
            "Communication",
            "Needs a better startup checklist",
            "Storytelling and framing under pressure",
            "system design tradeoffs",
        ]
    )
    modes = {link["weakness"]: link["mode"] for link in links}
    assert modes["Communication"] != "behavioral"
    assert modes["Needs a better startup checklist"] != "behavioral"
    assert modes["Storytelling and framing under pressure"] != "behavioral"
    assert modes["system design tradeoffs"] == "discussion"


def test_adapters_expose_behavioral_star_labels():
    from app.live_interview.adapters import RUBRIC_LABELS

    assert RUBRIC_LABELS["story_structure_star"] == "STAR Story Structure"
    assert RUBRIC_LABELS["ownership_impact"] == "Ownership & Impact"
    assert RUBRIC_LABELS["reflection_growth"] == "Reflection & Growth"
