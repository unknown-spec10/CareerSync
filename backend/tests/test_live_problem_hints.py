"""Role taxonomy, explicit bank tags, ranking and difficulty bands.

Pins the properties the role-first lobby relies on:

- every bank item declares a real mode, at least one role family from
  :data:`ROLE_FAMILIES`, and non-empty skill tags — a problem without tags
  could never be recommended from a role, which is dead weight in the picker;
- the discussion scenarios have no case contract, and every coding problem
  does;
- matching is tag-based, never substring-based: "therapist" contains "api"
  and must not fire a match;
- a real tag match produces a reason naming the tags that matched, while no
  match returns the canonical order with ``match_strength == "general"`` —
  the ranking never fabricates a stack;
- the role catalog is valid data, and it decides the default mode;
- the resume-side difficulty bands follow the learning path's rule
  (junior easy; mid-level easy+medium; senior medium+hard).
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.live_interview.problems import (  # noqa: E402
    BEHAVIORAL,
    CASE_IDS,
    DISCUSSION,
    PROBLEMS,
    ROLE_CATALOG,
    ROLE_FAMILIES,
    best_problem_for_role,
    infer_families,
    problem_in_band,
    rank_problems,
    recommended_mode,
)


def test_every_problem_declares_real_tags():
    for slug, spec in PROBLEMS.items():
        assert spec["mode"] in {"coding", DISCUSSION, BEHAVIORAL}, slug
        assert spec["role_families"], slug
        assert set(spec["role_families"]) <= set(ROLE_FAMILIES), slug
        assert spec["skills"], slug
        assert all(str(skill).strip() for skill in spec["skills"]), slug


def test_case_contract_covers_coding_only():
    coding = {slug for slug, spec in PROBLEMS.items() if spec["mode"] == "coding"}
    discussion = {slug for slug, spec in PROBLEMS.items() if spec["mode"] == DISCUSSION}
    behavioral = {slug for slug, spec in PROBLEMS.items() if spec["mode"] == BEHAVIORAL}
    assert set(CASE_IDS) == coding
    assert discussion, "the bank ships at least one discussion scenario"
    assert len(behavioral) == 6, "the bank ships six curated behavioral STAR scenarios"


def test_ranking_names_the_tags_it_matched():
    role = {
        "source": "manual",
        "title": "Backend Engineer",
        "skills": ["APIs", "Redis", "Caching"],
    }
    ranked = rank_problems(role)
    top = ranked[0]
    assert top["match_strength"] == "role"
    assert top["matched_skills"], top
    assert top["matched_families"] == ["backend"]
    assert "redis" in top["why"].lower() or "caching" in top["why"].lower()

    # A frontend role points at the frontend-family item, not the backend one.
    frontend = rank_problems({"title": "Frontend Engineer", "skills": ["React", "TypeScript"]})
    assert frontend[0]["id"] == "event-bus"
    assert "react" in frontend[0]["why"].lower()


def test_no_tag_match_falls_back_to_the_canonical_order():
    ranked = rank_problems({"title": "Marine Biologist", "skills": ["Sampling", "Taxonomy"]})
    assert [row["match_strength"] for row in ranked] == ["general"] * len(ranked)
    assert [row["id"] for row in ranked][0] == next(iter(PROBLEMS))
    assert all("general practice set" in row["why"] for row in ranked)


def test_matching_is_whole_token_not_substring():
    # "therapist" contains "api" as a substring; no tag equals it.
    assert (
        best_problem_for_role(
            {"title": "Rapid Application Therapist", "skills": ["Rapid Application Therapist"]}
        )
        is None
    )
    assert best_problem_for_role({"title": "Rapid Application Therapist"}) is None
    # A whole token does fire, through the family alias.
    assert best_problem_for_role(
        {"title": "API Gateway Engineer", "skills": ["API Gateway Engineer"]}
    ) in {"rate-limiter", "lru-cache"}


def test_family_inference_reads_titles_and_skills():
    assert "backend" in infer_families("Senior Backend Engineer (FastAPI)")
    assert "frontend" in infer_families("Web Developer", ["React", "CSS"])
    assert "sre" in infer_families("On-call SRE", ["Observability"])
    assert infer_families("Marine Biologist") == []


def test_role_catalog_is_valid_and_decides_the_default_mode():
    for name, spec in ROLE_CATALOG.items():
        assert set(spec["role_families"]) <= set(ROLE_FAMILIES), name
        assert spec["skills"], name
    assert recommended_mode({"title": "Backend Engineer"}) == "coding"
    assert recommended_mode({"title": "Data Engineer"}) == "coding"
    # Explicit non-engineering roles can recommend behavioral; missing/unknown roles
    # keep the existing discussion fallback.
    assert recommended_mode({"title": "Product Manager"}) == BEHAVIORAL
    assert recommended_mode({"title": "Product Designer"}) == BEHAVIORAL
    assert recommended_mode(None) == DISCUSSION
    assert recommended_mode({"title": "Astronaut"}) == DISCUSSION
    assert (
        recommended_mode({"title": "Solutions Architect", "skills": ["distributed-systems"]})
        == DISCUSSION
    )


def test_rank_problems_can_filter_to_one_mode():
    role = {"title": "Backend Engineer", "skills": ["APIs"]}
    discussing = rank_problems(role, mode=DISCUSSION)
    assert discussing and {row["mode"] for row in discussing} == {DISCUSSION}
    coding = rank_problems(role, mode="coding")
    assert coding and {row["mode"] for row in coding} == {"coding"}
    behavioral = rank_problems(
        {
            "title": "Product Manager",
            "role_families": ["generalist"],
            "skills": ["priorities", "trade-offs"],
        },
        mode=BEHAVIORAL,
    )
    assert len(behavioral) == 6
    assert {row["mode"] for row in behavioral} == {BEHAVIORAL}
    assert behavioral[0]["id"] == "cross-functional-roadmap-conflict"
    assert behavioral[0]["match_strength"] == "role"
    assert "behavioral practice" in behavioral[0]["why"].lower()


def test_compound_skill_tags_need_every_token():
    # "Data structures and algorithms" is not "data pipelines": a tag only
    # matches when all of its tokens are present, so a shared "data" cannot
    # manufacture a stack claim.
    ranked = rank_problems(
        {"title": "Backend Engineer", "skills": ["Data structures and algorithms"]},
        mode=DISCUSSION,
    )
    rag = next(row for row in ranked if row["id"] == "rag-pipeline-architecture")
    assert rag["matched_skills"] == []

    # Plural and hyphenated forms still line up across both sides.
    top = rank_problems(
        {"title": "Site Reliability Engineer", "skills": ["Incident response", "Observability"]},
        mode=DISCUSSION,
    )[0]
    assert top["id"] == "production-latency-incident"
    assert "incident-response" in top["matched_skills"]


def test_a_equal_match_tie_resolves_in_registry_order():
    # A backend resume that names APIs and LLMs matches webhooks and RAG
    # equally; the bank's canonical order decides, deterministically.
    ranked = rank_problems(
        {"title": "Backend Developer", "skills": ["REST APIs", "LLM"]},
        mode=DISCUSSION,
    )
    assert [row["id"] for row in ranked[:2]] == [
        "notification-webhook-system",
        "rag-pipeline-architecture",
    ]
    assert ranked[0]["score"] == ranked[1]["score"]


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
    served = {"easy", "medium", "hard"}
    for slug, spec in PROBLEMS.items():
        assert spec["difficulty"] in served, slug


def test_empty_or_garbage_role_matches_nothing():
    assert best_problem_for_role({"title": "", "skills": [""]}) is None
    assert best_problem_for_role({"title": "!!! ...", "skills": ["!!! ..."]}) is None
    assert best_problem_for_role({}) is None
    assert best_problem_for_role(None) is None
