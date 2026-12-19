"""
Unit tests for the reconstructed Learning Path module.
Covers duration parsing, video filtering heuristics, daily limits, and dynamic credit policies.
"""

import datetime
import os
import sys
import uuid
from unittest.mock import patch

import pytest

# Add parent directory to path for imports
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from sqlalchemy import delete, select

from app.config import CREDIT_CONFIG, settings
from app.core.time import utcnow
from app.db import (
    Applicant,
    CreditAccount,
    CreditUsageStats,
    LearningPath,
    LiveDebrief,
    LiveProblem,
    LiveSession,
    SessionLocal,
    SystemConfiguration,
    User,
)
from app.learning.discovery import parse_iso8601_duration, rank_candidate_videos, youtube_cache_key
from app.learning.generator import generate_learning_path


def _ready_live_session(db, applicant, overall_score=0.3):
    """A READY live session whose debrief carries the DBMS weak area the
    old Q/A fixtures used to express (generator reads debriefs now)."""
    if db.get(LiveProblem, "rate-limiter") is None:
        db.add(LiveProblem(id="rate-limiter", title="Rate Limiter", statement="s"))
        db.flush()
    session = LiveSession(
        applicant_id=applicant.id,
        problem_id="rate-limiter",
        status="ready",
        overall_score=overall_score,
        completed_at=utcnow(),
    )
    db.add(session)
    db.flush()
    db.add(
        LiveDebrief(
            session_id=session.id,
            payload={
                "executive_summary": "Weak on DBMS indexing.",
                "rubric": {
                    "problem_solving": {
                        "score": 1,
                        "max": 5,
                        "summary": "Missing B-Tree indexing depth.",
                    },
                    "code_quality": {"score": 3, "max": 5, "summary": "Adequate."},
                    "communication": {"score": 3, "max": 5, "summary": "Adequate."},
                    "ai_collaboration": {"score": 3, "max": 5, "summary": "Adequate."},
                },
                "key_moments": [
                    {
                        "id": "m1",
                        "timestamp": "01:00",
                        "headline": "DBMS indexing gaps",
                        "code_diff": "",
                        "note": "No B-Tree detail.",
                    }
                ],
                "study_plan": [
                    {
                        "title": "B-Tree indexing",
                        "detail": "Learn clustered vs non-clustered indexes.",
                    }
                ],
            },
        )
    )
    db.commit()
    db.refresh(session)
    return session


@pytest.fixture(scope="module")
def db():
    """Database session fixture."""
    session = SessionLocal()
    try:
        yield session
    finally:
        session.close()


@pytest.fixture(scope="module")
def test_user_and_applicant(db):
    """Creates a student user and applicant profile with credit balances for testing."""
    test_uid = f"lp_test_user_{uuid.uuid4().hex[:8]}"

    # Create user
    user = User(
        email=f"{test_uid}@example.com", password_hash="fake_hash", role="student", is_verified=True
    )
    db.add(user)
    db.commit()
    db.refresh(user)

    # Create applicant
    applicant = Applicant(
        user_id=user.id,
        applicant_id=f"app_{test_uid}",
        display_name="Learning Path Test Applicant",
        location_city="Pune",
    )
    db.add(applicant)
    db.commit()
    db.refresh(applicant)

    # Create credit account with 50 credits
    credit_account = CreditAccount(
        applicant_id=applicant.id,
        current_credits=50,
        total_earned=50,
        next_refill_at=utcnow() + datetime.timedelta(days=7),
        weekly_credit_limit=60,
    )
    db.add(credit_account)
    db.commit()
    db.refresh(credit_account)

    stats = CreditUsageStats(account_id=credit_account.id)
    db.add(stats)
    db.commit()

    yield user, applicant

    # Cleanup
    db.execute(delete(LearningPath).filter_by(applicant_id=applicant.id))
    db.execute(delete(CreditUsageStats).filter_by(account_id=credit_account.id))
    db.execute(delete(CreditAccount).filter_by(applicant_id=applicant.id))

    sessions = db.scalars(select(LiveSession).filter_by(applicant_id=applicant.id)).all()
    for s in sessions:
        db.delete(s)  # cascades turns/events/debrief at the ORM level

    db.delete(applicant)
    db.delete(user)
    db.commit()


