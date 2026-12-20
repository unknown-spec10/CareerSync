import logging

from ..core.role_taxonomy import DEFAULT_ROLE, resolve_role

logger = logging.getLogger(__name__)


def compute_location_match(
    applicant_loc: str | None,
    job,
    preferred_locations: list[str] | None = None,
    work_types: list[str] | None = None,
) -> float:
    """Calculate location and work-arrangement match score (0.0 to 1.0)."""
    job_work_type = str(getattr(job, "work_type", "") or "").strip().lower()
    job_city = str(getattr(job, "location_city", "") or "").strip().lower()
    job_state = str(getattr(job, "location_state", "") or "").strip().lower()

    pref_work = {str(wt).strip().lower() for wt in (work_types or []) if str(wt).strip()}
    work_mismatch = bool(pref_work and job_work_type and job_work_type not in pref_work)

    if job_work_type == "remote":
        return 0.3 if work_mismatch else 1.0

    pref_locs = [
        str(loc).strip().lower() for loc in (preferred_locations or []) if str(loc).strip()
    ]
    if pref_locs:
        locations_to_check = pref_locs
    elif applicant_loc and str(applicant_loc).strip():
        locations_to_check = [str(applicant_loc).strip().lower()]
    else:
        return 0.35 if work_mismatch else 0.6  # Neutral if no location preference

    best_score = 0.7 if job_work_type == "hybrid" else 0.4
    for loc_lower in locations_to_check:
        if job_city and job_city in loc_lower:
            best_score = 1.0
            break
        if job_state and job_state in loc_lower:
            best_score = max(best_score, 0.8)

    if work_mismatch:
        return round(min(best_score, 0.4) * 0.75, 3)
    return best_score


def compute_experience_fit(
    experience_years: float,
    job,
    experience_tiers: list[str] | None = None,
) -> float:
    """Calculate experience match score (0.0 to 1.0) from years and optional experience tiers.

    The caller supplies ``profile_view.effective_experience_years``: dated
    duration when the resume has dates, one year per role otherwise. When the
    student has selected one or more ``experience_tiers`` and the job carries a
    known ``experience_tier``, tier fit takes precedence while preserving the
    neutral years-based score for unknown tiers or unset preferences.
    """
    min_exp = float(getattr(job, "min_experience_years", 0.0) or 0.0)
    years = max(0.0, float(experience_years or 0.0))
    if years <= 0.0:
        years_score = 1.0 if min_exp == 0.0 else 0.3
    elif years >= min_exp:
        years_score = 1.0
    elif min_exp > 0.0:
        years_score = years / min_exp
    else:
        years_score = 0.8

    pref_tiers = {str(t).strip().lower() for t in (experience_tiers or []) if str(t).strip()}
    job_tier = str(getattr(job, "experience_tier", "") or "").strip().lower()
    if pref_tiers and job_tier and job_tier != "unknown":
        if job_tier in pref_tiers:
            return max(years_score, 0.9)
        return min(years_score, 0.3)

    return years_score


def compute_role_match(target_roles: list[str] | None, job) -> float | None:
    """Score alignment between explicit target roles and a job title.

    Returns ``None`` when no target roles are configured so existing students
    without saved preferences see unchanged neutral scoring.
    """
    cleaned_roles = [str(r).strip() for r in (target_roles or []) if str(r).strip()]
    if not cleaned_roles:
        return None

    job_title = str(getattr(job, "title", "") or "").strip()
    if not job_title:
        return 0.5

    job_title_lower = job_title.lower()
    for role in cleaned_roles:
        if role.lower() in job_title_lower:
            return 1.0

    job_canonical = resolve_role(job_title)
    target_canonicals = {resolve_role(role) for role in cleaned_roles}
    if job_canonical in target_canonicals:
        return 1.0
    if job_canonical == DEFAULT_ROLE or DEFAULT_ROLE in target_canonicals:
        return 0.5
    return 0.2


