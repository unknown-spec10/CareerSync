"""Live-interview evaluation pure logic — ported Cadence facts checks + the
Phase 1 execution_enabled guard, overall-score mapping, and JSON parsing.
"""

import pytest

from app.live_interview.evaluation import check_hard_facts, overall_score, parse_json_object
from app.live_interview.schemas import DebriefPayload
from app.live_interview.state import Notepad


def _debrief_payload(**overrides):
    base = {
        "executive_summary": "A steady session with partial progress on the core problem.",
        "rubric": {
            name: {"score": 3, "max": 5, "summary": "Evidence from the transcript supports this."}
            for name in ("problem_solving", "code_quality", "communication", "ai_collaboration")
        },
        "key_moments": [
            {
                "id": "m1",
                "timestamp": "02:00",
                "headline": "Approach sketched",
                "code_diff": "",
                "note": "Clear start.",
            }
        ],
        "study_plan": [{"title": "Eviction", "detail": "Rehearse boundary cases."}],
    }
    base.update(overrides)
    return DebriefPayload(**base)


def test_check_hard_facts_clean_pass():
    ctx = {
        "total_runs": 4,
        "best_passed": 3,
        "total_cases": 4,
        "copilot_calls": 0,
        "ai_pasted_count": 0,
    }
    assert check_hard_facts(_debrief_payload(), ctx) == []


def test_check_hard_facts_execution_grounding():
    ctx0 = {
        "total_runs": 0,
        "best_passed": 0,
        "total_cases": 0,
        "copilot_calls": 0,
        "ai_pasted_count": 0,
    }
    praised = _debrief_payload()
    praised.rubric["code_quality"].score = 5  # top of scale, but nothing ever ran
    issues = check_hard_facts(praised, ctx0)
    assert any("execution grounding" in i for i in issues)

    claimed_all_passed = _debrief_payload(
        executive_summary="The candidate ran a solution where all tests passed."
    )
    assert any("execution grounding" in i for i in check_hard_facts(claimed_all_passed, ctx0))

    ctx_ran = {
        "total_runs": 3,
        "best_passed": 2,
        "total_cases": 4,
        "copilot_calls": 0,
        "ai_pasted_count": 0,
    }
    never_ran = _debrief_payload(
        executive_summary="The candidate never ran code during the session."
    )
    assert any("never run" in i for i in check_hard_facts(never_ran, ctx_ran))


def test_execution_grounding_skipped_when_execution_disabled():
    # Phase 1 ships Run-less: a zero run count is the deployment's choice,
    # never the candidate's fault — in either direction of the claim.
    ctx0 = {
        "total_runs": 0,
        "best_passed": 0,
        "total_cases": 0,
        "copilot_calls": 0,
        "ai_pasted_count": 0,
    }
    praised = _debrief_payload()
    praised.rubric["code_quality"].score = 5
    assert check_hard_facts(praised, ctx0, execution_enabled=False) == []

    claimed = _debrief_payload(
        executive_summary="The candidate ran a solution where all tests passed."
    )
    assert check_hard_facts(claimed, ctx0, execution_enabled=False) == []

    ctx_ran = {
        "total_runs": 3,
        "best_passed": 2,
        "total_cases": 4,
        "copilot_calls": 0,
        "ai_pasted_count": 0,
    }
    never_ran = _debrief_payload(
        executive_summary="The candidate never ran code during the session."
    )
    assert check_hard_facts(never_ran, ctx_ran, execution_enabled=False) == []


def test_other_grounding_still_applies_when_execution_disabled():
    # The guard is scoped to execution claims only: copilot grounding and
    # rubric sanity must keep firing with the runner off.
    ctx = {
        "total_runs": 0,
        "best_passed": 0,
        "total_cases": 0,
        "copilot_calls": 2,
        "ai_pasted_count": 2,
    }
    ignored = _debrief_payload()
    ignored.rubric[
        "ai_collaboration"
    ].summary = "The candidate worked independently without assistance."
    issues = check_hard_facts(ignored, ctx, execution_enabled=False)
    assert any("copilot grounding" in i for i in issues)

    bad = _debrief_payload()
    bad.rubric["communication"].score = 6
    assert any("outside bounds" in i for i in check_hard_facts(bad, ctx, execution_enabled=False))


