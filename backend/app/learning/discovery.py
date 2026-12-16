"""Learning-path discovery clients: the bundled LeetCode catalog and YouTube.

Extracted from :mod:`app.learning.generator` (P1-10). It owns:

* the **bundled** LeetCode problem catalog (:data:`LEETCODE_CATALOG_PATH`) and its
  selection rules. A learning-path request never calls leetcode.com: the live API is
  slow, rate-limits cloud IPs, and an empty response used to silently degrade the paid
  ``practice_problems`` payload. ``scripts/refresh_leetcode_catalog.py`` is the offline
  path that refreshes the JSON;
* the YouTube Data API v3 client (single configured key), the
  ``SystemConfiguration``-backed search-result cache with a negative entry for quota
  exhaustion, and the pure-Python video quality heuristics.

Nothing here orchestrates a learning path; that stays in ``generator``.
"""

import datetime
import hashlib
import json
import logging
import math
import re
import threading
import time
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import httpx
from sqlalchemy import select

from ..config import INTERVIEW_CONFIG_V2, settings
from ..core.time import utcnow
from ..db import SystemConfiguration

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# LeetCode — bundled catalog, no network
# ---------------------------------------------------------------------------

LEETCODE_CATALOG_PATH = Path(__file__).with_name("leetcode_catalog.json")

# Which difficulties a band may be served. Unknown levels keep the historical
# easy-only default.
_DIFFICULTY_BANDS: dict[str, tuple[str, ...]] = {
    "senior": ("Medium", "Hard"),
    "mid-level": ("Easy", "Medium"),
}
_DEFAULT_DIFFICULTY_BAND: tuple[str, ...] = ("Easy",)

_MAX_CANDIDATES = 8
_MIN_CANDIDATES = 6
_MAX_PER_OBJECTIVE = 2

_catalog_cache: list[dict[str, Any]] | None = None
_catalog_lock = threading.Lock()

_SKILL_SPLIT_RE = re.compile(r"[^a-z0-9+#]+")
_ALNUM_RE = re.compile(r"[a-z0-9]+")
_WORD_RE = re.compile(r"\w+")


@dataclass(frozen=True, slots=True)
class _CatalogEntry:
    problem: dict[str, Any]
    raw_slug: str
    difficulty: Any
    norm_slug: str
    norm_title: str
    slug_text: str
    title_text: str
    slug_words: frozenset[str]
    title_words: frozenset[str]
    tags: tuple[str, ...]
    tag_set: frozenset[str]
    tag_words: frozenset[str]
    tag_count: int


@dataclass(frozen=True, slots=True)
class _TokenMatcher:
    token: str
    is_pure_word: bool
    is_phrase: bool
    pattern: re.Pattern[str] | None


# Derived index of free catalog entries, keyed by object identity of the list
# returned by load_leetcode_catalog() so tests that monkeypatch _catalog_cache
# never observe stale entries.
_catalog_index_state: tuple[list[dict[str, Any]] | None, tuple[_CatalogEntry, ...]] = (None, ())


def load_leetcode_catalog() -> list[dict[str, Any]]:
    """Load the bundled catalog once into memory.

    A missing or unreadable file is logged and treated as an empty catalog; a learning
    path must still generate (the LLM structure and videos are independent of it).
    """
    global _catalog_cache
    if _catalog_cache is not None:
        return _catalog_cache
    with _catalog_lock:
        if _catalog_cache is None:
            try:
                payload = json.loads(LEETCODE_CATALOG_PATH.read_text(encoding="utf-8"))
                problems = payload.get("problems", [])
                _catalog_cache = [p for p in problems if isinstance(p, dict)]
                logger.info(
                    "Loaded %d bundled LeetCode problem(s).",
                    len(_catalog_cache),
                )
            except Exception as e:
                logger.error("Could not load the bundled LeetCode catalog: %s", e)
                _catalog_cache = []
    return _catalog_cache


def _catalog_problem_payload(problem: dict[str, Any]) -> dict[str, Any]:
    """Shape one catalog entry into the response contract."""
    slug = problem.get("slug") or ""
    return {
        "title": problem.get("title"),
        "platform": "LeetCode",
        "difficulty": problem.get("difficulty"),
        "url": f"https://leetcode.com/problems/{slug}/",
    }


