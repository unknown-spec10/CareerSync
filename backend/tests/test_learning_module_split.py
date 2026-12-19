"""Behavioural guard for the learning-module split (P1-10).

The split moved the discovery clients into :mod:`app.learning.discovery` and the prompt
text/JSON repair into :mod:`app.learning.prompts`. This file used to pin that split with
identity assertions (``generator.X is discovery.X``), which only proved that a re-export
block existed. It now asserts what callers observe instead:

* the public entry point still returns the plain-dict contract ``learning.router`` reads
  with ``.get()``, on both its fresh and its cached branch;
* the moved helpers keep their behaviour where they are now owned;
* patching the owning prompt module's JSON repair still steers the entry point, because
  that lookup happens inside :mod:`app.learning.prompts` — a failed repair aborts the
  generation instead of charging for a template.

The orchestrator resolves the search/LeetCode names it imports in its own module
namespace, so those patches stay at ``app.learning.generator``: they are the seam the
existing suite uses, and patching ``learning.discovery`` for them would be a silent no-op.

Private in-memory engine only: no ``SessionLocal``, no ``with TestClient(...)``.
"""

from __future__ import annotations

import datetime
import json
import uuid

import pytest
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

import app.learning.discovery as discovery
import app.learning.generator as generator
import app.learning.prompts as prompts
from app.config import settings
from app.core.time import utcnow
from app.db import (
    Applicant,
    Base,
    CreditAccount,
    CreditUsageStats,
    LiveDebrief,
    LiveProblem,
    LiveSession,
    User,
)

STATS = {
    "vid_good": {"view_count": 200_000, "like_count": 15_000, "duration_seconds": 2_700},
    "vid_short": {"view_count": 1_000_000, "like_count": 50_000, "duration_seconds": 120},
}


def _valid_path_reply(**kwargs):
    """A real (minimal) model reply per call: diagnose, then grounded assembly.

    There is no template fallback for the paid artefact, so both calls must
    produce real output; the stub tells them apart by prompt.
    """
    prompt = kwargs["messages"][0]["content"]
    if "diagnosing concrete learning objectives" in prompt:
        return {
            "content": json.dumps(
                {
                    "objectives": [
                        {
                            "title": "Explain Python concurrency fundamentals",
                            "evidence": "Misunderstood the GIL.",
                            "youtube_queries": ["python gil tutorial", "python threads explained"],
                            "leetcode_tags": ["concurrency"],
                            "leetcode_difficulty_hint": "Medium",
                            "kind": "coding",
                        }
                    ]
                }
            )
        }
    return {
        "content": json.dumps(
            {
                "roadmap_stages": [
                    {
                        "week": "Week 1",
                        "objective_ref": "O1",
                        "skill_focus": "Python",
                        "action": "Practise",
                        "why_recommended": "Weak skill",
                        "what_it_achieves": "Fluency",
                        "video_ref": None,
                        "problems": [],
                    }
                ],
                "recommended_projects": [
                    {
                        "title": "Threaded CLI",
                        "description": "Build it; done when threads are explained.",
                        "skills_practiced": ["Python"],
                    }
                ],
            }
        )
    }


def _seed_session(db) -> LiveSession:
    """One READY live session whose debrief carries a weak area — the entry point's input."""
    user = User(
        email=f"split_{uuid.uuid4().hex[:8]}@example.com",
        password_hash="x",
        role="student",
        name="Split",
        is_active=True,
        is_verified=True,
    )
    db.add(user)
    db.flush()
    applicant = Applicant(
        user_id=user.id, applicant_id=f"app_{uuid.uuid4().hex[:8]}", display_name="Split"
    )
    db.add(applicant)
    db.commit()
    db.refresh(applicant)

    account = CreditAccount(
        applicant_id=applicant.id,
        current_credits=50,
        total_earned=50,
        next_refill_at=utcnow() + datetime.timedelta(days=7),
        weekly_credit_limit=60,
    )
    db.add(account)
    db.commit()
    db.add(CreditUsageStats(account_id=account.id))
    db.commit()

    if db.get(LiveProblem, "rate-limiter") is None:
        db.add(LiveProblem(id="rate-limiter", title="Rate Limiter", statement="s"))
        db.flush()
    session = LiveSession(
        id=str(uuid.uuid4()),
        applicant_id=applicant.id,
        problem_id="rate-limiter",
        status="ready",
        overall_score=0.3,
        completed_at=utcnow(),
    )
    db.add(session)
    db.flush()
    db.add(
        LiveDebrief(
            session_id=session.id,
            payload={
                "executive_summary": "Weak on Python concurrency.",
                "rubric": {
                    "problem_solving": {"score": 1, "max": 5, "summary": "Misunderstood the GIL."},
                    "code_quality": {"score": 3, "max": 5, "summary": "Adequate."},
                    "communication": {"score": 3, "max": 5, "summary": "Adequate."},
                    "ai_collaboration": {"score": 3, "max": 5, "summary": "Adequate."},
                },
                "key_moments": [
                    {
                        "id": "m1",
                        "timestamp": "01:00",
                        "headline": "Python GIL gaps",
                        "code_diff": "",
                        "note": "Shallow answer.",
                    }
                ],
                "study_plan": [{"title": "GIL and threads", "detail": "Rehearse the GIL model."}],
            },
        )
    )
    db.commit()
    return session