def test_check_hard_facts_copilot_grounding():
    ctx_pasted = {
        "total_runs": 2,
        "best_passed": 1,
        "total_cases": 4,
        "copilot_calls": 2,
        "ai_pasted_count": 2,
    }
    ignored = _debrief_payload()
    ignored.rubric[
        "ai_collaboration"
    ].summary = "The candidate worked independently without assistance."
    assert any("copilot grounding" in i for i in check_hard_facts(ignored, ctx_pasted))

    ctx_none = {
        "total_runs": 2,
        "best_passed": 1,
        "total_cases": 4,
        "copilot_calls": 0,
        "ai_pasted_count": 0,
    }
    hallucinated = _debrief_payload(
        executive_summary="The candidate relied heavily on AI assistance for the core algorithm."
    )
    assert any("copilot grounding" in i for i in check_hard_facts(hallucinated, ctx_none))


def test_check_hard_facts_rubric_sanity():
    ctx = {
        "total_runs": 2,
        "best_passed": 1,
        "total_cases": 4,
        "copilot_calls": 1,
        "ai_pasted_count": 0,
    }
    payload = _debrief_payload()
    payload.rubric["communication"].score = 6  # above max=5
    payload.rubric["problem_solving"].summary = "   "
    del payload.rubric["code_quality"]
    issues = check_hard_facts(payload, ctx)
    assert any("outside bounds" in i for i in issues)
    assert any("summary is empty" in i for i in issues)
    assert any("missing required category" in i for i in issues)


def test_overall_score_maps_rubric_to_unit_scale():
    assert overall_score(_debrief_payload()) == pytest.approx(0.6)

    top = _debrief_payload()
    for item in top.rubric.values():
        item.score = 5
    assert overall_score(top) == pytest.approx(1.0)

    uneven = _debrief_payload()
    uneven.rubric["problem_solving"].score = 5
    uneven.rubric["code_quality"].score = 0
    # (5 + 0 + 3 + 3) / 5 / 4 categories
    assert overall_score(uneven) == pytest.approx(0.55)

    empty = _debrief_payload(rubric={})
    assert overall_score(empty) is None


def test_parse_json_object_plain_fenced_and_wrapped():
    assert parse_json_object('{"a": 1}') == {"a": 1}
    assert parse_json_object('```json\n{"a": 1}\n```') == {"a": 1}
    assert parse_json_object('Here you go: {"a": 1} hope that helps') == {"a": 1}


def test_debrief_prompt_carries_execution_guard():
    from app.db.live_interview import LiveProblem, LiveTurn
    from app.live_interview.prompts import debrief_messages

    problem = LiveProblem(id="x", title="T", statement="s")
    transcript = [LiveTurn(role="candidate", text="hi")]

    enabled = debrief_messages(problem, transcript, Notepad(), execution_enabled=True)
    assert "TEST RUNS: 0 total" in enabled[1]["content"]

    disabled = debrief_messages(problem, transcript, Notepad(), execution_enabled=False)
    assert "DISABLED" in disabled[1]["content"]
    assert "do not claim tests were run" in disabled[1]["content"]


def test_parse_json_object_rejects_truncated_and_non_object():
    with pytest.raises(ValueError, match="invalid JSON"):
        parse_json_object('{"a": 1')  # truncated mid-object (length cap)
    with pytest.raises(ValueError, match="invalid JSON"):
        parse_json_object("[1, 2, 3]")
    with pytest.raises(ValueError, match="invalid JSON"):
        parse_json_object("")


# ---------------------------------------------------------------------------
# Discussion mode: rubric vocabulary and grounding
# ---------------------------------------------------------------------------