def _allowed_difficulties(experience_level: str) -> tuple[str, ...]:
    return _DIFFICULTY_BANDS.get(experience_level, _DEFAULT_DIFFICULTY_BAND)


# Skill phrases from the interview evaluator are short labels ("Redis", "Async
# Python", "Celery/Scheduling"), not problem titles. Stopwords are dropped so the
# default "Software Engineering Core" label does not match every problem on the word
# "engineering"; the remaining words are mapped to the topic-tag vocabulary the live
# catalog now exposes.
_STOPWORDS = frozenset(
    {
        "and",
        "are",
        "for",
        "from",
        "with",
        "using",
        "the",
        "level",
        "core",
        "basic",
        "basics",
        "fundamental",
        "fundamentals",
        "concept",
        "concepts",
        "knowledge",
        "understanding",
        "proficiency",
        "experience",
        "interview",
        "software",
        "engineering",
        "developer",
        "development",
        "skill",
        "skills",
        "problem",
    }
)

# Domain terms that do not appear verbatim in a LeetCode title/tag but do have a
# well-known algorithmic counterpart. Kept small and explicit on purpose: a guessed
# synonym would steer a paid payload towards unrelated problems.
_SYNONYMS: dict[str, tuple[str, ...]] = {
    "redis": ("hash table",),
    "cache": ("hash table",),
    "caching": ("hash table",),
    "async": ("concurrency",),
    "asyncio": ("concurrency",),
    "asynchronous": ("concurrency",),
    "thread": ("concurrency",),
    "threads": ("concurrency",),
    "threading": ("concurrency",),
    "scheduler": ("queue",),
    "scheduling": ("queue",),
    "celery": ("queue",),
    "etl": ("array", "string"),
    "pipeline": ("array", "string"),
    "sql": ("database",),
    "postgres": ("database",),
    "postgresql": ("database",),
    "mysql": ("database",),
    "db": ("database",),
    "tree": ("binary tree",),
    "trees": ("binary tree",),
    "dp": ("dynamic programming",),
}

# Only plural forms we actually see in weak-skill labels; never strip a trailing "s"
# blindly ("async" must stay "async").
_PLURAL_TO_SINGULAR = {
    "arrays": "array",
    "strings": "string",
    "graphs": "graph",
    "trees": "tree",
    "queues": "queue",
    "stacks": "stack",
    "heaps": "heap",
    "lists": "list",
    "matrices": "matrix",
}

_TAG_MATCH_BONUS = 5
_TAG_EXACT_BONUS = 2


def _skill_tokens(skill: str) -> list[str]:
    """Tokenise a weak-skill label into phrase, meaningful words and tag synonyms."""
    lowered = (skill or "").strip().lower()
    if not lowered:
        return []
    words = [
        _PLURAL_TO_SINGULAR.get(w, w)
        for w in _SKILL_SPLIT_RE.split(lowered)
        if len(w) > 2 and w not in _STOPWORDS
    ]
    if not words:
        return []

    tokens: list[str] = []

    def add(token: str) -> None:
        normalised = " ".join(token.split())
        if normalised and normalised not in tokens:
            tokens.append(normalised)

    # The whole phrase is the strongest signal ("linked list" beats "linked").
    add(" ".join(words))
    for word in words:
        add(word)
        for synonym in _SYNONYMS.get(word, ()):
            add(synonym)
    return tokens


def _normalise_tag(tag: Any) -> str:
    return " ".join(str(tag).lower().replace("-", " ").split())


def _tag_hit_score(tags: list[str], token: str) -> int:
    """2 for an exact tag, 1 for a whole-word tag mention, 0 for no tag match."""
    best = 0
    for tag in tags:
        if tag == token:
            best = max(best, 2)
        elif re.search(rf"\b{re.escape(token)}\b", tag):
            best = max(best, 1)
    return best


def _text_hit(text: str, token: str) -> bool:
    """Whole-word match for single words, phrase match for multi-word tokens.

    Without the word boundary "redis" matches "redistribute" and "async" matches a
    title like "asynchronous" for the wrong reason; the tag mapping is the real
    signal for those skills.
    """
    if not token:
        return False
    if " " in token:
        return token in text
    return re.search(rf"\b{re.escape(token)}\b", text) is not None