def compute_academic_fit(education_items: list, job) -> float:
    """Calculate academic/education fit score (0.0 to 1.0)."""
    if not education_items:
        return 0.3

    min_cgpa = getattr(job, "min_cgpa", None)
    if min_cgpa is not None:
        raw_min_cgpa = min_cgpa
        grade = None
        try:
            min_cgpa = float(min_cgpa)
            for edu in education_items:
                # Support both grade and cgpa keys
                grade = edu.get("grade") or edu.get("cgpa")
                if grade is not None:
                    if float(grade) >= min_cgpa:
                        return 1.0
            return 0.5  # Has education, but doesn't meet minimum CGPA
        except (AttributeError, TypeError, ValueError) as exc:
            # A parse error must never beat honest data: a CGPA below the minimum scores
            # 0.5, so unreadable data scores 0.5 too instead of the 0.8 a job without a
            # CGPA requirement gets. Narrowed to what float()/edu.get() actually raise.
            logger.warning(
                "Unreadable CGPA data for job %s (job min_cgpa=%r, applicant grade=%r): "
                "%s — scoring academic fit as 0.5 (cannot verify).",
                getattr(job, "id", None),
                raw_min_cgpa,
                grade,
                exc,
            )
            return 0.5
    return 0.8


def aggregate_scores(
    tfidf_score: float,
    semantic_skill_score: float | None,
    doc_similarity: float | None,
    location_score: float,
    experience_fit: float,
    academic_score: float,
    interview_score: float | None,
    opportunity_multiplier: float,
    personalization_multiplier: float,
    embedding_fallback: bool = False,
    embedding_fallback_reason: str | None = None,
    role_match_score: float | None = None,
) -> tuple[float, dict]:
    """Pure function to aggregate individual scoring tiers into a final matched score."""

    # 1. Base semantic understanding (Tiers 1 + 2 + 5)
    if embedding_fallback:
        combined_skill_score = tfidf_score
        semantic_understanding = tfidf_score
    else:
        # Fallback to TF-IDF if either score is None (unexpected)
        s_score = semantic_skill_score if semantic_skill_score is not None else tfidf_score
        d_score = doc_similarity if doc_similarity is not None else tfidf_score

        combined_skill_score = (0.4 * tfidf_score) + (0.6 * s_score)
        semantic_understanding = (0.5 * combined_skill_score) + (0.5 * d_score)

    # 2. Base weighted scoring (Weights sum to 1.0)
    interview_taken = interview_score is not None
    interview_val = (
        float(interview_score) if interview_taken and interview_score is not None else 0.0
    )
    # overall_score is already 0.0-1.0. The 10% weight below applies to this value:
    # a 0.9 interview contributes ~0.09, not ~0.009.
    interview_boost = interview_val

    if interview_taken:
        base_score = (
            0.45 * semantic_understanding
            + 0.20 * location_score
            + 0.15 * experience_fit
            + 0.10 * academic_score
            + 0.10 * interview_boost
        )
    else:
        # Redistribute interview weight when interview is missing
        base_score = (
            0.50 * semantic_understanding
            + 0.25 * location_score
            + 0.15 * experience_fit
            + 0.10 * academic_score
        )

    # 3. Apply multipliers (opportunity_multiplier: 0.5-1.0, personalization_multiplier: 0.7-1.3)
    adjusted_score = base_score * opportunity_multiplier
    role_multiplier = 1.0
    if role_match_score is not None:
        if role_match_score >= 0.8:
            role_multiplier = 1.08
        elif role_match_score < 0.4:
            role_multiplier = 0.90
    final_score = adjusted_score * personalization_multiplier * role_multiplier

    # Clamp final score strictly between 0.0 and 1.0
    final_score = min(1.0, max(0.0, final_score))

    # 4. Construct score breakdown dictionary for caching/debugging
    score_breakdown = {
        "tfidf_score": round(tfidf_score, 3),
        "semantic_skill_score": round(semantic_skill_score, 3)
        if semantic_skill_score is not None
        else None,
        "combined_skill_score": round(combined_skill_score, 3),
        "doc_similarity": round(doc_similarity, 3) if doc_similarity is not None else None,
        "semantic_understanding": round(semantic_understanding, 3),
        "location_score": round(location_score, 3),
        "experience_fit": round(experience_fit, 3),
        "academic_score": round(academic_score, 3),
        "interview_score": round(interview_score, 3) if interview_taken else None,
        "interview_boost": round(interview_boost, 3) if interview_taken else 0.0,
        "base_score": round(base_score, 3),
        "opportunity_multiplier": round(opportunity_multiplier, 3),
        "personalization_multiplier": round(personalization_multiplier, 3),
        "final_score": round(final_score, 3),
        "embedding_fallback": embedding_fallback,
        "embedding_fallback_reason": embedding_fallback_reason,
    }
    if role_match_score is not None:
        score_breakdown["role_match_score"] = round(role_match_score, 3)

    return final_score, score_breakdown