def test_parse_iso8601_duration():
    """Verify parse_iso8601_duration correctly parses YouTube duration strings into seconds."""
    assert parse_iso8601_duration("PT5M") == 300
    assert parse_iso8601_duration("PT15M33S") == 933
    assert parse_iso8601_duration("PT1H2M10S") == 3730
    assert parse_iso8601_duration("") == 0
    assert parse_iso8601_duration("Invalid") == 0


def test_rank_candidate_videos():
    """Verify video scoring (floor, sweet spot, trusted channel, engagement)."""
    videos = [
        {
            "video_id": "vid1",
            "title": "React For Beginners",
            "channel": "freeCodeCamp.org",
            "published_at": "2024-01-01T00:00:00Z",
        },
        {
            "video_id": "vid2",
            "title": "React Advanced Hacks",
            "channel": "SomeRandomGuy",
            "published_at": "2024-01-01T00:00:00Z",
        },
        {
            "video_id": "vid3",
            "title": "React in 2 Seconds",
            "channel": "Fireship",
            "published_at": "2024-01-01T00:00:00Z",
        },
    ]

    stats_map = {
        "vid1": {
            "view_count": 200000,
            "like_count": 15000,
            "duration_iso": "PT45M",  # 2700s (Quality length)
        },
        "vid2": {"view_count": 150000, "like_count": 8000, "duration_iso": "PT45M"},
        "vid3": {
            "view_count": 1000000,
            "like_count": 50000,
            "duration_iso": "PT2M",  # 120s (Disqualified for duration < 10 mins)
        },
    }

    trusted_channels = {"freeCodeCamp.org", "CS50", "Fireship"}

    ranked = rank_candidate_videos(videos, stats_map, trusted_channels)

    # Assertions
    # vid3 is below the 3-minute sanity floor (120s), so it is dropped.
    video_ids = [v["video_id"] for v in ranked]
    assert "vid3" not in video_ids

    # vid1 should rank higher than vid2 because it belongs to a trusted channel (freeCodeCamp.org)
    assert ranked[0]["video_id"] == "vid1"
    assert ranked[0]["score"] > ranked[1]["score"]


