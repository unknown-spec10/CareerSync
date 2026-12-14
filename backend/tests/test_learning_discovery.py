"""Offline LeetCode candidates, the video sanity floor/scoring, and the YouTube cache.

These pin the discovery behaviours a learning path depends on:

* ``fetch_leetcode_candidates`` never touches the network — the catalog is
  bundled (the live API used to block a paid request for up to ten seconds and returns
  rate-limit errors to cloud IPs);
* a focused tutorial below the old 50k-view cliff survives the sanity floor and
  ranks on sweet-spot/engagement/trust, over metadata already fetched;
* an exhausted YouTube key is remembered for an hour instead of being re-called by
  every subsequent request.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.db import Base, SystemConfiguration  # noqa: E402
from app.learning import discovery  # noqa: E402
from app.learning.discovery import (  # noqa: E402
    fetch_leetcode_candidates,
    load_leetcode_catalog,
    load_youtube_cache,
    rank_candidate_videos,
    save_youtube_cache,
    save_youtube_quota_exhausted,
)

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


@pytest.fixture(autouse=True)
def _clear_youtube_memory_cache():
    """The module-level memory cache outlives a test; clear it in place."""
    discovery._YOUTUBE_MEMORY_CACHE.clear()
    try:
        yield
    finally:
        discovery._YOUTUBE_MEMORY_CACHE.clear()


# ---------------------------------------------------------------------------
# LeetCode: bundled catalog
# ---------------------------------------------------------------------------


def test_catalog_loads_with_the_expected_shape():
    problems = load_leetcode_catalog()

    assert len(problems) > 20
    for problem in problems:
        assert problem["title"]
        assert problem["slug"]
        assert problem["difficulty"] in {"Easy", "Medium", "Hard"}
        assert isinstance(problem["paid_only"], bool)


def _objective(tags, title="General practice", hint=None, oid="O1"):
    return {
        "id": oid,
        "title": title,
        "evidence": "",
        "youtube_queries": ["q1 tutorial", "q2 explained"],
        "leetcode_tags": list(tags),
        "leetcode_difficulty_hint": hint,
        "kind": "coding",
    }


def test_leetcode_selection_never_calls_the_network(monkeypatch):
    """The request path must not depend on leetcode.com being reachable."""

    def _boom(*args, **kwargs):
        raise AssertionError("the learning-path request path called the network")

    monkeypatch.setattr(discovery.httpx, "get", _boom)
    monkeypatch.setattr(discovery.httpx, "Client", _boom)

    problems = fetch_leetcode_candidates(
        [_objective(["dynamic programming"])],
        "junior",
    )

    assert problems
    assert all(p["platform"] == "LeetCode" for p in problems)


@pytest.mark.parametrize(
    "experience_level, allowed",
    [
        ("junior", {"Easy"}),
        ("mid-level", {"Easy", "Medium"}),
        ("senior", {"Medium", "Hard"}),
        ("unknown-band", {"Easy"}),
    ],
)
def test_difficulty_band_controls_the_selection(experience_level, allowed):
    problems = fetch_leetcode_candidates(
        [
            _objective(["array"], oid="O1"),
            _objective(["string"], oid="O2"),
            _objective(["dynamic programming"], oid="O3"),
        ],
        experience_level,
    )

    assert 1 <= len(problems) <= 8
    assert {p["difficulty"] for p in problems} <= allowed


def test_difficulty_hint_ranks_within_the_band_never_overrides_it():
    # A Hard hint for a junior must still only ever surface Easy problems.
    problems = fetch_leetcode_candidates(
        [_objective(["array"], hint="Hard")],
        "junior",
    )
    assert problems
    assert {p["difficulty"] for p in problems} == {"Easy"}


def test_paid_only_problems_are_never_selected():
    # "graphs" matches Alien Dictionary (paid, Hard) in the senior band.
    problems = fetch_leetcode_candidates([_objective(["graph"])], "senior")

    slugs = {p["url"].rstrip("/").rsplit("/", 1)[-1] for p in problems}
    assert "alien-dictionary" not in slugs
    assert "serialize-and-deserialize-n-ary-tree" not in slugs


def _slug_of(problem):
    return problem["url"].rstrip("/").rsplit("/", 1)[-1]


def _catalog_tags_by_slug():
    return {
        problem["slug"]: {str(tag).lower().replace("-", " ") for tag in problem.get("tags") or []}
        for problem in load_leetcode_catalog()
    }


def _assert_tag_relevant(skill, experience_level, expected_tags):
    """A weak skill must select a free in-band problem with a matching topic tag.

    The live catalog is data, not a fixture: if it ever contains no free problem with
    that tag in the band, tag relevance cannot be asserted, and the test falls back to
    checking that the offline min/max contract still holds. That limitation is stated
    here rather than hidden behind a vacuous pass.
    """
    tags_by_slug = _catalog_tags_by_slug()
    allowed = set(discovery._allowed_difficulties(experience_level))
    matching = {
        problem["slug"]
        for problem in load_leetcode_catalog()
        if not problem["paid_only"]
        and problem["difficulty"] in allowed
        and tags_by_slug.get(problem["slug"], set()) & expected_tags
    }

    # Diagnose emits exact tags; the test derives them from the skill label the
    # way the old tokeniser did (phrase + words + curated synonyms).
    problems = fetch_leetcode_candidates(
        [_objective(discovery._skill_tokens(skill))],
        experience_level,
    )
    assert 1 <= len(problems) <= 8
    assert all(p["platform"] == "LeetCode" and p["url"] for p in problems)
    if matching:
        assert {_slug_of(p) for p in problems} & matching, (
            f"{skill!r} should select a problem tagged {sorted(expected_tags)}; "
            f"got {[p['title'] for p in problems]}"
        )


def test_the_weak_skill_steers_the_first_choice():
    # The refreshed catalog exposes topic tags, so relevance is asserted on tags:
    # "Article Views I" has no SQL/salary/email in its title but is a database problem.
    _assert_tag_relevant("database", "mid-level", {"database"})


def test_redis_maps_to_the_hash_table_tag():
    _assert_tag_relevant("redis", "mid-level", {"hash table"})


def test_async_maps_to_the_concurrency_tag():
    _assert_tag_relevant("async python", "mid-level", {"concurrency"})


def test_scheduler_and_celery_map_to_the_queue_tag():
    for skill in ("scheduler", "celery"):
        _assert_tag_relevant(skill, "mid-level", {"queue"})


def test_etl_maps_to_array_and_string_tags():
    _assert_tag_relevant("etl", "mid-level", {"array", "string"})


def test_the_selection_is_deterministic():
    objectives = [_objective(["array"], oid="O1"), _objective(["linked list"], oid="O2")]
    first = fetch_leetcode_candidates(objectives, "mid-level")
    second = fetch_leetcode_candidates(objectives, "mid-level")

    assert first == second


def test_the_attempted_interview_problem_is_excluded():
    problems = fetch_leetcode_candidates(
        [_objective(["array", "hash table"])],
        "junior",
        exclude_problems=[{"slug": "two-sum", "title": "Two Sum"}],
    )
    slugs = {p["slug"] for p in problems}
    assert "two-sum" not in slugs


def test_objectives_fall_back_to_title_tokens_without_tags():
    problems = fetch_leetcode_candidates(
        [_objective([], title="dynamic programming practice")],
        "mid-level",
    )
    assert problems
    assert any(
        "dynamic programming" in {t.lower().replace("-", " ") for t in p["tags"]} for p in problems
    )


def test_an_empty_catalog_degrades_to_no_problems(monkeypatch):
    monkeypatch.setattr(discovery, "_catalog_cache", [])
    assert fetch_leetcode_candidates([_objective(["array"])], "junior") == []


# ---------------------------------------------------------------------------
# Video sanity floor + scoring
# ---------------------------------------------------------------------------

_VIDEO = [
    {
        "video_id": "mid1",
        "title": "A twenty-minute talk",
        "channel_title": "Some Channel",
        "published_at": "2024-01-01T00:00:00Z",
    }
]
_MID_STATS = {"mid1": {"view_count": 20_000, "duration_seconds": 1_200}}


def test_floor_keeps_a_focused_tutorial_below_the_old_50k_cliff():
    # 20k views / 20 minutes failed the old strict gate outright; the floor
    # (1k views, 3-75 min) keeps it and scoring decides its rank.
    ranked = rank_candidate_videos(_VIDEO, _MID_STATS)
    assert [v["video_id"] for v in ranked] == ["mid1"]


def test_floor_drops_shorts_marathons_and_dead_uploads():
    videos = [
        {"video_id": "short", "title": "Two minutes", "published_at": "2024-01-01T00:00:00Z"},
        {"video_id": "marathon", "title": "85 minutes", "published_at": "2024-01-01T00:00:00Z"},
        {"video_id": "dead", "title": "500 views", "published_at": "2024-01-01T00:00:00Z"},
        {"video_id": "ok", "title": "Focused", "published_at": "2024-01-01T00:00:00Z"},
    ]
    stats = {
        "short": {"view_count": 1_000_000, "duration_seconds": 120},
        "marathon": {"view_count": 1_000_000, "duration_seconds": 5_100},
        "dead": {"view_count": 500, "duration_seconds": 1_200},
        "ok": {"view_count": 5_000, "duration_seconds": 600},
    }

    ranked = rank_candidate_videos(videos, stats)
    assert [v["video_id"] for v in ranked] == ["ok"]


def test_sweet_spot_trusted_channel_and_engagement_rank_first():
    videos = [
        {
            "video_id": "long",
            "title": "45-min untrusted",
            "channel_title": "Some Channel",
            "published_at": "2010-01-01T00:00:00Z",
        },
        {
            "video_id": "focused",
            "title": "15-min trusted",
            "channel_title": "freeCodeCamp.org",
            "published_at": "2024-01-01T00:00:00Z",
        },
    ]
    stats = {
        "long": {"view_count": 200_000, "like_count": 100, "duration_seconds": 2_700},
        "focused": {"view_count": 200_000, "like_count": 20_000, "duration_seconds": 900},
    }

    ranked = rank_candidate_videos(videos, stats)
    assert [v["video_id"] for v in ranked] == ["focused", "long"]
    assert ranked[0]["score"] > ranked[1]["score"]


def test_ranking_never_invents_and_drops_unknown_stats():
    assert rank_candidate_videos([], {}) == []
    videos = [
        {"video_id": f"v{i}", "title": f"T{i}", "published_at": "2024-01-01T00:00:00Z"}
        for i in range(3)
    ]
    # No stats at all: duration/views are unverifiable, so nothing is a candidate.
    assert rank_candidate_videos(videos, {}) == []


def test_a_strong_video_still_ranks_with_its_enriched_fields():
    videos = [{"video_id": "long", "title": "Full course", "published_at": "2024-01-01T00:00:00Z"}]
    stats = {"long": {"view_count": 200_000, "duration_seconds": 2_700}}

    ranked = rank_candidate_videos(videos, stats)

    assert len(ranked) == 1
    assert ranked[0]["url"] == "https://www.youtube.com/watch?v=long"
    assert ranked[0]["duration_minutes"] == 45
    assert "relaxed" not in ranked[0] and "best_effort" not in ranked[0]


# ---------------------------------------------------------------------------
# YouTube cache: positive and negative entries
# ---------------------------------------------------------------------------


def test_a_successful_search_is_cached_and_read_back(db):
    videos = [{"video_id": "v1", "title": "Cached", "published_at": "2024-01-01T00:00:00Z"}]

    save_youtube_cache(db, "python tutorial", videos)

    assert load_youtube_cache(db, "python tutorial") == videos


def test_quota_exhaustion_is_cached_as_a_negative_entry(db):
    save_youtube_quota_exhausted(db, "python tutorial")

    # `[]` (not `None`) means "known unavailable, do not call the API".
    assert load_youtube_cache(db, "python tutorial") == []

    row = (
        db.query(SystemConfiguration)
        .filter_by(key=discovery.youtube_cache_key("python tutorial"))
        .first()
    )
    assert row is not None
    assert row.value["negative"] is True
    assert row.value["results"] == []


def test_a_negative_entry_expires_after_its_own_ttl(db, monkeypatch):
    save_youtube_quota_exhausted(db, "python tutorial")

    # Pretend the entry is two hours old: the 60-minute negative TTL has elapsed, so
    # the next request may try the API again. The memory cache is cleared so the read
    # reaches the stored row.
    row = (
        db.query(SystemConfiguration)
        .filter_by(key=discovery.youtube_cache_key("python tutorial"))
        .first()
    )
    payload = dict(row.value)
    payload["cached_at"] = "2020-01-01T00:00:00"
    row.value = payload
    db.commit()
    discovery._YOUTUBE_MEMORY_CACHE.clear()

    assert load_youtube_cache(db, "python tutorial") is None