@pytest.fixture()
def learning_env():
    """Private in-memory engine seeded with one completed interview."""
    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)
    testing_session = sessionmaker(autocommit=False, autoflush=False, bind=engine)
    db = testing_session()
    try:
        yield db, _seed_session(db)
    finally:
        db.close()
        Base.metadata.drop_all(bind=engine)


def _offline_pipeline(monkeypatch):
    """Keep the pipeline off the network: no YouTube key, no LeetCode, no chat provider."""
    monkeypatch.setattr(settings, "YOUTUBE_DATA_API_KEY", "")
    monkeypatch.setattr(generator, "fetch_leetcode_candidates", lambda *a, **k: [])
    monkeypatch.setattr(prompts.llm_router, "generate_chat_completion", _valid_path_reply)


def test_generate_learning_path_returns_the_plain_dict_the_route_reads(learning_env, monkeypatch):
    """Both return sites must be the plain dict ``router`` reads with ``.get()``."""
    db, session = learning_env
    _offline_pipeline(monkeypatch)

    path = generator.generate_learning_path(session.id, db)

    assert type(path) is dict
    assert path.get("path_id") == path["id"]
    assert path["already_exists"] is False
    # skill_gaps is computed deterministically from the seeded rubric
    # (1/5 weak; 3/5 = 0.6 moderate) — the model no longer emits it.
    assert path["skill_gaps"] == {
        "Problem Solving": "weak",
        "Code Quality": "moderate",
        "Communication": "moderate",
        "AI Collaboration": "moderate",
    }

    # The session-idempotency branch is the second return site.
    cached = generator.generate_learning_path(session.id, db)
    assert type(cached) is dict
    assert cached["already_exists"] is True
    assert cached.get("path_id") == path["id"]


def test_patching_the_owning_prompt_module_aborts_the_entry_point(learning_env, monkeypatch):
    """``assemble_curriculum`` resolves its JSON repair inside ``learning.prompts``.

    Patching the owning module's repair must abort the paid generation — there is no
    template fallback to charge for. (Diagnose degrades to its deterministic
    fallback under the same breakage; assembly is the paid artefact.) The moved
    code is reached through the public entry point, not through a re-export.
    """
    db, session = learning_env
    monkeypatch.setattr(settings, "YOUTUBE_DATA_API_KEY", "")
    monkeypatch.setattr(generator, "fetch_leetcode_candidates", lambda *a, **k: [])
    monkeypatch.setattr(
        prompts.llm_router,
        "generate_chat_completion",
        lambda **kw: {"content": '{"not": "a learning path"}'},
    )

    def _unrepairable(_content):
        raise ValueError("unrepairable provider reply")

    monkeypatch.setattr(prompts, "parse_json_payload", _unrepairable)

    with pytest.raises(prompts.ProviderOutputUnavailable):
        generator.generate_learning_path(session.id, db)

    assert db.scalar(select(func.count()).select_from(generator.LearningPath)) == 0
    account = db.scalars(select(CreditAccount)).first()
    assert account.current_credits == 50


def test_moved_duration_and_json_helpers_keep_their_behaviour():
    """The helpers the orchestrator depends on live — and behave — in their new modules."""
    assert discovery.parse_iso8601_duration("PT1H2M10S") == 3730
    assert discovery.parse_iso8601_duration("PT15M33S") == 933
    assert discovery.parse_iso8601_duration("not-a-duration") == 0
    assert prompts.parse_json_payload('```json\n{"a": 1}\n```') == {"a": 1}
    assert prompts.parse_json_payload('[{"skill": "Python"}]') == [{"skill": "Python"}]


def test_moved_video_ranking_keeps_its_heuristics():
    """The quality filter moved to ``learning.discovery`` and still drops bad videos."""
    videos = [
        {
            "video_id": "vid_good",
            "title": "Python Full Course",
            "channel_title": "freeCodeCamp.org",
            "published_at": "2024-01-01T00:00:00Z",
        },
        {
            "video_id": "vid_short",
            "title": "Python in 2 minutes",
            "channel_title": "freeCodeCamp.org",
            "published_at": "2024-01-01T00:00:00Z",
        },
    ]

    ranked = discovery.rank_candidate_videos(videos, STATS, {"freeCodeCamp.org"})

    assert [video["video_id"] for video in ranked] == ["vid_good"]
    assert ranked[0]["score"] > 0