@patch("app.learning.generator.search_youtube_with_rotation")
@patch("app.learning.generator.fetch_video_stats_with_rotation")
@patch("app.learning.prompts.llm_router.generate_chat_completion")
def test_generate_learning_path_orchestrator(
    mock_generate_chat_completion, mock_stats, mock_search, db, test_user_and_applicant, monkeypatch
):
    """Test full learning path generation orchestration including credit spending and daily limits."""
    user, applicant = test_user_and_applicant

    # The YouTube discovery path is opt-in via YOUTUBE_DATA_API_KEY; the test
    # must not depend on a real key being present in the environment (LLM/search
    # keys are intentionally empty). Patch the canonical (not shim) call sites.
    monkeypatch.setattr(settings, "YOUTUBE_DATA_API_KEY", "test-youtube-key")

    # 1. Setup a READY live session (debrief carries the DBMS weak area)
    session = _ready_live_session(db, applicant, overall_score=0.4)

    # 2. Setup API mocks
    mock_search.return_value = [
        {
            "video_id": "dbms_vid1",
            "title": "DBMS Indexing Full Tutorial",
            "channel": "freeCodeCamp.org",
            "thumbnail": "http://img.com",
            "published_at": "2024-01-01T00:00:00Z",
        }
    ]

    mock_stats.return_value = {
        "dbms_vid1": {"view_count": 80000, "like_count": 5000, "duration_iso": "PT25M"}
    }

    # Mock diagnose call and grounded-assembly call. Assembly picks the
    # retrieved video/problem by ref (V1/P1); hydration supplies the rest.
    mock_res_queries = {
        "content": (
            '{"objectives": [{"title": "Handle empty inputs and boundary checks in indexing code",'
            ' "evidence": "Missing B-Tree indexing depth.",'
            ' "youtube_queries": ["dbms indexing tutorial", "dbms b-tree tutorial"],'
            ' "leetcode_tags": ["database"], "leetcode_difficulty_hint": "Easy", "kind": "coding"}]}'
        )
    }
    mock_res_pathway = {
        "content": """{
        "roadmap_stages": [{
            "week": "Week 1",
            "objective_ref": "O1",
            "skill_focus": "DBMS indexing boundaries",
            "action": "Learn database indexing",
            "why_recommended": "DBMS indexing is weak",
            "what_it_achieves": "DBMS knowledge",
            "video_ref": "V1",
            "problems": [{"problem_ref": "P1", "practice_focus": "Say the index trade-off aloud before coding."}]
        }],
        "recommended_projects": [{
            "title": "Indexing drill app",
            "description": "Build a tiny query demo; done when empty-input queries are handled.",
            "skills_practiced": ["DBMS"]
        }]
    }"""
    }

    # Each new generation makes one query-planning call and one structuring call.
    # There is no template fallback any more, so every generation needs real output.
    mock_generate_chat_completion.side_effect = [
        mock_res_queries,
        mock_res_pathway,
        mock_res_queries,
        mock_res_pathway,
    ]

    # 3. Check starting credits
    acct = db.scalars(select(CreditAccount).filter_by(applicant_id=applicant.id)).first()
    start_credits = acct.current_credits
    assert start_credits >= 10

    # 4. Generate first learning path
    path = generate_learning_path(session.id, db)

    assert path is not None
    assert path["id"] is not None
    # skill_gaps is computed from the rubric in Python now: problem_solving
    # 1/5 is weak, the 3/5 dimensions are moderate — never the model's word.
    assert path["skill_gaps"]["Problem Solving"] == "weak"
    assert path["recommended_courses"][0]["video_id"] == "dbms_vid1"
    assert path["topics_outline"][0]["video"]["video_id"] == "dbms_vid1"
    assert path["practice_problems"][0]["practice_focus"]

    # Verify credits deducted (cost = 10)
    db.refresh(acct)
    assert acct.current_credits == start_credits - 10

    # 5. Test idempotency / caching: running a second time on the same session should not deduct credits
    path2 = generate_learning_path(session.id, db)
    assert path2["id"] == path["id"]
    db.refresh(acct)
    assert acct.current_credits == start_credits - 10  # still -10

    # 6. Test daily limit: create more completed sessions to hit the cap of 2 per day
    session2 = _ready_live_session(db, applicant)
    session3 = _ready_live_session(db, applicant)

    # Let's generate for session2 (should succeed, taking daily count to 2)
    path3 = generate_learning_path(session2.id, db)
    assert path3 is not None

    # Let's generate for session3: the daily cap now trips in
    # CreditService.check_eligibility's daily-usage guard (two 10-credit
    # generations against MAX_DAILY_CREDITS_USAGE) before the generator's own
    # 2-per-day check, so assert that exact user-facing contract.
    with pytest.raises(ValueError) as exc_info:
        generate_learning_path(session3.id, db)
    daily_cap = CREDIT_CONFIG["MAX_DAILY_CREDITS_USAGE"]
    assert str(exc_info.value) == (
        f"Daily usage limit reached ({daily_cap}/{daily_cap} credits used today). "
        "Remaining today: 0"
    )