def _compile_token_matcher(token: str) -> _TokenMatcher:
    """Build a reusable matcher for one normalised token.

    Pure word tokens (``^\\w+$``) match precomputed word sets in O(1) without
    regex execution. Multi-word phrases use substring checks on slug/title and
    a single compiled word-boundary pattern for partial tag matches. Single
    tokens with punctuation (e.g. ``c++``, ``c#``) compile ``\\b...\\b`` once
    so exact regex semantics are preserved.
    """
    if _WORD_RE.fullmatch(token):
        return _TokenMatcher(token=token, is_pure_word=True, is_phrase=False, pattern=None)
    pattern = re.compile(rf"\b{re.escape(token)}\b")
    return _TokenMatcher(
        token=token,
        is_pure_word=False,
        is_phrase=(" " in token),
        pattern=pattern,
    )


def _compile_token_matchers(
    tokens: Sequence[str],
    cache: dict[str, _TokenMatcher] | None = None,
) -> list[_TokenMatcher]:
    local_cache: dict[str, _TokenMatcher] = {} if cache is None else cache
    matchers: list[_TokenMatcher] = []
    for token in tokens:
        if not token:
            continue
        matcher = local_cache.get(token)
        if matcher is None:
            matcher = _compile_token_matcher(token)
            local_cache[token] = matcher
        matchers.append(matcher)
    return matchers


def _build_catalog_entry(problem: dict[str, Any]) -> _CatalogEntry:
    raw_slug = str(problem.get("slug") or "")
    raw_title = str(problem.get("title") or "")
    slug_text = raw_slug.lower().replace("-", " ")
    title_text = raw_title.lower()
    raw_tags = problem.get("tags") or ()
    tags = tuple(_normalise_tag(tag) for tag in raw_tags)
    return _CatalogEntry(
        problem=problem,
        raw_slug=raw_slug,
        difficulty=problem.get("difficulty"),
        norm_slug=_normalise_slug(raw_slug),
        norm_title=_normalise_title(raw_title),
        slug_text=slug_text,
        title_text=title_text,
        slug_words=frozenset(_WORD_RE.findall(slug_text)),
        title_words=frozenset(_WORD_RE.findall(title_text)),
        tags=tags,
        tag_set=frozenset(tags),
        tag_words=frozenset(word for tag in tags for word in _WORD_RE.findall(tag)),
        tag_count=len(tags),
    )


def _load_free_catalog_index() -> tuple[_CatalogEntry, ...]:
    """Return precomputed entries for free problems in the active catalog."""
    global _catalog_index_state
    catalog = load_leetcode_catalog()
    source, entries = _catalog_index_state
    if source is catalog:
        return entries
    with _catalog_lock:
        source, entries = _catalog_index_state
        if source is not catalog:
            entries = tuple(
                _build_catalog_entry(problem) for problem in catalog if not problem.get("paid_only")
            )
            _catalog_index_state = (catalog, entries)
    return entries


def _score_entry(entry: _CatalogEntry, matchers: Sequence[_TokenMatcher]) -> int:
    """Score one precomputed catalog entry against compiled token matchers."""
    score = 0
    for matcher in matchers:
        token = matcher.token
        if matcher.is_pure_word:
            if token in entry.slug_words:
                score += 3
            if token in entry.title_words:
                score += 2
            if token in entry.tag_set:
                score += _TAG_MATCH_BONUS + _TAG_EXACT_BONUS
            elif token in entry.tag_words:
                score += _TAG_MATCH_BONUS
        elif matcher.is_phrase:
            if token in entry.slug_text:
                score += 3
            if token in entry.title_text:
                score += 2
            if token in entry.tag_set:
                score += _TAG_MATCH_BONUS + _TAG_EXACT_BONUS
            elif matcher.pattern is not None and any(
                token in tag and matcher.pattern.search(tag) is not None for tag in entry.tags
            ):
                score += _TAG_MATCH_BONUS
        else:
            pattern = matcher.pattern
            if pattern is not None:
                if token in entry.slug_text and pattern.search(entry.slug_text) is not None:
                    score += 3
                if token in entry.title_text and pattern.search(entry.title_text) is not None:
                    score += 2
                if token in entry.tag_set:
                    score += _TAG_MATCH_BONUS + _TAG_EXACT_BONUS
                elif any(token in tag and pattern.search(tag) is not None for tag in entry.tags):
                    score += _TAG_MATCH_BONUS
    return score


