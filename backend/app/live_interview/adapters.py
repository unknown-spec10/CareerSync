"""Downstream adapters for the live engine — landed now, call sites switch
at Phase 5 cutover (coexistence option: old interview call sites keep
working against old sessions until then, these helpers are unit-tested
against live debrief payloads).

- Recommendations: latest READY live session's ``overall_score`` (already
  mapped 0.0–1.0 at finalize) replaces the old completed-session read.
- Learning paths: weak skills / missing concepts derived from a debrief
  rubric + study plan replace per-answer aggregation.
"""

from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session as DBSession

from ..db import LiveSession
from .schemas import DebriefPayload

RUBRIC_LABELS = {
    "problem_solving": "Problem Solving",
    "code_quality": "Code Quality",
    "communication": "Communication",
    "ai_collaboration": "AI Collaboration",
    # Discussion-mode rubric.
    "problem_framing": "Problem Framing",
    "architecture_depth": "Architecture & Domain Depth",
    "tradeoffs_edge_cases": "Trade-offs & Edge Cases",
    # Behavioral (STAR) rubric - labels match frontend debrief/export.
    "story_structure_star": "STAR Story Structure",
    "ownership_impact": "Ownership & Impact",
    "reflection_growth": "Reflection & Growth",
}

# Fraction of max below which a rubric category counts as a weak area.
WEAK_RUBRIC_FRACTION = 0.6

# At/above this fraction a rubric category counts as strong in the learning
# path's deterministic skill-gap map; between the two bars it is moderate.
STRONG_RUBRIC_FRACTION = 0.85


def _as_payload(payload: Any) -> DebriefPayload | None:
    if isinstance(payload, DebriefPayload):
        return payload
    if isinstance(payload, dict) and "rubric" in payload:
        try:
            return DebriefPayload(**payload)
        except Exception:
            return None
    return None


def fetch_live_interview_score(db: DBSession, applicant_id: int) -> float | None:
    """Latest READY live session's overall_score (0.0–1.0), or None.

    Mirrors the old fetch_interview_score contract: an unscored session is
    not a signal, so ``overall_score IS NOT NULL`` keeps a newer READY-but-
    unscored row from shadowing an older scored one.
    """
    latest = db.scalars(
        select(LiveSession)
        .where(
            LiveSession.applicant_id == applicant_id,
            LiveSession.status == "ready",
            LiveSession.overall_score.isnot(None),
        )
        .order_by(LiveSession.completed_at.desc(), LiveSession.created_at.desc())
        .limit(1)
    ).first()
    if latest is not None and latest.overall_score is not None:
        return float(latest.overall_score)
    return None


def debrief_weak_skills(payload: Any) -> list[str]:
    """Weak-area labels from a debrief: rubric categories below the bar only.

    Key-moment headlines deliberately do NOT join this list: they are
    sentences, not skills, and as generator inputs they polluted the
    skill-gap map and the video-search buckets (found by the real run —
    headlines became fake weak "skills" no video could attach to). The
    headlines still reach generation through missing concepts below.
    """
    parsed = _as_payload(payload)
    if parsed is None:
        return []
    skills: list[str] = []
    for name, item in parsed.rubric.items():
        if item.max > 0 and item.score / item.max < WEAK_RUBRIC_FRACTION:
            label = RUBRIC_LABELS.get(name, name.replace("_", " ").title())
            if label not in skills:
                skills.append(label)
    return skills[:5]


def _rubric_fraction(item: Any) -> float:
    if item.max <= 0:
        return 0.0
    return item.score / item.max


def debrief_skill_gaps(payload: Any) -> dict[str, str]:
    """Deterministic skill -> level map for learning-path persistence.

    Every scored rubric category is graded — ``weak`` below
    :data:`WEAK_RUBRIC_FRACTION`, ``moderate`` below
    :data:`STRONG_RUBRIC_FRACTION`, otherwise ``strong`` — so the stored map
    always reflects the real debrief evaluation, including a strong interview
    (stored all-``strong``/``moderate``, never an invented gap). The learning
    pipeline computes this in Python; the LLM must not emit ``skill_gaps``.
    """
    parsed = _as_payload(payload)
    if parsed is None:
        return {}
    gaps: dict[str, str] = {}
    for name, item in parsed.rubric.items():
        if item.max <= 0:
            continue
        fraction = _rubric_fraction(item)
        if fraction < WEAK_RUBRIC_FRACTION:
            level = "weak"
        elif fraction < STRONG_RUBRIC_FRACTION:
            level = "moderate"
        else:
            level = "strong"
        gaps[RUBRIC_LABELS.get(name, name.replace("_", " ").title())] = level
    return gaps


def _truncate(text: Any, limit: int) -> str:
    return str(text or "").strip()[:limit]


def debrief_objective_digest(
    payload: Any,
    *,
    problem_attempted: dict[str, Any] | None = None,
    overall_score: float | None = None,
) -> dict[str, Any]:
    """Compact, prompt-ready digest of a debrief for objective diagnosis.

    Carries *all* rubric scores/summaries (weakest first), key moments, the
    study plan, the problem attempted and the overall score — the detail the
    old pipeline threw away by collapsing the debrief to sub-0.6 labels.
    """
    parsed = _as_payload(payload)
    if parsed is None:
        return {
            "executive_summary": "",
            "overall_score": overall_score,
            "problem_attempted": problem_attempted,
            "rubric": [],
            "key_moments": [],
            "study_plan": [],
        }
    rubric = [
        {
            "key": name,
            "label": RUBRIC_LABELS.get(name, name.replace("_", " ").title()),
            "score": item.score,
            "max": item.max,
            "fraction": round(_rubric_fraction(item), 3) if item.max > 0 else 0.0,
            "summary": _truncate(item.summary, 400),
        }
        for name, item in parsed.rubric.items()
    ]
    rubric.sort(key=lambda row: (row["fraction"], row["label"]))
    return {
        "executive_summary": _truncate(parsed.executive_summary, 600),
        "overall_score": overall_score,
        "problem_attempted": problem_attempted,
        "rubric": rubric,
        "key_moments": [
            {
                "headline": _truncate(moment.headline, 200),
                "note": _truncate(moment.note, 300),
                "timestamp": _truncate(moment.timestamp, 32),
            }
            for moment in parsed.key_moments[:8]
            if _truncate(moment.headline, 200)
        ],
        "study_plan": [
            {
                "title": _truncate(plan_item.title, 200),
                "detail": _truncate(plan_item.detail, 400),
            }
            for plan_item in parsed.study_plan[:8]
            if _truncate(plan_item.title, 200)
        ],
    }


def debrief_missing_concepts(payload: Any) -> str:
    """Missing-concepts summary for learning-path generation: weak rubric
    summaries followed by study-plan titles, joined for prompt use."""
    parsed = _as_payload(payload)
    if parsed is None:
        return ""
    parts: list[str] = []
    for name, item in parsed.rubric.items():
        if item.max > 0 and item.score / item.max < WEAK_RUBRIC_FRACTION and item.summary.strip():
            parts.append(item.summary.strip())
    for plan_item in parsed.study_plan:
        title = (plan_item.title or "").strip()
        if title and title not in parts:
            parts.append(title)
    return "; ".join(parts)
