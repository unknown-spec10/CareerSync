"""Role-aware problem-hint vocabulary, matcher semantics and difficulty bands.

Pins five things as the bank grows:
- the hint rules live with the problem data and stay honest with it (every
  problem declares keywords; no keyword row points at a missing problem);
- the measured demo-board coverage floor: all 20 approved jobs in the
  seeded demo database get a *skill-aligned* suggestion (measured against
  ``data/demo.db`` 2026-12-13 after batches A-C); five slugs have no hook in
  the board vocabulary (merge-intervals, word-frequency, ttl-lru-cache,
  preemptive-scheduler, streaming-median — no scheduling/text/TTL/median/
  scheduler skill exists on it) and stay resume-reachable only;
- matching is whole-token with a plural fold, never a substring — "rapid"
  contains "api" and must not fire;
- precedence: the cache family wins over rate/API, and rate/API wins over
  the event-bus family, matching dict order in HINT_KEYWORDS;
- the resume-side difficulty bands follow the learning path's rule
  (junior easy; mid-level easy+medium; senior medium+hard), so the hint
  never mislevels the caller.
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.live_interview.problems import (  # noqa: E402
    HINT_KEYWORDS,
    PROBLEMS,
    match_problem_slug,
    problem_in_band,
)

# Real title + required/optional skills haystacks, copied verbatim from the
# seeded demo board (data/demo.db, 20 approved jobs, measured 2026-12-13).
MEASURED_BOARD_HITS = {
    "lru-cache": [
        # Redis in the skill list is an explicit cache-family alias, and the
        # cache family outranks the rate/API family, so this FastAPI + Redis
        # job suggests the cache problem — not the old accidental substring
        # match on "api" inside "FastAPI".
        "Senior Backend Engineer (FastAPI) Python FastAPI PostgreSQL Redis Docker",
        "Data Scientist - Personalization Python scikit-learn SQL Pandas Redis",
    ],
    "rate-limiter": [
        "Backend Developer (Django) Python Django REST APIs PostgreSQL Celery",
        "E-Commerce React Specialist React JavaScript Redux Toolkit Tailwind CSS REST APIs",
        "FastAPI & React Full Stack Developer Python FastAPI React Tailwind CSS PostgreSQL",
    ],
    "event-bus": [
        "VueJS Frontend Developer Vue.js JavaScript CSS Nuxt.js Tailwind CSS",
        # Angular + Docker: the event-bus family outranks the build-order
        # family, so a frontend role with container skills stays frontend.
        "Angular Specialist Developer Angular TypeScript RxJS Sass Docker",
        "Mobile Web View Optimization Lead JavaScript CSS Tailwind CSS React Vite",
        "Next.js Web Developer Next.js React CSS TypeScript Tailwind CSS",
        "Vue Admin Panel Developer Vue.js JavaScript Tailwind CSS Nuxt.js Git",
        "Laravel & Vue Full Stack Engineer PHP Laravel Vue.js MySQL CSS",
        # The MySQL row stays with the frontend family: event-bus precedes
        # top-customers in dict order.
        "Next.js & Django Full Stack Developer Python Django Next.js React PostgreSQL Tailwind CSS",
        "Mobile App QA Engineer Appium Java JavaScript Git Jira",
    ],
    "bracket-validation": [
        "Haskell Compiler Engineer Haskell Functional Programming Compilers Rust Git",
    ],
    "top-k-stream": [
        # Hadoop/Spark outrank the build-order family's kubernetes.
        "Big Data Platform Engineer Hadoop Spark Linux Scala Kubernetes",
    ],
    "build-order": [
        "Scale Specialist (Go / Kubernetes) Go Kubernetes Docker Prometheus gRPC",
        "Site Reliability Engineer (SRE) Linux Prometheus Python Docker Kubernetes",
        "CI/CD Pipeline SRE CI/CD Git Docker Terraform Python",
    ],
    "top-customers": [
        # The ASP.NET role: "sql"/"entity" hit the join/report problem.
        "ASP.NET Core Engineer C# ASP.NET Core SQL Server Azure Entity Framework",
    ],
    "ring-buffer": [
        # The embedded role: firmware/RTOS/microcontroller keywords.
        "Firmware / Embedded C Developer C RTOS Microcontrollers C++ Git",
    ],
}

# Slugs whose keywords no job on the measured board carries. They stay
# resume-reachable (and seniority-banded) rather than pretending a match.
BOARD_UNREACHABLE = {
    "merge-intervals", "word-frequency", "ttl-lru-cache",
    "preemptive-scheduler", "streaming-median",
}


def test_hint_rules_stay_honest_with_the_bank():
    # Every keyword row points at a real problem, and every problem declares
    # keywords — a problem without keywords could never be suggested from a
    # job or a resume, which is dead weight the picker would still show.
    assert set(HINT_KEYWORDS) <= set(PROBLEMS)
    assert set(PROBLEMS) <= set(HINT_KEYWORDS)


def test_every_hinted_slug_has_a_real_board_hit():
    assert set(MEASURED_BOARD_HITS) == set(HINT_KEYWORDS) - BOARD_UNREACHABLE


def test_every_board_job_gets_a_skill_aligned_hint():
    hits = 0
    for expected_slug, haystacks in MEASURED_BOARD_HITS.items():
        for haystack in haystacks:
            assert match_problem_slug(haystack) == expected_slug, haystack
            hits += 1
    # The measured floor: all 20 approved demo jobs are hinted.
    assert hits == 20


def test_matching_is_whole_token_not_substring():
    # "rapid"/"application"/"therapist" all contain "api" as a substring; the
    # retired substring rule matched them, the token rule must not. (The
    # second case also shows the flip side: "scheduling" alone DOES match —
    # it is a declared keyword, so the words around it must be neutral.)
    assert match_problem_slug("Rapid Application Developer") is None
    assert match_problem_slug("Therapist coordination specialist") is None
    # Whole tokens do fire, including across mixed case and punctuation.
    assert match_problem_slug("API Gateway Engineer") == "rate-limiter"
    assert match_problem_slug("Rate limiting under load") == "rate-limiter"


def test_plural_fold_and_gerunds():
    assert match_problem_slug("REST APIs") == "rate-limiter"
    assert match_problem_slug("Merge overlapping intervals") == "merge-intervals"
    assert match_problem_slug("Calendar scheduling system") == "merge-intervals"
    assert match_problem_slug("Design caching layers") == "lru-cache"


def test_cache_family_outranks_rate_family():
    # Precedence is dict order: a haystack naming both families suggests the
    # cache problem, matching the retired rule set's order.
    assert match_problem_slug("Caching API gateway engineer") == "lru-cache"


def test_rate_family_outranks_event_bus():
    # A full-stack role carrying both REST APIs and React suggests the API
    # problem: the more distinctive skill wins over the broad "javascript".
    assert match_problem_slug("React dashboard consuming REST APIs") == "rate-limiter"


def test_resume_hint_bands_follow_the_learning_path_rule():
    # Same rule as app/learning/discovery.py, restated lowercase.
    assert problem_in_band("junior", "word-frequency") is True
    assert problem_in_band("junior", "lru-cache") is False
    assert problem_in_band("mid-level", "lru-cache") is True
    assert problem_in_band("mid-level", "ttl-lru-cache") is False
    assert problem_in_band("senior", "streaming-median") is True
    assert problem_in_band("senior", "word-frequency") is False
    # An unknown level keeps the easy-only default, like the learning path.
    assert problem_in_band("whatever", "word-frequency") is True
    assert problem_in_band("whatever", "lru-cache") is False


def test_every_problem_sits_in_a_served_band():
    # No difficulty value outside the band vocabulary: any such problem could
    # never be suggested to anyone.
    served = {"easy", "medium", "hard"}
    for slug, spec in PROBLEMS.items():
        assert spec["difficulty"] in served, slug


def test_empty_or_garbage_haystack_matches_nothing():
    assert match_problem_slug("") is None
    assert match_problem_slug(None) is None
    assert match_problem_slug("!!! ...") is None