def _skill_match_score(problem: dict[str, Any], tokens: list[str]) -> int:
    """How strongly one problem matches one weak skill (0 = no match).

    Topic tags outrank title and slug matching: with thousands of free problems the
    tag is the only signal that reliably identifies e.g. a concurrency or database
    problem whose title says nothing about the skill.
    """
    matchers = _compile_token_matchers(tokens)
    if not matchers:
        return 0
    return _score_entry(_build_catalog_entry(problem), matchers)


def _ranked_for_skill(
    catalog: list[dict[str, Any]],
    skill: str,
) -> list[tuple[int, dict[str, Any]]]:
    """Band-filtered catalog ordered by match strength, stable on catalog order.

    The old implementation used ``random.sample``, so the same weak skills produced a
    different paid payload each run and no test could pin it. Ties break on catalog
    order, which is also the refresh script's order.
    """
    tokens = _skill_tokens(skill)
    matchers = _compile_token_matchers(tokens)
    if not matchers:
        return []
    scored = [
        (_score_entry(_build_catalog_entry(problem), matchers), problem) for problem in catalog
    ]
    scored = [item for item in scored if item[0] > 0]
    scored.sort(key=lambda item: -item[0])
    return scored


def _padding_candidates(
    catalog: list[dict[str, Any]],
    tokens: list[str],
) -> list[tuple[int, int, dict[str, Any]]]:
    """Order the band by relevance to *any* weak skill, then breadth of tags.

    Padding is unavoidable when a skill has no matching problem, but taking the
    first N rows of a 4,000-problem catalog is not: prefer problems that still touch
    a weak-skill token, then the most broadly tagged ones, and break ties on slug so
    the result stays deterministic.
    """
    matchers = _compile_token_matchers(tokens)
    ranked = [
        (
            _score_entry(_build_catalog_entry(problem), matchers) if matchers else 0,
            len(problem.get("tags") or []),
            problem,
        )
        for problem in catalog
    ]
    ranked.sort(key=lambda item: (-item[0], -item[1], str(item[2].get("slug") or "")))
    return ranked


def _normalise_slug(value: Any) -> str:
    return "-".join(_ALNUM_RE.findall(str(value or "").lower()))


def _normalise_title(value: Any) -> str:
    return " ".join(_ALNUM_RE.findall(str(value or "").lower()))


def _excluded_problem_keys(exclude_problems: Any) -> tuple[set, set]:
    """(slugs, titles) of problems to exclude, normalised both ways.

    The interview problem is identified by its live-bank slug ("rate-limiter")
    and title ("Design a Sliding-Window Rate Limiter"); a catalog row matches
    when either side normalises to the catalog slug or the catalog title, so
    slug-vs-title spelling differences cannot smuggle the attempted problem
    back into the candidate pool.
    """
    slugs: set = set()
    titles: set = set()
    for entry in exclude_problems or []:
        if isinstance(entry, dict):
            slug_value, title_value = entry.get("slug") or entry.get("id"), entry.get("title")
        else:
            slug_value, title_value = entry, entry
        for slug in (_normalise_slug(slug_value), _normalise_slug(title_value)):
            if slug:
                slugs.add(slug)
        for title in (_normalise_title(slug_value), _normalise_title(title_value)):
            if title:
                titles.add(title)
    return slugs, titles


def _objective_tokens(objective: dict[str, Any]) -> list[str]:
    """Exact-tag tokens for one objective, falling back to its title words."""
    tags: list[str] = []
    for tag in objective.get("leetcode_tags") or []:
        normalised = _normalise_tag(tag)
        if normalised and normalised not in tags:
            tags.append(normalised)
    if tags:
        return tags
    return _skill_tokens(str(objective.get("title") or ""))


