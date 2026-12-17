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


def _reference_fetch_leetcode_candidates(objectives, experience_level, exclude_problems=None):
    """Unoptimised reference implementation matching the original discovery logic."""
    import re as _re

    allowed = set(discovery._allowed_difficulties(experience_level))
    excluded_slugs, excluded_titles = discovery._excluded_problem_keys(exclude_problems)
    catalog = [
        problem
        for problem in load_leetcode_catalog()
        if not problem.get("paid_only")
        and problem.get("difficulty") in allowed
        and "-".join(_re.findall(r"[a-z0-9]+", str(problem.get("slug") or "").lower()))
        not in excluded_slugs
        and " ".join(_re.findall(r"[a-z0-9]+", str(problem.get("title") or "").lower()))
        not in excluded_titles
    ]
    if not catalog or not objectives:
        return []

    def _ref_tag_match(tags, token):
        best = 0
        for tag in tags:
            if tag == token:
                best = max(best, 2)
            elif _re.search(rf"\b{_re.escape(token)}\b", tag):
                best = max(best, 1)
        return best

    def _ref_text_match(text, token):
        if not token:
            return False
        if " " in token:
            return token in text
        return _re.search(rf"\b{_re.escape(token)}\b", text) is not None

    def _ref_score(problem, tokens):
        slug = str(problem.get("slug") or "").lower().replace("-", " ")
        title = str(problem.get("title") or "").lower()
        tags = [discovery._normalise_tag(tag) for tag in (problem.get("tags") or [])]
        score = 0
        for token in tokens:
            if _ref_text_match(slug, token):
                score += 3
            if _ref_text_match(title, token):
                score += 2
            tag_hit = _ref_tag_match(tags, token) if token else 0
            if tag_hit:
                score += discovery._TAG_MATCH_BONUS + (
                    discovery._TAG_EXACT_BONUS if tag_hit == 2 else 0
                )
        return score

    ranked_per_objective = []
    score_by_objective = []
    for objective in objectives:
        tokens = discovery._objective_tokens(objective)
        hint = objective.get("leetcode_difficulty_hint")
        scores = {}
        if tokens:
            for index, problem in enumerate(catalog):
                score = _ref_score(problem, tokens)
                if score > 0:
                    if hint and problem.get("difficulty") == hint:
                        score += 3
                    scores[index] = score
        score_by_objective.append(scores)
        ranked_per_objective.append(sorted(scores, key=lambda idx: (-scores[idx], idx)))

    selected = []
    seen = set()

    def _claim(index, objective_id):
        problem = catalog[index]
        payload = discovery._catalog_problem_payload(problem)
        payload["slug"] = problem.get("slug")
        payload["tags"] = list(problem.get("tags") or [])
        payload["objective_id"] = objective_id
        selected.append(payload)
        seen.add(index)

    for rank in range(discovery._MAX_PER_OBJECTIVE):
        for pos, objective in enumerate(objectives):
            if len(selected) >= discovery._MAX_CANDIDATES:
                break
            ranked = ranked_per_objective[pos]
            if rank < len(ranked) and ranked[rank] not in seen:
                _claim(ranked[rank], objective.get("id"))
        if len(selected) >= discovery._MAX_CANDIDATES:
            break

    if len(selected) < discovery._MIN_CANDIDATES:
        totals = {}
        for scores in score_by_objective:
            for index, score in scores.items():
                totals[index] = totals.get(index, 0) + score
        if not totals:
            all_tokens = []
            for objective in objectives:
                for token in discovery._objective_tokens(objective):
                    if token not in all_tokens:
                        all_tokens.append(token)
            padded = sorted(
                catalog,
                key=lambda p: (
                    -_ref_score(p, all_tokens),
                    -len(p.get("tags") or []),
                    str(p.get("slug") or ""),
                ),
            )
            for problem in padded:
                index = catalog.index(problem)
                if index not in seen:
                    _claim(index, None)
                    if len(selected) >= discovery._MIN_CANDIDATES:
                        break
        else:
            for index in sorted(totals, key=lambda idx: (-totals[idx], idx)):
                if index in seen:
                    continue
                best_pos = max(
                    range(len(objectives)),
                    key=lambda pos: score_by_objective[pos].get(index, 0),
                )
                _claim(index, objectives[best_pos].get("id"))
                if len(selected) >= discovery._MIN_CANDIDATES:
                    break

    return selected[: discovery._MAX_CANDIDATES]


@pytest.mark.parametrize(
    "objectives, experience_level, exclude_problems",
    [
        pytest.param(
            [
                _objective(["array"], oid="O1"),
                _objective(["dynamic programming"], oid="O2"),
                _objective(["graph"], oid="O3"),
            ],
            "mid-level",
            [{"slug": "two-sum", "title": "Two Sum"}],
            id="tag-based-with-exclusion",
        ),
        pytest.param(
            [
                _objective([], title="Async Python Redis Caching Scheduler", oid="O1"),
                _objective([], title="PostgreSQL ETL Pipeline", oid="O2"),
            ],
            "senior",
            None,
            id="title-fallback",
        ),
        pytest.param(
            [_objective(["array", "hash table"], oid="O1")],
            "junior",
            ["Two Sum", "Best Time to Buy and Sell Stock"],
            id="excluded-by-title",
        ),
        pytest.param(
            [
                _objective([], title="C++ C# systems", oid="O1"),
                _objective(["a* search", "heap (priority queue)"], oid="O2"),
            ],
            "mid-level",
            None,
            id="special-character-tokens",
        ),
        pytest.param(
            [
                _objective(["array"], hint="Hard", oid="O1"),
                _objective(["string"], hint="Medium", oid="O2"),
            ],
            "senior",
            None,
            id="difficulty-hint-ranking",
        ),
        pytest.param(
            [_objective(["zzzznonexistent"], oid="O1")],
            "mid-level",
            [{"slug": "two-sum", "title": "Two Sum"}],
            id="zero-match-padding",
        ),
        pytest.param(
            [],
            "mid-level",
            None,
            id="empty-objectives",
        ),
    ],
)
def test_indexed_selection_matches_reference_implementation(
    objectives,
    experience_level,
    exclude_problems,
):
    expected = _reference_fetch_leetcode_candidates(
        objectives,
        experience_level,
        exclude_problems,
    )
    actual = fetch_leetcode_candidates(
        objectives,
        experience_level,
        exclude_problems,
    )
    assert actual == expected


