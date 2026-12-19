"""Prompt assembly for role context and the two interview modes.

The machine still chooses *which* directive fires; these tests pin how it is
worded: a role's stack is part of the cacheable static block and actively
frames the probing directives, discussion mode swaps code material for the
scratchpad, and the debrief schema names the mode's rubric keys.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.db.live_interview import LiveProblem  # noqa: E402
from app.live_interview.prompts import (  # noqa: E402
    debrief_messages,
    directive_text,
    interviewer_messages,
    notepad_summary,
    problem_block,
    role_block,
)
from app.live_interview.state import Notepad  # noqa: E402

ROLE = {
    "source": "job",
    "job_id": 12,
    "title": "Backend Engineer",
    "company": "Acme",
    "skills": ["Redis", "REST APIs"],
}


def _problem(mode="coding") -> LiveProblem:
    return LiveProblem(
        id="demo-problem",
        title="Design a Sliding-Window Rate Limiter",
        statement="Design a limiter for an API gateway.",
        difficulty="medium",
        mode=mode,
        starter_code={"python": "def solve():\n    pass\n"},
    )


def test_role_block_is_capped_and_says_nothing_without_a_role():
    assert role_block(None) == ""
    assert role_block({"title": ""}) == ""
    assert role_block({"title": " \n "}) == ""

    line = role_block(ROLE)
    assert line == "INTERVIEW FOR: Backend Developer | Expected stack: Redis, REST APIs"

    huge = role_block(
        {
            "title": "T" * 200,
            "company": "C" * 200,
            "skills": [f"S{index}" + "x" * 60 for index in range(20)],
        }
    )
    # 80-char title + 80-char company + six 40-char skills, plus the labels.
    assert len(huge) <= 480
    stack = huge.split("| Expected stack: ", 1)[1]
    assert len(stack.split(",")) == 6
    assert all(len(part.strip()) <= 40 for part in stack.split(","))


def test_problem_block_carries_the_role_in_the_static_prefix():
    block = problem_block(_problem(), ROLE)
    assert block.startswith("PROBLEM: Design a Sliding-Window Rate Limiter")
    assert "INTERVIEW FOR: Backend Developer" in block
    assert problem_block(_problem(), None) == (
        "PROBLEM: Design a Sliding-Window Rate Limiter\nDesign a limiter for an API gateway."
    )


def test_role_frames_probing_directives_but_not_the_signoff():
    framed = directive_text("CALIBRATION_PROBE", "coding", ROLE)
    assert "this role's stack" in framed
    assert "Redis" in framed
    assert "this role's stack" not in directive_text("FINAL_SIGNOFF", "coding", ROLE)
    assert "this role's stack" not in directive_text("CALIBRATION_PROBE", "coding", None)


def test_discussion_directives_talk_about_design_not_code():
    coding = directive_text("ASK_APPROACH", "coding")
    discussion = directive_text("ASK_APPROACH", "discussion")
    assert "outline their approach" in coding
    assert "architecture" in discussion
    assert coding != discussion
    # Unknown directives fall back to the coding text rather than crashing.
    assert directive_text("SOMETHING_NEW", "discussion") == "SOMETHING_NEW"


def test_interviewer_messages_keep_the_static_prefix_order():
    messages = interviewer_messages(
        "CALIBRATION_PROBE",
        _problem(),
        [{"role": "user", "content": "hello"}],
        "PHASE: INTRO",
        "hello",
        role_context=ROLE,
        mode="coding",
    )
    assert messages[0]["role"] == "system"
    assert messages[1]["role"] == "system"
    assert "INTERVIEW FOR" in messages[1]["content"]
    assert "this role's stack" in messages[-1]["content"]


def test_discussion_notepad_summary_shows_scratchpad_not_code():
    notepad = Notepad.model_validate(
        {"code_state": {"language": "notes", "current_code": "requirements: idempotent retries"}}
    )
    summary = notepad_summary(notepad, 1200, mode="discussion")
    assert "CANDIDATE SCRATCHPAD NOTES" in summary
    assert "requirements: idempotent retries" in summary
    assert "AI assistant usage" not in summary
    assert "Last test run" not in summary

    coding_summary = notepad_summary(notepad, 1200, mode="coding")
    assert "Latest code" in coding_summary
    assert "AI assistant usage" in coding_summary


@pytest.mark.parametrize(
    ("mode", "required", "forbidden"),
    [
        ("coding", "problem_solving", "architecture_depth"),
        ("discussion", "architecture_depth", "problem_solving"),
        ("behavioral", "story_structure_star", "problem_solving"),
    ],
)
def test_debrief_schema_names_the_mode_rubric(mode, required, forbidden):
    messages = debrief_messages(
        _problem(mode),
        [],
        Notepad(),
        execution_enabled=False,
        mode=mode,
        role_context=ROLE,
    )
    prompt = messages[-1]["content"]
    assert f'"{required}"' in prompt
    assert f'"{forbidden}"' not in prompt
    assert "INTERVIEW FOR: Backend Developer" in prompt


def test_discussion_debrief_reads_notes_instead_of_code():
    notepad = Notepad.model_validate(
        {"code_state": {"language": "notes", "current_code": "queue: retries with backoff"}}
    )
    prompt = debrief_messages(
        _problem("discussion"), [], notepad, execution_enabled=False, mode="discussion"
    )[-1]["content"]
    assert "queue: retries with backoff" in prompt
    assert "TEST RUNS" not in prompt
    assert "AI ASSISTANT LOG" not in prompt
    assert "spoken system-design" in prompt


def test_discussion_prompts_inject_bounded_whiteboard_summary():
    long_summary = "Components: " + ("ServiceA -> ServiceB; " * 120)
    notepad = Notepad.model_validate(
        {
            "code_state": {"language": "notes", "current_code": "SLO: p99 < 200ms"},
            "whiteboard_state": {
                "scene_json": '{"version":1,"elements":[]}',
                "summary": long_summary,
                "element_count": 4,
            },
        }
    )

    live_summary = notepad_summary(notepad, 1200, mode="discussion")
    assert "CANDIDATE WHITEBOARD DIAGRAM:" in live_summary
    wb_part = live_summary.split("CANDIDATE WHITEBOARD DIAGRAM:\n", 1)[1]
    assert len(wb_part) == 1_500

    debrief_prompt = debrief_messages(
        _problem("discussion"), [], notepad, execution_enabled=False, mode="discussion"
    )[-1]["content"]
    assert "CANDIDATE WHITEBOARD DIAGRAM (final):" in debrief_prompt
    assert "ServiceA -> ServiceB" in debrief_prompt
    assert long_summary not in debrief_prompt

    # Coding mode ignores whiteboard summary.
    coding_summary = notepad_summary(notepad, 1200, mode="coding")
    assert "CANDIDATE WHITEBOARD DIAGRAM" not in coding_summary


def test_behavioral_directives_and_interviewer_messages_use_star_framing():
    opening = directive_text("OPENING", "behavioral")
    assert "behavioral STAR" in opening
    probing = directive_text("PROBE_COMPLEXITY", "behavioral", ROLE)
    assert "measurable Result" in probing
    assert "this role's context" in probing

    messages = interviewer_messages(
        "ASK_APPROACH",
        _problem("behavioral"),
        [],
        "PHASE: CORE_TASK",
        "I aligned the engineering and product leads.",
        role_context=ROLE,
        mode="behavioral",
    )
    assert "behavioral (STAR)" in messages[0]["content"]
    assert "AI coding assistant" not in messages[0]["content"]


def test_behavioral_notepad_and_debrief_use_story_notes_and_star_rubric():
    notepad = Notepad.model_validate(
        {
            "code_state": {
                "language": "notes",
                "current_code": "Situation: Q3 roadmap clash\nAction: ran trade-off workshop",
            },
            "whiteboard_state": {
                "scene_json": '{"version":1,"elements":[]}',
                "summary": "Should not appear in behavioral mode",
                "element_count": 2,
            },
        }
    )
    summary = notepad_summary(notepad, 900, mode="behavioral")
    assert "CANDIDATE STORY NOTES:" in summary
    assert "Q3 roadmap clash" in summary
    assert "CANDIDATE WHITEBOARD DIAGRAM" not in summary
    assert "AI assistant usage" not in summary
    assert "Last test run" not in summary

    debrief_prompt = debrief_messages(
        _problem("behavioral"), [], notepad, execution_enabled=False, mode="behavioral"
    )[-1]["content"]
    assert "spoken behavioral (STAR)" in debrief_prompt
    assert "CANDIDATE STORY NOTES (final):" in debrief_prompt
    assert "Q3 roadmap clash" in debrief_prompt
    for key in ("story_structure_star", "ownership_impact", "reflection_growth", "communication"):
        assert f'"{key}"' in debrief_prompt
    assert "TEST RUNS" not in debrief_prompt
    assert "AI ASSISTANT LOG" not in debrief_prompt
    assert "CANDIDATE WHITEBOARD DIAGRAM" not in debrief_prompt