def fetch_leetcode_candidates(
    objectives: list[dict[str, Any]],
    experience_level: str,
    exclude_problems: Any = None,
) -> list[dict[str, Any]]:
    """Build the P1..P8 candidate pool from the bundled catalog, offline.

    The experience band is a hard gate (junior: easy; mid-level: easy+medium;
    senior: medium+hard) — an objective's difficulty hint only *ranks* within
    the band, it never overrides it. Paid-only problems and the excluded
    (already attempted) problem never enter the pool. Each objective claims
    its top two tag-matched problems round-robin; the pool is then padded to
    six with the best remaining matches across all objectives, capped at
    eight. Deterministic: ties break on catalog order.

    Each candidate is the response payload plus ``slug``, ``tags`` and the
    ``objective_id`` that sourced it; the generator assigns ``P*`` refs.
    """
    allowed = set(_allowed_difficulties(experience_level))
    excluded_slugs, excluded_titles = _excluded_problem_keys(exclude_problems)
    free_entries = _load_free_catalog_index()
    if excluded_slugs or excluded_titles:
        filtered = [
            entry
            for entry in free_entries
            if entry.difficulty in allowed
            and entry.norm_slug not in excluded_slugs
            and entry.norm_title not in excluded_titles
        ]
    else:
        filtered = [entry for entry in free_entries if entry.difficulty in allowed]
    if not filtered or not objectives:
        return []

    # Ranked (score desc, catalog order) problem indexes per objective.
    matcher_cache: dict[str, _TokenMatcher] = {}
    ranked_per_objective: list[list[int]] = []
    score_by_objective: list[dict[int, int]] = []
    for objective in objectives:
        matchers = _compile_token_matchers(_objective_tokens(objective), matcher_cache)
        hint = objective.get("leetcode_difficulty_hint")
        scores: dict[int, int] = {}
        if matchers:
            for index, entry in enumerate(filtered):
                score = _score_entry(entry, matchers)
                if score > 0:
                    if hint and entry.difficulty == hint:
                        score += 3
                    scores[index] = score
        score_by_objective.append(scores)
        ranked_per_objective.append(sorted(scores, key=lambda idx: (-scores[idx], idx)))

    selected: list[dict[str, Any]] = []
    seen: set = set()

    def _claim(index: int, objective_id: Any) -> None:
        problem = filtered[index].problem
        payload = _catalog_problem_payload(problem)
        payload["slug"] = problem.get("slug")
        payload["tags"] = list(problem.get("tags") or [])
        payload["objective_id"] = objective_id
        selected.append(payload)
        seen.add(index)

    # Top two per objective, round-robin by rank so every objective is
    # represented before any objective takes its second problem.
    for rank in range(_MAX_PER_OBJECTIVE):
        for pos, objective in enumerate(objectives):
            if len(selected) >= _MAX_CANDIDATES:
                break
            ranked = ranked_per_objective[pos]
            if rank < len(ranked) and ranked[rank] not in seen:
                _claim(ranked[rank], objective.get("id"))
        if len(selected) >= _MAX_CANDIDATES:
            break

    # Pad to a usable pool with the best remaining cross-objective matches.
    if len(selected) < _MIN_CANDIDATES:
        totals: dict[int, int] = {}
        for scores in score_by_objective:
            for index, score in scores.items():
                totals[index] = totals.get(index, 0) + score
        if not totals:
            # Every entry in the filtered band already scored 0 across all
            # objective tokens, so sort directly by tag breadth and slug.
            padded = sorted(
                enumerate(filtered),
                key=lambda item: (-item[1].tag_count, item[1].raw_slug),
            )
            for index, _entry in padded:
                if index not in seen:
                    _claim(index, None)
                    if len(selected) >= _MIN_CANDIDATES:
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
                if len(selected) >= _MIN_CANDIDATES:
                    break

    return selected[:_MAX_CANDIDATES]


# ---------------------------------------------------------------------------
# YouTube
# ---------------------------------------------------------------------------

TRUSTED_CHANNELS = {
    "freeCodeCamp.org",
    "CS50",
    "Fireship",
    "Traversy Media",
    "Corey Schafer",
    "Tech With Tim",
    "MIT OpenCourseWare",
    "Abdul Bari",
    "CodeWithHarry",
    "Jenny's Lectures CS IT",
    "Apna College",
    "Kunal Kushwaha",
}


def parse_iso8601_duration(duration_str: str) -> int:
    """
    Parses an ISO 8601 duration string (e.g., 'PT1H2M10S', 'PT14M33S', 'PT5M') into seconds using a clean regex.
    """
    if not duration_str:
        return 0
    pattern = re.compile(r"PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?")
    match = pattern.match(duration_str)
    if not match:
        return 0
    hours = int(match.group(1)) if match.group(1) else 0
    minutes = int(match.group(2)) if match.group(2) else 0
    seconds = int(match.group(3)) if match.group(3) else 0
    return hours * 3600 + minutes * 60 + seconds