def test_special_char_tokens_preserve_word_boundary_semantics(monkeypatch):
    custom_catalog = [
        {
            "slug": "intro-to-c++",
            "title": "Intro to C++",
            "difficulty": "Easy",
            "paid_only": False,
            "tags": ["c++"],
        },
        {
            "slug": "intro-to-c#",
            "title": "Intro to C#",
            "difficulty": "Easy",
            "paid_only": False,
            "tags": ["c#"],
        },
        {
            "slug": "pathfinding-a-star",
            "title": "Pathfinding with A* Search",
            "difficulty": "Easy",
            "paid_only": False,
            "tags": ["a* search", "graph"],
        },
    ]
    monkeypatch.setattr(discovery, "_catalog_cache", custom_catalog)

    for tokens in (["c++"], ["c#"], ["a* search"]):
        expected = _reference_fetch_leetcode_candidates([_objective(tokens)], "junior")
        actual = fetch_leetcode_candidates([_objective(tokens)], "junior")
        assert actual == expected


def test_derived_catalog_index_rebuilds_when_catalog_cache_changes(monkeypatch):
    first_catalog = [
        {
            "slug": "alpha-problem",
            "title": "Alpha Problem",
            "difficulty": "Easy",
            "paid_only": False,
            "tags": ["array"],
        },
    ]
    second_catalog = [
        {
            "slug": "beta-problem",
            "title": "Beta Problem",
            "difficulty": "Easy",
            "paid_only": False,
            "tags": ["array"],
        },
    ]
    monkeypatch.setattr(discovery, "_catalog_cache", first_catalog)
    first_result = fetch_leetcode_candidates([_objective(["array"])], "junior")
    assert [p["slug"] for p in first_result] == ["alpha-problem"]

    monkeypatch.setattr(discovery, "_catalog_cache", second_catalog)
    second_result = fetch_leetcode_candidates([_objective(["array"])], "junior")
    assert [p["slug"] for p in second_result] == ["beta-problem"]


def test_zero_match_padding_orders_by_tag_count_and_slug(monkeypatch):
    mini_catalog = [
        {
            "slug": "z-many-tags",
            "title": "Z",
            "difficulty": "Easy",
            "paid_only": False,
            "tags": ["a", "b", "c"],
        },
        {
            "slug": "a-many-tags",
            "title": "A",
            "difficulty": "Easy",
            "paid_only": False,
            "tags": ["a", "b", "c"],
        },
        {
            "slug": "two-tags",
            "title": "Two",
            "difficulty": "Easy",
            "paid_only": False,
            "tags": ["x", "y"],
        },
        {
            "slug": "few-tags",
            "title": "Few",
            "difficulty": "Easy",
            "paid_only": False,
            "tags": ["x"],
        },
    ]
    monkeypatch.setattr(discovery, "_catalog_cache", mini_catalog)

    padded = fetch_leetcode_candidates([_objective(["zzzznonexistent"])], "junior")

    assert [problem["slug"] for problem in padded] == [
        "a-many-tags",
        "z-many-tags",
        "two-tags",
        "few-tags",
    ]
    assert all(problem["objective_id"] is None for problem in padded)


def test_hot_path_avoids_re_search_and_re_findall_after_catalog_load(monkeypatch):
    # Warm up the catalog and derived index once.
    discovery._load_free_catalog_index()

    def _forbid_search(*args, **kwargs):
        raise AssertionError("re.search must not be called for alphanumeric tokens")

    def _forbid_findall(*args, **kwargs):
        raise AssertionError("re.findall must not be called per request after catalog load")

    monkeypatch.setattr(discovery.re, "search", _forbid_search)
    monkeypatch.setattr(discovery.re, "findall", _forbid_findall)

    # Pure alphanumeric / underscore tokens + exclusion + zero-match padding
    matched = fetch_leetcode_candidates(
        [
            _objective(["array"], oid="O1"),
            _objective(["graph"], oid="O2"),
            _objective(["tree"], oid="O3"),
        ],
        "mid-level",
        exclude_problems=[{"slug": "two-sum", "title": "Two Sum"}],
    )
    assert len(matched) >= discovery._MIN_CANDIDATES

    padded = fetch_leetcode_candidates(
        [_objective(["zzzznonexistent"], oid="O1")],
        "mid-level",
        exclude_problems=[{"slug": "two-sum", "title": "Two Sum"}],
    )
    assert len(padded) == discovery._MIN_CANDIDATES
    assert all(p["objective_id"] is None for p in padded)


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
