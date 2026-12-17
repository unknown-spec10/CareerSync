"""Presentation-cut contract for recommendation responses (response shape only).

Leaf module on purpose: the API router serves the split on every request, and a
GET only reads persisted rows, so importing it must not drag the ranking
pipeline (scikit-learn, onnxruntime) into a cold start. The pipeline itself
stays behind `app.recommendation.service`, imported when a handler generates
rows.
"""

import re
from collections.abc import Sequence
from typing import Any

from ..config import settings

PRESENT_PURPOSES = ("jobs", "skill_gaps", "digest", "browse")
# JobsPage browsing reuses the purpose param for a wider top slice.
PRESENT_TOP_N_BY_PURPOSE = {"browse": 20}
MORE_MATCHES_DEFAULT_LIMIT = 50
MORE_MATCHES_MAX_LIMIT = 100

# The most recommendation rows one applicant may have persisted, and therefore
# the most the API can return. Retrieval already caps candidates at
# RETRIEVAL_TOP_K (100), so this changes nothing today; it is declared here so a
# retrieval change or a table written by an older build cannot silently inflate
# the payload (each shaped entry carries the job description: ~4.7 KB).
MAX_PERSISTED_RECOMMENDATIONS = 100


def present_top_n(purpose: str) -> int:
    """Top-slice size for `recommended` (counts come from the API, not the UI)."""
    if purpose in PRESENT_TOP_N_BY_PURPOSE:
        return PRESENT_TOP_N_BY_PURPOSE[purpose]
    return settings.MAX_RECOMMENDATIONS or 10


def split_present(
    items: list[dict[str, Any]],
    purpose: str = "jobs",
    more_offset: int = 0,
    more_limit: int = MORE_MATCHES_DEFAULT_LIMIT,
) -> dict[str, Any]:
    """Split shaped entries into `recommended` + paged `more_matches`."""
    top_n = present_top_n(purpose)
    try:
        offset = max(0, int(more_offset or 0))
    except (TypeError, ValueError):
        offset = 0
    try:
        limit = int(more_limit if more_limit is not None else MORE_MATCHES_DEFAULT_LIMIT)
    except (TypeError, ValueError):
        limit = MORE_MATCHES_DEFAULT_LIMIT
    limit = max(0, min(limit, MORE_MATCHES_MAX_LIMIT))
    recommended = list(items[:top_n])
    rest = list(items[top_n:])
    return {
        "recommended": recommended,
        "more_matches": rest[offset : offset + limit],
        "total": len(items),
        "recommended_count": len(recommended),
        "more_total": len(rest),
        "more_offset": offset,
        "more_limit": limit,
    }