# ---------------------------------------------------------------------------
# YouTube single key + result cache
#
# A single YOUTUBE_DATA_API_KEY serves video discovery. Successful search
# results are cached per query for YOUTUBE_CACHE_TTL_DAYS (memory first,
# SystemConfiguration second — no schema change). A quota-exhausted search is
# cached as a **negative** entry for 60 minutes so a burst of learning paths
# stops hammering a key that is already over quota. When the key is exhausted
# the caller keeps the LLM-template fallback, labelled source=llm_generated.
# ---------------------------------------------------------------------------


class YouTubeQuotaExhausted(Exception):
    """Raised when the YouTube key is over quota/rate-limited (fall back)."""


def get_youtube_keys() -> list[str]:
    """Single configured YouTube key (YOUTUBE_DATA_API_KEY), if set."""
    key = settings.YOUTUBE_DATA_API_KEY
    return [key] if key else []


def _is_quota_error(status_code: int, text: str) -> bool:
    """True for YouTube quota/rate-limit responses (fall back to template)."""
    if status_code == 429:
        return True
    if status_code == 403:
        lowered = (text or "").lower()
        return any(m in lowered for m in ("quotaexceeded", "quota", "ratelimitexceeded"))
    return False


def youtube_cache_key(query: str) -> str:
    digest = hashlib.sha256(query.strip().lower().encode()).hexdigest()[:32]
    return f"yt_cache:{digest}"


_YOUTUBE_MEMORY_CACHE: dict[str, tuple[float, list[dict[str, Any]]]] = {}

# A negative entry lives for one hour: long enough to stop a burst of requests from
# retrying an exhausted key, short enough to recover without a restart.
YOUTUBE_NEGATIVE_CACHE_TTL_MINUTES = float(
    INTERVIEW_CONFIG_V2.get("YOUTUBE_NEGATIVE_CACHE_TTL_MINUTES", 60)
)


def _youtube_cache_ttl_seconds() -> float:
    return float(INTERVIEW_CONFIG_V2.get("YOUTUBE_CACHE_TTL_DAYS", 7)) * 86400.0


def _youtube_negative_ttl_seconds() -> float:
    return float(YOUTUBE_NEGATIVE_CACHE_TTL_MINUTES) * 60.0


def load_youtube_cache(
    db,
    query: str,
    memory_cache: dict[str, tuple[float, list[dict[str, Any]]]] | None = None,
) -> list[dict[str, Any]] | None:
    """Return cached search results for (skill, query) when fresh, else None.

    A fresh **negative** entry (quota exhaustion) returns ``[]``: the caller treats
    that as "known unavailable, do not call the API" rather than a cache miss.

    Cache failures never raise — a miss just means a live search.
    ``memory_cache`` lets the orchestrator bind its own cache dict (the
    historical ``learning.generator._YOUTUBE_MEMORY_CACHE`` patch target).
    """
    now = time.time()
    cache = _YOUTUBE_MEMORY_CACHE if memory_cache is None else memory_cache
    try:
        hit = cache.get(query.strip().lower())
        if hit and hit[0] > now:
            return hit[1]
        row = db.scalars(
            select(SystemConfiguration).where(SystemConfiguration.key == youtube_cache_key(query))
        ).first()
        if not row or not isinstance(row.value, dict):
            return None
        cached_at = row.value.get("cached_at")
        results = row.value.get("results")
        if not cached_at or not isinstance(results, list):
            return None
        ttl = (
            _youtube_negative_ttl_seconds()
            if row.value.get("negative")
            else _youtube_cache_ttl_seconds()
        )
        age = (utcnow() - datetime.datetime.fromisoformat(cached_at)).total_seconds()
        if age > ttl:
            return None
        cache[query.strip().lower()] = (now + ttl, results)
        return results
    except Exception as e:
        logger.warning("YouTube cache lookup failed for query '%s': %s", query, e)
        return None