def _discussion_payload(**overrides):
    base = {
        "executive_summary": "A structured design conversation with clear trade-offs.",
        "rubric": {
            name: {"score": 3, "max": 5, "summary": "Evidence from the transcript supports this."}
            for name in (
                "problem_framing",
                "architecture_depth",
                "tradeoffs_edge_cases",
                "communication",
            )
        },
        "key_moments": [
            {
                "id": "m1",
                "timestamp": "02:00",
                "headline": "Scoped the system",
                "code_diff": "",
                "note": "Clear start.",
            }
        ],
        "study_plan": [{"title": "Queues", "detail": "Rehearse backpressure trade-offs."}],
    }
    base.update(overrides)
    return DebriefPayload(**base)


def test_discussion_rubric_is_required_instead_of_the_coding_one():
    ctx = {
        "total_runs": 0,
        "best_passed": 0,
        "total_cases": 0,
        "copilot_calls": 0,
        "ai_pasted_count": 0,
    }
    assert check_hard_facts(_discussion_payload(), ctx, mode="discussion") == []

    # A coding rubric is not a discussion debrief: the four required keys are
    # missing, so the corrective retry gets a concrete reason.
    coding_shaped = _debrief_payload()
    issues = check_hard_facts(coding_shaped, ctx, mode="discussion")
    assert any("problem_framing" in issue for issue in issues)


def test_discussion_skips_execution_and_copilot_grounding():
    ctx = {
        "total_runs": 0,
        "best_passed": 0,
        "total_cases": 0,
        "copilot_calls": 0,
        "ai_pasted_count": 0,
    }
    # Claims that would fail coding grounding are irrelevant here: no code ran
    # and no assistant existed.
    payload = _discussion_payload(
        executive_summary="All tests passed and the candidate used the AI assistant throughout."
    )
    payload.rubric["architecture_depth"].score = 5
    assert check_hard_facts(payload, ctx, mode="discussion") == []
    assert any("execution grounding" in issue for issue in check_hard_facts(payload, ctx))


def test_overall_score_uses_the_mode_rubric():
    discussion = _discussion_payload()
    for item in discussion.rubric.values():
        item.score = 2
    assert overall_score(discussion, mode="discussion") == pytest.approx(0.4)

    coding = _debrief_payload()
    for item in coding.rubric.values():
        item.score = 4
    assert overall_score(coding, mode="coding") == pytest.approx(0.8)
    # The discussion mapping sees only the shared "communication" key here, so
    # the coding form is not silently scored as a discussion result.
    assert overall_score(_discussion_payload(), mode="discussion") == pytest.approx(0.6)


def _behavioral_payload(**overrides):
    base = {
        "executive_summary": "Clear STAR story with strong personal ownership and measurable impact.",
        "rubric": {
            name: {"score": 4, "max": 5, "summary": "Grounded in concrete transcript examples."}
            for name in (
                "story_structure_star",
                "ownership_impact",
                "reflection_growth",
                "communication",
            )
        },
        "key_moments": [
            {
                "id": "m1",
                "timestamp": "04:30",
                "headline": "Clarified personal ownership",
                "code_diff": "",
                "note": "Moved from 'we' to specific actions they led.",
            }
        ],
        "study_plan": [{"title": "Quantify outcomes", "detail": "Lead with baseline metrics."}],
    }
    base.update(overrides)
    return DebriefPayload(**base)


def test_behavioral_rubric_grounding_and_overall_score():
    ctx = {
        "total_runs": 0,
        "best_passed": 0,
        "total_cases": 0,
        "copilot_calls": 0,
        "ai_pasted_count": 0,
    }
    payload = _behavioral_payload()
    assert check_hard_facts(payload, ctx, execution_enabled=True, mode="behavioral") == []
    assert overall_score(payload, mode="behavioral") == pytest.approx(0.8)

    # Coding/execution/copilot checks must not trigger on behavioral mode.
    with_coding_phrases = _behavioral_payload(
        executive_summary="All tests passed and the candidate used the AI assistant."
    )
    assert (
        check_hard_facts(with_coding_phrases, ctx, execution_enabled=True, mode="behavioral") == []
    )

    # Missing required STAR categories must still fail grounding.
    missing = check_hard_facts(_debrief_payload(), ctx, mode="behavioral")
    assert any("story_structure_star" in issue for issue in missing)
    assert any("ownership_impact" in issue for issue in missing)
    assert any("reflection_growth" in issue for issue in missing)
