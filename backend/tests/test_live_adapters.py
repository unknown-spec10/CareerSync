"""Live downstream adapters (coexistence): new helpers land and are tested
now; call sites in recommendation/learning switch at Phase 5 cutover.
"""

import datetime

from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.db import LiveSession
from app.live_interview.adapters import (
    debrief_missing_concepts,
    debrief_objective_digest,
    debrief_skill_gaps,
    debrief_weak_skills,
    fetch_live_interview_score,
)
from app.recommendation.persistence import fetch_interview_score

engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
LiveSession.__table__.create(engine)
TestingSessionLocal = sessionmaker(bind=engine)


def _payload():
    return {
        "executive_summary": "Mixed.",
        "rubric": {
            "problem_solving": {
                "score": 2,
                "max": 5,
                "summary": "Jumped to code without clarifying.",
            },
            "code_quality": {"score": 4.5, "max": 5, "summary": "Clean structure."},
            "communication": {"score": 3, "max": 5, "summary": "Explained trade-offs when probed."},
            "ai_collaboration": {
                "score": 1,
                "max": 5,
                "summary": "Pasted a helper and could not explain it.",
            },
        },
        "key_moments": [
            {
                "id": "m1",
                "timestamp": "05:00",
                "headline": "Pasted eviction helper unverified",
                "code_diff": "",
                "note": "Audit failed.",
            }
        ],
        "study_plan": [
            {"title": "State complexity before pasting", "detail": "Say the Big-O aloud first."},
            {"title": "Clarify constraints first", "detail": "Ask about concurrency early."},
        ],
    }


def test_debrief_weak_skills_from_rubric_only():
    skills = debrief_weak_skills(_payload())
    # code_quality 4.5/5 is not weak; communication 3/5 = 0.6 is not < 0.6.
    # Key-moment headlines are sentences, not skills, and must NOT leak into
    # the weak-skill list (they polluted search buckets in the real run).
    assert skills[0] == "Problem Solving"
    assert "AI Collaboration" in skills
    assert "Code Quality" not in skills
    assert "Pasted eviction helper unverified" not in skills
    assert debrief_weak_skills({"rubric": {}}) == []
    assert debrief_weak_skills(None) == []


def test_debrief_missing_concepts_joins_weak_summaries_and_plan():
    text = debrief_missing_concepts(_payload())
    assert "Jumped to code without clarifying." in text
    assert "Pasted a helper and could not explain it." in text
    assert "State complexity before pasting" in text
    assert debrief_missing_concepts(None) == ""


def test_debrief_skill_gaps_grades_every_rubric_deterministically():
    # 2/5 weak, 4.5/5 strong, 3/5 = 0.6 moderate (not weak), 1/5 weak.
    assert debrief_skill_gaps(_payload()) == {
        "Problem Solving": "weak",
        "Code Quality": "strong",
        "Communication": "moderate",
        "AI Collaboration": "weak",
    }
    assert debrief_skill_gaps({"rubric": {}}) == {}
    assert debrief_skill_gaps(None) == {}


def test_debrief_objective_digest_carries_detail_weakest_first():
    digest = debrief_objective_digest(
        _payload(),
        problem_attempted={
            "id": "lru-cache",
            "title": "Design an LRU Cache",
            "difficulty": "medium",
        },
        overall_score=0.42,
    )
    assert digest["overall_score"] == 0.42
    assert digest["problem_attempted"]["id"] == "lru-cache"
    assert [row["label"] for row in digest["rubric"]] == [
        "AI Collaboration",
        "Problem Solving",
        "Communication",
        "Code Quality",
    ]
    assert digest["rubric"][0]["summary"] == "Pasted a helper and could not explain it."
    assert digest["study_plan"][0]["title"] == "State complexity before pasting"
    assert digest["key_moments"][0]["headline"] == "Pasted eviction helper unverified"
    assert debrief_objective_digest(None)["rubric"] == []


def test_fetch_live_score_skips_unscored_ready_sessions():
    db = TestingSessionLocal()
    try:
        base = datetime.datetime(2026, 1, 1, 12, 0, 0)
        db.add_all(
            [
                LiveSession(
                    id="aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
                    applicant_id=7,
                    problem_id="lru-cache",
                    status="ready",
                    overall_score=0.5,
                    created_at=base,
                    completed_at=base,
                ),
                LiveSession(
                    id="bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
                    applicant_id=7,
                    problem_id="lru-cache",
                    status="ready",
                    overall_score=None,
                    created_at=base + datetime.timedelta(days=1),
                    completed_at=base + datetime.timedelta(days=1),
                ),
                LiveSession(
                    id="cccccccc-cccc-cccc-cccc-cccccccccccc",
                    applicant_id=7,
                    problem_id="lru-cache",
                    status="evaluating",
                    overall_score=0.99,
                    created_at=base + datetime.timedelta(days=2),
                    completed_at=base + datetime.timedelta(days=2),
                ),
            ]
        )
        db.commit()

        # Newer unscored READY must not shadow the older scored one; the
        # EVALUATING row is not a signal at all.
        assert fetch_live_interview_score(db, 7) == 0.5
        assert fetch_live_interview_score(db, 999) is None
        # Coexistence: the legacy reader still resolves (old tables) and is
        # untouched until the Phase 5 switch.
        assert callable(fetch_interview_score)
    finally:
        db.close()
        LiveSession.__table__.drop(engine)
