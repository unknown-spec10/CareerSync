"""Role values are classified, never interpolated, at every prompt boundary.

A resume title such as ``"Backend Developer Intern — ibArts (Aug 2026 — Present)"``
used to travel verbatim from ``normalized.experience[].title`` into AI prompts.
The model was then told to target "ibArts" and repeated the employer in its
feedback. These tests pin the closed taxonomy and the surviving prompt
boundaries directly: no caller-supplied text may survive as a role, whatever
its format. (The written-interview prompt boundaries were retired with that
flow at the Phase 5 cutover; taxonomy + accessor + learning boundaries stay.)
"""

from __future__ import annotations

import sys
from pathlib import Path
from typing import List

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.core.role_taxonomy import CANONICAL_ROLES, DEFAULT_ROLE, resolve_role  # noqa: E402
from app.learning import prompts as learning_prompts  # noqa: E402
from app.resume import profile_view  # noqa: E402

CONTAMINATED = "Backend Developer Intern — ibArts (Aug 2026 — Present)"


# ------------------------------------------------------------------ taxonomy


@pytest.mark.parametrize(
    "value,expected",
    [
        (CONTAMINATED, "Backend Developer"),
        ("Sr. Backend Engineer at Acme Corp", "Backend Developer"),
        ("AI/ML Engineer, Page 1 of 3", "Data Scientist"),
        ("Data Scientist (Freelance), U.S.-based Client", "Data Scientist"),
        ("Frontend Developer Intern – ibArts (Aug 2026 – Present)", "Frontend Developer"),
        ("Backend Developer Intern ‐ ibArts (Aug 2026 ‐ Present)", "Backend Developer"),
        ("Senior Software Engineer, ibArts", "Software Engineer"),
        ("Full Stack Developer — Acme Corp", "Software Engineer"),
        # Explicit precedence: composite before narrower families.
        ("Full-Stack Backend Developer", "Software Engineer"),
        ("Frontend / Backend Engineer", "Frontend Developer"),
        # Word boundaries, not raw substrings.
        ("Sweden Country Engineer", "General"),
        ("Answer Analyst", "General"),
        # Common real-resume aliases.
        ("SDE, Acme Corp", "Software Engineer"),
        ("UI Engineer — ibArts", "Frontend Developer"),
        ("React Developer (Contract)", "Frontend Developer"),
        ("AI Engineer at Acme", "Data Scientist"),
        ("Software Engineer", "Software Engineer"),
        ("Backend Developer", "Backend Developer"),
        ("Data Engineer", "Data Scientist"),
        ("", DEFAULT_ROLE),
        ("   ", DEFAULT_ROLE),
        (None, DEFAULT_ROLE),
        ("ibArts only", DEFAULT_ROLE),
        ("Astronaut Chef", DEFAULT_ROLE),
    ],
)
def test_resolve_role_classifies_without_echoing_caller_text(value, expected):
    result = resolve_role(value)

    assert result == expected
    assert result in CANONICAL_ROLES
    # Employer names, dates and page markers must never survive classification.
    for fragment in ("ibArts", "Acme", "2026", "Page 1"):
        assert fragment not in result
    assert resolve_role(result) == result, "resolve_role must be idempotent"


# ------------------------------------------------------------------ accessor


def _record(title: str) -> dict:
    """A parser-shaped normalized dict with a contaminated experience title."""
    return {
        "normalized": {
            "personal": {"name": "Ada"},
            "experience": [{"company": None, "title": title}],
            "skills": ["Python"],
            "projects": [],
            "education": [],
        }
    }


def test_target_role_classifies_the_contaminated_experience_title():
    role = profile_view.target_role(_record(CONTAMINATED))

    assert role == "Backend Developer"
    assert role in CANONICAL_ROLES
    assert "ibArts" not in role


def test_target_role_skips_an_unclassifiable_explicit_role():
    """Precedence is kept, but a default result does not block later candidates."""
    record = _record(CONTAMINATED)
    record["normalized"]["target_role"] = "ibArts only"

    assert profile_view.target_role(record) == "Backend Developer"


# ----------------------------------------------------------- prompt boundaries


def test_learning_prompts_receive_only_a_canonical_role(monkeypatch):
    prompts_seen: List[str] = []

    def fake_chat(**kwargs) -> dict:
        prompts_seen.append(kwargs["messages"][0]["content"])
        if len(prompts_seen) == 1:
            return {
                "content": (
                    '{"objectives": [{"title": "Explain the GIL before coding",'
                    ' "youtube_queries": ["python gil tutorial", "python threads explained"],'
                    ' "leetcode_tags": ["concurrency"], "leetcode_difficulty_hint": "Easy",'
                    ' "kind": "coding"}]}'
                )
            }
        return {"content": "{}"}

    monkeypatch.setattr(learning_prompts.llm_router, "generate_chat_completion", fake_chat)

    learning_prompts.diagnose_objectives(
        digest={"rubric": [], "study_plan": [], "key_moments": []},
        target_role=CONTAMINATED,
        experience_level="junior",
    )
    learning_prompts.assemble_curriculum(
        objectives=[{"id": "O1", "title": "Explain the GIL before coding"}],
        video_candidates=[],
        problem_candidates=[],
        target_role=CONTAMINATED,
        experience_level="junior",
    )

    assert len(prompts_seen) == 2
    for prompt in prompts_seen:
        assert "ibArts" not in prompt
        assert "2026" not in prompt
        assert "Backend Developer" in prompt