def test_generate_learning_path_holds_no_transaction_across_network_calls(db, monkeypatch):
    """The generator must not carry an open DB transaction into a network call.

    Reads (idempotency, daily count, weak skills, parsed record) auto-begin a
    transaction; if it is not ended after the read phase, SQLite keeps that read
    transaction — and its write lock — for the provider's latency and every
    YouTube/LeetCode round trip. The evaluator fixed the same class of bug
    (``db.commit()`` before the provider call); this pins the learning path.
    """
    monkeypatch.setattr(settings, "YOUTUBE_DATA_API_KEY", "test-youtube-key")
    # Isolate the in-process cache so the search below is a real cache miss.
    monkeypatch.setattr("app.learning.generator._YOUTUBE_MEMORY_CACHE", {})

    tag = uuid.uuid4().hex[:8]
    user = User(
        email=f"lp_txn_{tag}@example.com",
        password_hash="fake_hash",
        role="student",
        is_verified=True,
    )
    db.add(user)
    db.commit()
    db.refresh(user)

    applicant = Applicant(
        user_id=user.id,
        applicant_id=f"app_lp_txn_{tag}",
        display_name="Learning Path Transaction Test",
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
    db.refresh(account)
    db.add(CreditUsageStats(account_id=account.id))
    db.commit()

    session = _ready_live_session(db, applicant)

    query = f"dbms indexing tutorial {tag}"  # unique => config-cache miss too
    cached_query = f"dbms b-tree tutorial {tag}"
    cached_videos = [
        {
            "video_id": "dbms_vid2",
            "title": "DBMS B-Tree Deep Dive",
            "channel": "CS50",
            "thumbnail": "http://img2.com",
            "published_at": "2024-01-01T00:00:00Z",
        }
    ]
    # Pre-seed the SystemConfiguration cache so the second query is a hit. A hit does
    # no save (no commit), which is exactly how a read transaction used to leak into
    # the stats and LeetCode calls.
    cache_row = SystemConfiguration(
        key=youtube_cache_key(cached_query),
        value={"query": cached_query, "results": cached_videos, "cached_at": utcnow().isoformat()},
        description="test cached YouTube search",
        category="cache",
    )
    db.add(cache_row)
    db.commit()

    observed = {"llm": [], "search": [], "stats": [], "leetcode": []}
    pathway = {
        "content": """{
        "roadmap_stages": [{
            "week": "Week 1",
            "objective_ref": "O1",
            "skill_focus": "DBMS indexing",
            "action": "Learn indexing",
            "why_recommended": "DBMS is weak",
            "what_it_achieves": "DBMS knowledge",
            "video_ref": "V1",
            "problems": [{"problem_ref": "P1", "practice_focus": "Narrate the trade-off before coding."}]
        }],
        "recommended_projects": [{
            "title": "Indexing demo",
            "description": "Build a query demo; done when it handles empty input.",
            "skills_practiced": ["DBMS"]
        }]
    }"""
    }

    def llm_stub(**kwargs):
        observed["llm"].append(db.in_transaction())
        if len(observed["llm"]) == 1:
            return {
                "content": (
                    '{"objectives": [{"title": "DBMS indexing boundaries",'
                    ' "evidence": "Missing B-Tree indexing depth.",'
                    f' "youtube_queries": ["{query}", "{cached_query}"],'
                    ' "leetcode_tags": ["database"], "leetcode_difficulty_hint": "Easy",'
                    ' "kind": "coding"}]}'
                )
            }
        return pathway

    def search_stub(*args, **kwargs):
        observed["search"].append(db.in_transaction())
        return [
            {
                "video_id": "dbms_vid1",
                "title": "DBMS Indexing Full Tutorial",
                "channel": "freeCodeCamp.org",
                "thumbnail": "http://img.com",
                "published_at": "2024-01-01T00:00:00Z",
            }
        ]

    def stats_stub(*args, **kwargs):
        observed["stats"].append(db.in_transaction())
        return {
            "dbms_vid1": {"view_count": 80000, "like_count": 5000, "duration_iso": "PT25M"},
            "dbms_vid2": {"view_count": 90000, "like_count": 6000, "duration_iso": "PT30M"},
        }

    def leetcode_stub(*args, **kwargs):
        observed["leetcode"].append(db.in_transaction())
        return [
            {
                "title": "Database Indexing Practice",
                "platform": "LeetCode",
                "difficulty": "Easy",
                "url": "https://leetcode.com/problems/database-indexing/",
                "slug": "database-indexing",
                "tags": ["database"],
                "objective_id": "O1",
            }
        ]

    try:
        with (
            patch("app.learning.generator.search_youtube_with_rotation", side_effect=search_stub),
            patch("app.learning.generator.fetch_video_stats_with_rotation", side_effect=stats_stub),
            patch("app.learning.generator.fetch_leetcode_candidates", side_effect=leetcode_stub),
            patch("app.learning.prompts.llm_router.generate_chat_completion", side_effect=llm_stub),
        ):
            path = generate_learning_path(session.id, db)

        assert path["id"] is not None
        # One miss (a real search) and one pre-seeded cache hit for the backup
        # query; stats run once per retrieval round (primary, then new backup ids).
        assert len(observed["search"]) == 1
        assert len(observed["stats"]) == 2
        assert len(observed["leetcode"]) == 1
        assert len(observed["llm"]) == 2
        assert observed == {
            "llm": [False, False],
            "search": [False],
            "stats": [False, False],
            "leetcode": [False],
        }, f"open transaction inside a network/provider call: {observed}"
    finally:
        db.rollback()
        db.execute(delete(LearningPath).filter_by(applicant_id=applicant.id))
        db.execute(delete(SystemConfiguration).filter_by(key=youtube_cache_key(cached_query)))
        db.execute(delete(CreditUsageStats).filter_by(account_id=account.id))
        db.execute(delete(CreditAccount).filter_by(applicant_id=applicant.id))
        db.delete(session)  # cascades its debrief row at the ORM level
        db.delete(applicant)
        db.delete(user)
        db.commit()
