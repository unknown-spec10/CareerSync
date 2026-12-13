"""Live-interview problem bank: an ordered registry over a file-backed bank.

Each problem's *content* lives as real files under ``bank/<slug>/`` —
``statement.md``, ``starter.{py,js,cpp}`` and ``harness.{py,js,cpp}`` — loaded
once at import, so a missing file fails loudly at boot instead of serving a
half-seeded bank. Starters are genuine source files, not string literals:
they get editor tooling, and a broken one fails a lint pass instead of
shipping inside a triple-quoted blob.

This module keeps only what must stay reviewable code:

- the metadata registry (title/difficulty/duration per slug, in the bank's
  canonical order — the seed and the lobby picker iterate it);
- the case-ID contract every language harness must emit;
- the whole-token keyword vocabulary — dict order is the *precedence* order
  of the lobby suggestion, so it stays explicit code, never discovered;
- the resume-side difficulty bands shared with the learning path.

Adding a problem = one registry line below, one ``bank/<slug>/`` directory
(statement + starters + harnesses), one ``HINT_KEYWORDS`` row, one
``CASE_IDS`` entry. No schema change, no route change.
"""

import re
from pathlib import Path
from typing import Optional

from ..db.live_interview import DEFAULT_DURATION_SEC

BANK_DIR = Path(__file__).parent / "bank"


def _read(relative: Path) -> str:
    """One bank file's content; a missing file is a boot-stopping defect."""
    path = BANK_DIR / relative
    try:
        return path.read_text(encoding="utf-8")
    except FileNotFoundError:
        raise FileNotFoundError(
            f"problem bank file missing: {path} — every registry slug must ship "
            "statement.md, starter.{py,js,cpp} and harness.{py,js,cpp}"
        ) from None


# slug -> (title, difficulty, duration_sec). Dict order is the bank's
# canonical order; durations are the phase machine's clock (it scales the
# interview phases to each problem's duration_sec).
_REGISTRY: dict[str, tuple[str, str, int]] = {
    "rate-limiter": ("Design a Sliding-Window Rate Limiter", "medium", DEFAULT_DURATION_SEC),
    "lru-cache": ("Design an LRU Cache", "medium", DEFAULT_DURATION_SEC),
    "merge-intervals": ("Merge Overlapping Intervals", "medium", DEFAULT_DURATION_SEC),
    "word-frequency": ("Top Words in Text", "easy", 1800),
    "bracket-validation": ("Bracket Sequence Validation", "easy", 1800),
    "top-k-stream": ("Top-K Items in a Stream", "medium", DEFAULT_DURATION_SEC),
    "event-bus": ("Pub/Sub Event Bus with Error Isolation", "medium", DEFAULT_DURATION_SEC),
    "build-order": ("Build Order from Dependencies", "medium", DEFAULT_DURATION_SEC),
    "ttl-lru-cache": ("LRU Cache with TTL Eviction", "hard", DEFAULT_DURATION_SEC),
    "preemptive-scheduler": ("Preemptive Priority Scheduler Timeline", "hard", DEFAULT_DURATION_SEC),
    "streaming-median": ("Running Median of a Stream", "hard", DEFAULT_DURATION_SEC),
    "top-customers": ("Top Customers by Revenue", "medium", DEFAULT_DURATION_SEC),
    "ring-buffer": ("Fixed-Capacity Ring Buffer", "medium", DEFAULT_DURATION_SEC),
}


def _load_problem(slug: str, title: str, difficulty: str, duration_sec: int) -> dict:
    return {
        "title": title,
        "difficulty": difficulty,
        "duration_sec": duration_sec,
        "statement": _read(Path(slug) / "statement.md"),
        "starter_code": {
            "python": _read(Path(slug) / "starter.py"),
            "javascript": _read(Path(slug) / "starter.js"),
            "cpp": _read(Path(slug) / "starter.cpp"),
        },
    }


# Same shape the seed and the API consume: slug -> title/statement/
# difficulty/duration_sec/starter_code.
PROBLEMS: dict[str, dict] = {
    slug: _load_problem(slug, title, difficulty, duration_sec)
    for slug, (title, difficulty, duration_sec) in _REGISTRY.items()
}

# Exact case suites for host-side result validation. Every language harness for
# a problem must emit these IDs once each, in any order.
CASE_IDS: dict[str, list[str]] = {
    "rate-limiter": [
        "basic_burst", "sliding_eviction", "rejects_not_stored", "stress_20k_ops",
    ],
    "lru-cache": [
        "basic_eviction", "update_refreshes", "get_refreshes", "capacity_one",
        "stress_20k_ops",
    ],
    "merge-intervals": [
        "overlapping_pair", "touching_merges", "unsorted_input", "contained_dropped",
        "empty_input", "single_point", "stress_5k_intervals",
    ],
    "word-frequency": [
        "basic_counts", "ties_alpha_order", "normalization", "empty_input",
    ],
    "bracket-validation": [
        "mixed_nested", "wrong_closing_order", "unmatched_brackets",
        "ignores_other_chars",
    ],
    "top-k-stream": [
        "basic_ranking", "ties_alpha", "late_comer_rises", "growing_counts",
        "stress_20k_observes",
    ],
    "event-bus": [
        "ordered_delivery", "error_isolation", "unsubscribe_stops_calls",
        "once_auto_removes", "unknown_event_zero",
    ],
    "build-order": [
        "linear_chain", "alphabetical_tiebreak", "cycle_returns_empty",
        "diamond_dependencies", "stress_3k_edges",
    ],
    "ttl-lru-cache": [
        "basic_ttl_miss", "lru_evicts_least_recent", "expired_frees_slot",
        "put_refreshes_ttl_and_recency", "capacity_one", "stress_20k_ops",
    ],
    "preemptive-scheduler": [
        "single_task_segment", "priority_preempts", "tie_earlier_then_alpha",
        "idle_gap_skipped", "stress_2k_units",
    ],
    "streaming-median": [
        "odd_median", "even_median", "running_median",
        "duplicates_and_negatives", "stress_20k_observes",
    ],
    "top-customers": [
        "basic_join", "ties_alpha", "unknown_items_dropped", "empty_input",
    ],
    "ring-buffer": [
        "fifo_order", "full_push_rejected", "wrap_around",
        "interleaved_ops", "empty_pop_miss", "stress_100k_ops",
    ],
}