def _to_float(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _to_percent(value: Any) -> int | None:
    num = _to_float(value)
    if num is None:
        return None
    pct = num * 100.0 if 0.0 <= num <= 1.0 else num
    return max(0, min(100, int(round(pct))))


def _extract_skill_names(raw: Any) -> list[str]:
    if not isinstance(raw, (list, tuple)):
        return []
    names: list[str] = []
    seen: set[str] = set()
    for item in raw:
        if isinstance(item, dict):
            name = item.get("name") or item.get("canonical_name") or item.get("skill") or ""
        else:
            name = str(item or "")
        cleaned = str(name).strip()
        key = cleaned.lower()
        if cleaned and key not in seen:
            seen.add(key)
            names.append(cleaned)
    return names


def _format_skill_list(skills: Sequence[str], max_items: int = 3) -> str:
    chosen = [s for s in skills[:max_items] if s]
    if not chosen:
        return ""
    if len(chosen) == 1:
        return chosen[0]
    if len(chosen) == 2:
        return f"{chosen[0]} and {chosen[1]}"
    return f"{', '.join(chosen[:-1])}, and {chosen[-1]}"


def _format_number(value: float) -> str:
    return f"{value:g}"


def _skills_factor(score: int, matched_skills: Sequence[str]) -> dict[str, Any]:
    if score >= 80:
        tier = "Strong"
    elif score >= 60:
        tier = "Good"
    elif score >= 40:
        tier = "Partial"
    else:
        tier = "Developing"

    if matched_skills:
        reason = f"Matches {_format_skill_list(matched_skills)} on your profile."
    elif score >= 80:
        reason = "Strong overlap with the core skills for this role."
    elif score >= 60:
        reason = "Good overlap with the skills listed for this role."
    elif score >= 40:
        reason = "Covers some of the key skills for this role."
    else:
        reason = "Building more role-specific skills would strengthen this match."

    return {
        "key": "skills",
        "label": "Skills Match",
        "score": score,
        "tier": tier,
        "reason": reason,
    }


def _location_factor(score: int, job: Any) -> dict[str, Any]:
    work_type = str(getattr(job, "work_type", "") or "").strip().lower() if job is not None else ""
    city = str(getattr(job, "location_city", "") or "").strip() if job is not None else ""
    state = str(getattr(job, "location_state", "") or "").strip() if job is not None else ""

    if score >= 95:
        tier = "Exact"
    elif score >= 75:
        tier = "Strong"
    elif score >= 60:
        tier = "Good"
    else:
        tier = "Partial"

    if work_type == "remote":
        reason = "Remote role matches your location preference."
    elif score >= 95 and city:
        reason = f"Located in {city}, matching your location preference."
    elif score >= 95:
        reason = "Matches your preferred job location."
    elif score >= 75 and state:
        reason = f"Located in your preferred region ({state})."
    elif work_type == "hybrid":
        reason = "Hybrid role offers a flexible work location."
    elif score >= 60:
        reason = "Location is a reasonable fit for your profile."
    elif city:
        reason = f"On-site role in {city}, outside your preferred city."
    else:
        reason = "On-site role outside your preferred location."

    return {
        "key": "location",
        "label": "Location Fit",
        "score": score,
        "tier": tier,
        "reason": reason,
    }


def _experience_factor(score: int, job: Any) -> dict[str, Any]:
    min_exp = _to_float(getattr(job, "min_experience_years", None)) if job is not None else None

    if score >= 95:
        tier = "Met"
    elif score >= 80:
        tier = "Strong"
    elif score >= 60:
        tier = "Good"
    elif score >= 40:
        tier = "Partial"
    else:
        tier = "Stretch"

    if min_exp is not None and min_exp > 0:
        years_str = _format_number(min_exp)
        if score >= 95:
            reason = f"Meets the {years_str}+ years experience requirement."
        elif score >= 75:
            reason = f"Your experience aligns with the {years_str}+ years requirement."
        elif score >= 50:
            reason = f"Close to the {years_str}+ years experience requirement."
        else:
            reason = f"Role asks for {years_str}+ years of experience."
    else:
        if score >= 80:
            reason = "Open to entry-level candidates and fits your experience."
        else:
            reason = "Your experience is a partial fit for this role."

    return {
        "key": "experience",
        "label": "Experience Fit",
        "score": score,
        "tier": tier,
        "reason": reason,
    }


def _academic_factor(score: int, job: Any) -> dict[str, Any]:
    min_cgpa = _to_float(getattr(job, "min_cgpa", None)) if job is not None else None

    if score >= 95:
        tier = "Met"
    elif score >= 75:
        tier = "Good"
    elif score >= 50:
        tier = "Partial"
    else:
        tier = "Not verified"

    if min_cgpa is not None and min_cgpa > 0:
        cgpa_str = _format_number(min_cgpa)
        if score >= 95:
            reason = f"Meets the CGPA {cgpa_str}+ requirement."
        elif score >= 50:
            reason = f"Role prefers a CGPA of {cgpa_str}+."
        else:
            reason = f"Add your education details to verify the CGPA {cgpa_str}+ requirement."
    else:
        if score >= 75:
            reason = "Matches the academic profile for this role."
        else:
            reason = "Add your education details to strengthen academic matching."

    return {
        "key": "academic",
        "label": "Academic Fit",
        "score": score,
        "tier": tier,
        "reason": reason,
    }


def _interview_factor(score: int) -> dict[str, Any]:
    if score >= 80:
        tier = "Strong"
        reason = "Strong mock interview performance boosts this match."
    elif score >= 60:
        tier = "Good"
        reason = "Your completed mock interview supports this match."
    elif score >= 40:
        tier = "Fair"
        reason = "Based on your completed mock interview performance."
    else:
        tier = "Developing"
        reason = "Practicing another mock interview can boost this factor."

    return {
        "key": "interview",
        "label": "Mock Interview",
        "score": score,
        "tier": tier,
        "reason": reason,
    }


def skill_matches(candidate_skills: Sequence[str], required_skill: str) -> bool:
    """Case-insensitive skill matcher mirroring frontend ``checkSkillMatch``."""
    req_name = required_skill.lower().strip()
    if not req_name:
        return False
    req_pattern = re.compile(rf"\b{re.escape(req_name)}\b", re.IGNORECASE)
    for cand in candidate_skills:
        cand_name = str(cand or "").lower().strip()
        if not cand_name:
            continue
        if cand_name == req_name:
            return True
        if len(req_name) >= 3 or len(cand_name) >= 3:
            cand_pattern = re.compile(rf"\b{re.escape(cand_name)}\b", re.IGNORECASE)
            if req_pattern.search(cand_name) or cand_pattern.search(req_name):
                return True
    return False


def compute_missing_job_skills(
    required_skills: Any,
    candidate_skills: Sequence[str] | None,
    *,
    max_skills: int = 5,
) -> list[str]:
    """Compute up to ``max_skills`` missing required skills against ``candidate_skills``."""
    cand_list = list(candidate_skills or [])
    missing: list[str] = []
    seen: set[str] = set()
    for raw in required_skills or []:
        if isinstance(raw, dict):
            name = str(raw.get("name") or "").strip()
        else:
            name = str(raw or "").strip()
        if not name:
            continue
        key = name.casefold()
        if key in seen:
            continue
        seen.add(key)
        if not skill_matches(cand_list, name):
            missing.append(name)
        if len(missing) >= max_skills:
            break
    return missing


def present_match_details(
    score_breakdown: dict[str, Any] | None,
    job: Any = None,
    candidate_skills: Sequence[str] | None = None,
) -> dict[str, Any]:
    """Map persisted internal ``score_breakdown`` to student-facing match data.

    Returns curated plain-language ``match_factors`` plus structured fit flags
    (``experience_met``, ``academic_met``, ``matched_skills``, ``partial_skills``)
    without exposing internal ML debug keys.
    """
    breakdown = score_breakdown if isinstance(score_breakdown, dict) else {}

    skills_bd = breakdown.get("skills_breakdown")
    if isinstance(skills_bd, dict):
        matched_skills = _extract_skill_names(skills_bd.get("matched_skills"))
        partial_skills = _extract_skill_names(
            skills_bd.get("partial_matches") or skills_bd.get("partial_skills")
        )
    else:
        matched_skills = []
        partial_skills = []

    if not matched_skills and job is not None and candidate_skills:
        candidate_lower = {s.lower() for s in _extract_skill_names(list(candidate_skills))}
        if candidate_lower:
            job_skills = _extract_skill_names(getattr(job, "required_skills", None))
            matched_skills = [s for s in job_skills if s.lower() in candidate_lower]

    exp_raw = _to_float(breakdown.get("experience_fit"))
    acad_raw = _to_float(breakdown.get("academic_score"))
    experience_met = bool(exp_raw is not None and exp_raw >= 0.5)
    academic_met = bool(acad_raw is not None and acad_raw >= 0.5)

    match_factors: list[dict[str, Any]] = []

    skills_raw = breakdown.get("combined_skill_score")
    if skills_raw is None:
        skills_raw = breakdown.get("semantic_understanding")
    if skills_raw is None:
        skills_raw = breakdown.get("tfidf_score")
    skills_pct = _to_percent(skills_raw)
    if skills_pct is not None:
        match_factors.append(_skills_factor(skills_pct, matched_skills))

    location_pct = _to_percent(breakdown.get("location_score"))
    if location_pct is not None:
        match_factors.append(_location_factor(location_pct, job))

    experience_pct = _to_percent(exp_raw)
    if experience_pct is not None:
        match_factors.append(_experience_factor(experience_pct, job))

    academic_pct = _to_percent(acad_raw)
    if academic_pct is not None:
        match_factors.append(_academic_factor(academic_pct, job))

    interview_pct = _to_percent(breakdown.get("interview_score"))
    if interview_pct is not None:
        match_factors.append(_interview_factor(interview_pct))

    missing_skills = (
        compute_missing_job_skills(getattr(job, "required_skills", None), candidate_skills)
        if job is not None
        else []
    )

    return {
        "match_factors": match_factors,
        "experience_met": experience_met,
        "academic_met": academic_met,
        "matched_skills": matched_skills,
        "partial_skills": partial_skills,
        "missing_skills": missing_skills,
    }