def _save_youtube_cache_payload(
    db,
    query: str,
    results: list[dict[str, Any]],
    *,
    negative: bool,
    description: str,
    memory_cache: dict[str, tuple[float, list[dict[str, Any]]]] | None = None,
) -> None:
    cache = _YOUTUBE_MEMORY_CACHE if memory_cache is None else memory_cache
    ttl = _youtube_negative_ttl_seconds() if negative else _youtube_cache_ttl_seconds()
    try:
        cache[query.strip().lower()] = (time.time() + ttl, results)
        payload = {
            "query": query,
            "results": results,
            "cached_at": utcnow().isoformat(),
        }
        if negative:
            payload["negative"] = True
        row = db.scalars(
            select(SystemConfiguration).where(SystemConfiguration.key == youtube_cache_key(query))
        ).first()
        if row:
            row.value = payload
        else:
            db.add(
                SystemConfiguration(
                    key=youtube_cache_key(query),
                    value=payload,
                    description=description,
                    category="cache",
                )
            )
        db.commit()
    except Exception as e:
        logger.warning("YouTube cache save failed for query '%s': %s", query, e)
        try:
            db.rollback()
        except Exception:
            pass


def save_youtube_cache(
    db,
    query: str,
    videos: list[dict[str, Any]],
    memory_cache: dict[str, tuple[float, list[dict[str, Any]]]] | None = None,
) -> None:
    """Persist search results for (skill, query); never raises."""
    _save_youtube_cache_payload(
        db,
        query,
        videos,
        negative=False,
        description="Cached YouTube search results for learning-path generation (7d TTL)",
        memory_cache=memory_cache,
    )


def save_youtube_quota_exhausted(
    db,
    query: str,
    memory_cache: dict[str, tuple[float, list[dict[str, Any]]]] | None = None,
) -> None:
    """Remember that this key was over quota for this query (60-minute negative cache)."""
    _save_youtube_cache_payload(
        db,
        query,
        [],
        negative=True,
        description="Negative YouTube cache: key was over quota (60m TTL)",
        memory_cache=memory_cache,
    )


def search_youtube(
    query: str,
    api_key: str,
    max_results: int = 5,
    timeout: float = 10.0,
) -> list[dict[str, Any]]:
    """
    HTTP GET to YouTube Search using httpx.

    Raises YouTubeQuotaExhausted when the key is over quota/rate-limited so
    callers can use the LLM-template fallback. All other failures keep
    the historical behavior of returning [].
    """
    if not api_key:
        return []

    url = "https://www.googleapis.com/youtube/v3/search"
    params = {
        "part": "snippet",
        "q": query,
        "type": "video",
        "videoDuration": "medium",
        "order": "viewCount",
        "maxResults": max_results,
        "key": api_key,
    }
    try:
        with httpx.Client() as client:
            response = client.get(url, params=params, timeout=timeout)
            if _is_quota_error(response.status_code, response.text):
                logger.warning("YouTube quota exhausted for a configured key (query='%s')", query)
                raise YouTubeQuotaExhausted(
                    f"YouTube quota exhausted (status {response.status_code})"
                )
            if response.status_code != 200:
                logger.error("YouTube search error: %s %s", response.status_code, response.text)
                return []

            data = response.json()
            videos = []
            for item in data.get("items", []):
                video_id = item.get("id", {}).get("videoId")
                if not video_id:
                    continue
                snippet = item.get("snippet", {})
                videos.append(
                    {
                        "video_id": video_id,
                        "title": snippet.get("title"),
                        "description": snippet.get("description") or "",
                        "channel_title": snippet.get("channelTitle"),
                        "thumbnail_url": snippet.get("thumbnails", {}).get("high", {}).get("url")
                        or snippet.get("thumbnails", {}).get("default", {}).get("url"),
                        "published_at": snippet.get("publishedAt"),
                    }
                )
            return videos
    except YouTubeQuotaExhausted:
        raise
    except Exception as e:
        logger.error("Error calling YouTube search for query '%s': %s", query, e)
        return []


def fetch_video_stats(
    video_ids: list[str],
    api_key: str,
    timeout: float = 10.0,
) -> dict[str, dict[str, Any]]:
    """
    One batched HTTP GET to YouTube videos using httpx.

    Raises YouTubeQuotaExhausted on quota/rate-limit responses (fall back);
    all other failures keep the historical behavior of returning {}.
    """
    if not api_key or not video_ids:
        return {}

    url = "https://www.googleapis.com/youtube/v3/videos"
    params = {"part": "statistics,contentDetails", "id": ",".join(video_ids), "key": api_key}
    try:
        with httpx.Client() as client:
            response = client.get(url, params=params, timeout=timeout)
            if _is_quota_error(response.status_code, response.text):
                logger.warning("YouTube quota exhausted fetching video stats")
                raise YouTubeQuotaExhausted(
                    f"YouTube quota exhausted (status {response.status_code})"
                )
            if response.status_code != 200:
                logger.error(
                    "YouTube videos fetch stats error: %s %s", response.status_code, response.text
                )
                return {}

            data = response.json()
            stats_map = {}
            for item in data.get("items", []):
                v_id = item.get("id")
                stats_map[v_id] = {
                    "view_count": int(item.get("statistics", {}).get("viewCount", 0)),
                    "like_count": int(item.get("statistics", {}).get("likeCount", 0)),
                    "duration_seconds": parse_iso8601_duration(
                        item.get("contentDetails", {}).get("duration", "")
                    ),
                }
            return stats_map
    except YouTubeQuotaExhausted:
        raise
    except Exception as e:
        logger.error("Error fetching YouTube video stats: %s", e)
        return {}


