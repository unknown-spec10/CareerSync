"""Debrief evaluation — pure logic (grounding checks, JSON parsing, scoring).

The poll-driven grading orchestration (one inline attempt per GET /debrief,
corrective retry, persistence) lives in the routes layer (Phase 3); this
module owns only the deterministic pieces, ported from Cadence's
evaluation.py:

- ``check_hard_facts`` — compares the LLM's debrief claims against session
  ground truth (actual runs, actual copilot usage) and rubric sanity.
  With ``execution_enabled=False`` (Phase 1 ships Run-less) the execution
  grounding checks are skipped: a zero run count the deployment imposed
  must never be scored against the candidate.
- ``parse_json_object`` — defensive extraction of one JSON object from
  provider output (fences / stray prose), raising ValueError on failure.
- ``overall_score`` — maps the 0–5 rubric onto the 0.0–1.0 scale the
  recommendation pipeline reads (mean of score/max fractions).
"""

import json
import re
from typing import Any

from .schemas import DebriefPayload

REQUIRED_RUBRIC = ("problem_solving", "code_quality", "communication", "ai_collaboration")

# A discussion round has no code and no assistant, so it is scored on framing,
# architecture and trade-offs instead. Same 0-5 x 4 shape, same mean/5 mapping.
DISCUSSION_RUBRIC = (
    "problem_framing",
    "architecture_depth",
    "tradeoffs_edge_cases",
    "communication",
)

RUBRIC_BY_MODE = {
    "coding": REQUIRED_RUBRIC,
    "discussion": DISCUSSION_RUBRIC,
}


def required_rubric(mode: str = "coding") -> tuple[str, ...]:
    return RUBRIC_BY_MODE.get(mode, REQUIRED_RUBRIC)


def check_hard_facts(
    payload: DebriefPayload,
    ctx: dict,
    execution_enabled: bool = True,
    mode: str = "coding",
) -> list[str]:
    """Deterministic grounding checks. Returns issue strings; empty means clean.
    Pure function — unit-tested directly."""
    issues: list[str] = []
    total_runs = int(ctx.get("total_runs") or 0)
    best_passed = int(ctx.get("best_passed") or 0)
    copilot_calls = int(ctx.get("copilot_calls") or 0)
    pasted_count = int(ctx.get("ai_pasted_count") or 0)
    coding = mode != "discussion"

    # --- internal rubric sanity ---
    for name in required_rubric(mode):
        if name not in payload.rubric:
            issues.append(f"rubric missing required category '{name}'")
    fractions: list[float] = []
    for name, item in payload.rubric.items():
        if item.max <= 0 or not (0 <= item.score <= item.max):
            issues.append(f"rubric '{name}' score {item.score} is outside bounds 0..{item.max}")
        elif item.max > 0:
            fractions.append(item.score / item.max)
        if not item.summary.strip():
            issues.append(f"rubric '{name}' summary is empty")
    if not payload.executive_summary.strip():
        issues.append("executive_summary is empty")
    if not payload.key_moments:
        issues.append("key_moments is empty")
    if not payload.study_plan:
        issues.append("study_plan is empty")

    text_all = (
        payload.executive_summary + " " + " ".join(i.summary for i in payload.rubric.values())
    ).lower()

    # --- execution grounding (skipped while the runner is disabled) ---
    if coding and execution_enabled:

        def _frac(name: str) -> float:
            item = payload.rubric.get(name)
            return item.score / item.max if item and item.max > 0 else 0.0

        claims_all_passed = bool(
            re.search(
                r"all (tests|test cases) passed|passed all|every test passed|all-pass", text_all
            )
        )
        claims_never_ran = bool(
            re.search(
                r"never ran|did not run|didn't run|never executed|no code was (run|executed)",
                text_all,
            )
        )
        high_execution_score = max(_frac("code_quality"), _frac("problem_solving")) >= 0.8
        if (total_runs == 0 or best_passed == 0) and (high_execution_score or claims_all_passed):
            issues.append(
                f"execution grounding: debrief praises execution (top-20% score or 'all tests passed') "
                f"but ground truth is total_runs={total_runs}, best_passed={best_passed}"
            )
        if total_runs > 0 and claims_never_ran:
            issues.append(
                f"execution grounding: debrief claims code was never run but ground truth total_runs={total_runs}"
            )

    # --- copilot / AI-paste grounding (coding only: no assistant exists in discussion) ---
    if coding:
        ai_item = payload.rubric.get("ai_collaboration")
        ai_text = ai_item.summary.lower() if ai_item else ""
        claims_no_ai = bool(
            re.search(
                r"\bno (ai|copilot)\b|did not use (ai|the assistant|copilot)|"
                r"without (any )?(ai|assistance|the assistant|copilot)|"
                r"no (ai|copilot) (assistance|usage|use|help)|\bindependently\b",
                text_all,
            )
        )
        mentions_ai_in_feedback = bool(re.search(r"\bai\b|copilot|assistant", ai_text))
        if pasted_count > 0 and (claims_no_ai or not mentions_ai_in_feedback):
            issues.append(
                f"copilot grounding: {pasted_count} pasted AI snippet(s) in ground truth but debrief "
                "claims no AI use or omits AI from ai_collaboration feedback"
            )
        claims_ai_used = bool(
            re.search(
                r"\b(used|using|leveraged|relied)\b[^.]{0,40}\b(ai|copilot|assistant)\b"
                r"|\bai assistance\b|\bcopilot usage\b",
                text_all,
            )
        )
        if copilot_calls == 0 and claims_ai_used:
            issues.append(
                "copilot grounding: debrief claims AI/copilot usage but ground truth shows zero copilot calls"
            )

    # --- verdict vs category average ---
    if fractions:
        avg = sum(fractions) / len(fractions)
        if avg >= 0.8 and re.search(
            r"\b(failed|poor|weak|unable to|hard to recommend)\b", text_all
        ):
            issues.append(
                "rubric sanity: high average score contradicts a negative overall verdict in the text"
            )
        if avg <= 0.4 and re.search(
            r"\b(excellent|outstanding|exceptional|strong hire)\b", text_all
        ):
            issues.append(
                "rubric sanity: low average score contradicts a glowing overall verdict in the text"
            )

    return issues