def harness_for(slug: str) -> dict:
    """Per-language harness sources plus the expected case IDs for host validation."""
    base = Path(slug)
    return {
        "python": _read(base / "harness.py"),
        "javascript": _read(base / "harness.js"),
        "cpp": _read(base / "harness.cpp"),
        "case_ids": CASE_IDS[slug],
    }


# ---------------------------------------------------------------------------
# Role-aware lobby hints (the job->interview bridge and the resume hint)
#
# Each problem declares the whole tokens that suggest it. Tokens come from a
# lowercased job title + skill list or a resume's target role + skills.
# Matching is whole-token with a plural fold ("apis" -> "api"), never a raw
# substring: "FastAPI" matches because it is listed as an explicit alias,
# while "rapid" (which merely contains "api") cannot. Dict order is the
# precedence order (cache family first, intervals, then rate/API, ...).
# ---------------------------------------------------------------------------
HINT_KEYWORDS: dict[str, tuple[str, ...]] = {
    "lru-cache": ("cache", "caching", "redis"),
    "ttl-lru-cache": ("ttl", "expiration", "expiry", "eviction", "memoization"),
    "merge-intervals": ("interval", "schedule", "scheduling", "calendar"),
    "rate-limiter": ("rate", "api", "gateway", "fastapi", "throttling", "quota"),
    "event-bus": (
        "react", "vue", "angular", "next", "javascript", "typescript",
        "redux", "rxjs", "dom", "frontend", "event", "pubsub", "listener",
    ),
    "bracket-validation": (
        "bracket", "parenthesis", "parentheses", "compiler", "syntax",
        "parser", "parsing", "validator",
    ),
    "top-k-stream": (
        "spark", "hadoop", "pandas", "stream", "streaming", "analytics",
        "kafka",
    ),
    "streaming-median": ("median", "percentile", "quantile", "statistics", "scikit", "sklearn"),
    "word-frequency": ("text", "word", "tokenize", "regex", "string"),
    "top-customers": ("sql", "mysql", "database", "query", "join", "orm", "entity"),
    "ring-buffer": (
        "rtos", "microcontroller", "embedded", "firmware", "hardware",
        "driver", "interrupt", "ring", "buffer",
    ),
    "preemptive-scheduler": (
        "scheduler", "celery", "cron", "preempt", "prioritization",
        "deadline",
    ),
    "build-order": (
        "kubernetes", "docker", "terraform", "pipeline", "devops", "sre",
        "deploy", "cicd", "build", "orchestration", "dependency",
        "dependencies",
    ),
}

_TOKEN_RE = re.compile(r"[a-z0-9]+")


def match_problem_slug(haystack: str) -> Optional[str]:
    """Problem suggested by a free-text haystack, or None when nothing matches.

    Keyword-cheap on purpose (Decision 5: a suggestion, never a gate); the
    rule set lives with the problem data so growing the bank does not grow
    an if-chain somewhere else.
    """
    tokens = set(_TOKEN_RE.findall(str(haystack or "").lower()))
    for token in list(tokens):
        if token.endswith("s") and len(token) > 3:
            tokens.add(token[:-1])
    for slug, keywords in HINT_KEYWORDS.items():
        if tokens.intersection(keywords):
            return slug
    return None


# Resume-side difficulty bands — the SAME rule the learning path applies to
# its LeetCode pool (app/learning/discovery.py: junior Easy; mid-level
# Easy+Medium; senior Medium+Hard), restated here in the live bank's
# lowercase difficulty vocabulary so both features speak one language.
RESUME_HINT_BANDS: dict[str, tuple[str, ...]] = {
    "mid-level": ("easy", "medium"),
    "senior": ("medium", "hard"),
}
DEFAULT_RESUME_HINT_BAND: tuple[str, ...] = ("easy",)


def problem_in_band(experience_level: str, slug: str) -> bool:
    """True when `slug`'s difficulty is served to this experience band.

    An unknown level (no parsed record, or a new level name) keeps the
    easy-only default, matching the learning path's historical default.
    """
    allowed = RESUME_HINT_BANDS.get(str(experience_level), DEFAULT_RESUME_HINT_BAND)
    return PROBLEMS[slug]["difficulty"] in allowed