# Sanity floor for candidate videos. The old strict 50k-view / 10–60-minute
# cliff (plus relaxed and best-effort passes) rejected plenty of focused
# tutorials; ranking now does the quality work and the floor only drops
# Shorts, marathons and dead uploads.
_MIN_CANDIDATE_VIEWS = 1_000
_MIN_CANDIDATE_DURATION_SECONDS = 180  # 3 minutes
_MAX_CANDIDATE_DURATION_SECONDS = 4_500  # 75 minutes
_SWEET_SPOT_MIN_SECONDS = 360  # 6 minutes
_SWEET_SPOT_MAX_SECONDS = 1_800  # 30 minutes


def rank_candidate_videos(
    videos: list[dict[str, Any]],
    stats: dict[str, dict[str, Any]],
    trusted_channels: set | None = None,
) -> list[dict[str, Any]]:
    """Pure Python: apply the sanity floor, then score survivors descending.

    Floor: at least 1,000 views and 3–75 minutes (unknown duration — stats
    missing — is dropped: an unverifiable video cannot be a candidate).
    Score: ``log10(views)`` plus a 6–30-minute sweet-spot bonus, an
    engagement-ratio term (likes/views, capped), the trusted-channel bonus
    and a recency bonus. Focused short tutorials a cliff would have killed
    survive on the strength of that score. Ties keep search order.
    """
    if trusted_channels is None:
        trusted_channels = TRUSTED_CHANNELS

    ranked = []
    for v in videos:
        v_id = v.get("video_id")
        if not v_id:
            continue
        v_stats = stats.get(v_id, {"view_count": 0, "duration_seconds": 0, "like_count": 0})

        view_count = int(v_stats.get("view_count") or 0)
        like_count = int(v_stats.get("like_count") or 0)
        duration_seconds = int(v_stats.get("duration_seconds") or 0)
        if not duration_seconds and v_stats.get("duration_iso"):
            duration_seconds = parse_iso8601_duration(v_stats["duration_iso"])

        if (
            view_count < _MIN_CANDIDATE_VIEWS
            or duration_seconds < _MIN_CANDIDATE_DURATION_SECONDS
            or duration_seconds > _MAX_CANDIDATE_DURATION_SECONDS
        ):
            continue

        channel_title = v.get("channel_title") or v.get("channel") or ""

        score = math.log10(max(view_count, 1))
        if _SWEET_SPOT_MIN_SECONDS <= duration_seconds <= _SWEET_SPOT_MAX_SECONDS:
            score += 1.0
        elif duration_seconds < _SWEET_SPOT_MIN_SECONDS:
            score += 0.2
        else:
            score += 0.4
        if view_count > 0:
            score += min(like_count / view_count, 0.10) * 5.0

        try:
            pub_date = datetime.datetime.fromisoformat(
                str(v.get("published_at") or "").replace("Z", "+00:00")
            )
            age_days = (datetime.datetime.now(datetime.timezone.utc) - pub_date).days
            if age_days < 730:
                score += 0.5
        except Exception:
            pass

        if channel_title in trusted_channels:
            score += 1.5

        v_copy = v.copy()
        v_copy["score"] = score
        v_copy["view_count"] = view_count
        v_copy["like_count"] = like_count
        v_copy["duration_minutes"] = int(duration_seconds // 60)
        v_copy["duration_seconds"] = duration_seconds
        v_copy["url"] = f"https://www.youtube.com/watch?v={v_id}"
        v_copy["description"] = str(v.get("description") or "")[:300]
        ranked.append(v_copy)

    ranked.sort(key=lambda x: x["score"], reverse=True)
    return ranked