def overall_score(payload: DebriefPayload, mode: str = "coding") -> float | None:
    """Map the rubric onto 0.0–1.0 (mean of score/max over required categories).

    Returns None when no required category is present with a usable max —
    an unscored debrief must stay unscored, never a fabricated 0.
    """
    fractions = [
        payload.rubric[name].score / payload.rubric[name].max
        for name in required_rubric(mode)
        if name in payload.rubric and payload.rubric[name].max > 0
    ]
    if not fractions:
        return None
    return sum(fractions) / len(fractions)


def parse_json_object(content: str) -> dict[str, Any]:
    """Parse a JSON object out of provider output, defensively.

    Strips markdown code fences, then falls back to the outermost {...} span
    if stray prose wraps the payload. Raises ValueError on any failure
    (including valid JSON that is not an object). A truncated object (the
    reasoning/length-cap failure mode) fails the outermost-span parse and
    surfaces here, where the caller's corrective retry handles it.
    """
    text = (content or "").strip()
    if text.startswith("```"):
        lines = text.splitlines()
        if lines and lines[0].strip().startswith("```"):
            lines = lines[1:]
        if lines and lines[-1].strip().startswith("```"):
            lines = lines[:-1]
        text = "\n".join(lines).strip()
    try:
        parsed: Any = json.loads(text)
    except (json.JSONDecodeError, ValueError):
        start, end = text.find("{"), text.rfind("}")
        if start == -1 or end <= start:
            raise ValueError(f"LLM returned invalid JSON: {text[:200]}") from None
        try:
            parsed = json.loads(text[start : end + 1])
        except (json.JSONDecodeError, ValueError):
            raise ValueError(f"LLM returned invalid JSON: {text[:200]}") from None
    if not isinstance(parsed, dict):
        raise ValueError(f"LLM returned invalid JSON: {text[:200]}")
    return parsed
