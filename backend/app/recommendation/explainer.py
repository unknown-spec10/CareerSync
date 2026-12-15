"""Explanation generator for job recommendations.

Single-provider LLM call (exactly once, tight timeout — no retries), then offline:
  1. Configured explanation primary   (single-shot adapter call, 6s timeout)
  2. Offline  (deterministic skill-string match; no provider, no database read)

Defaults route to opencode (DeepSeek); swap via
MODEL_EXPLAIN_PRIMARY_PROVIDER / MODEL_EXPLAIN_PRIMARY_NAME.

The offline path fires IMMEDIATELY after the single LLM failure.
The provider is attempted at most once.
"""

import logging

from ..core import llm_json
from ..core.llm_router import AdapterClientError, llm_router
from ..resume import profile_view

logger = logging.getLogger(__name__)

# Tight per-LLM timeout: fail fast, move to offline immediately
_LLM_TIMEOUT_S = 6
_BATCH_EXPLANATION_MAX_TOKENS = 750
_COMBINED_EXPLANATION_MAX_TOKENS = 350

# Cosine similarity thresholds for semantic skill classification
_STRONG_MATCH_THRESHOLD = 0.72
_PARTIAL_MATCH_THRESHOLD = 0.50


# ---------------------------------------------------------------------------
# Prompt builders (shared by single, batched, and combined LLM paths)
# ---------------------------------------------------------------------------


def build_explanation_prompt(applicant, job, breakdown) -> str:
    """Build the prompt for explanation generation."""
    candidate_skills = profile_view.skill_names(profile_view.skill_entries(applicant))
    candidate_skills_str = ", ".join(list(dict.fromkeys(candidate_skills))[:20])

    job_skills_str = ", ".join(
        list(dict.fromkeys(profile_view.skill_names(job.required_skills)))[:20]
    )

    exp_years = job.min_experience_years if job.min_experience_years is not None else 0

    return f"""You are a career advisor. Given a score breakdown of how well a candidate matches a job, write a 2-sentence explanation in plain English.
Be specific about strengths and one gap if any. Do not mention specific scores, weights, or percentages.

Candidate profile:
- Skills: {candidate_skills_str or "None listed"}

Job posting:
- Title: {job.title}
- Required Skills: {job_skills_str or "None listed"}
- Min Experience Required: {exp_years} years

Score breakdown:
- Technical Skills Fit: {breakdown.get("combined_skill_score", breakdown.get("skills_score", 0.0))}
- Experience Fit: {breakdown.get("experience_fit", breakdown.get("experience_score", 0.0))}
- Location Fit: {breakdown.get("location_score", 0.0)}

Speak directly to the candidate using "your" and "you". Write exactly 1 or 2 concise, encouraging sentences.
"""


def build_batch_explanation_prompt(applicant, items: list[tuple[object, dict]]) -> str:
    """Build a single structured JSON prompt for up to TOP_N uncached jobs."""
    candidate_skills = profile_view.skill_names(profile_view.skill_entries(applicant))
    candidate_skills_str = ", ".join(list(dict.fromkeys(candidate_skills))[:20])

    job_sections: list[str] = []
    example_keys: list[str] = []
    for job, breakdown in items:
        job_skills_str = ", ".join(
            list(dict.fromkeys(profile_view.skill_names(job.required_skills)))[:20]
        )
        exp_years = job.min_experience_years if job.min_experience_years is not None else 0
        skill_fit = breakdown.get("combined_skill_score", breakdown.get("skills_score", 0.0))
        exp_fit = breakdown.get("experience_fit", breakdown.get("experience_score", 0.0))
        loc_fit = breakdown.get("location_score", 0.0)
        job_sections.append(
            f'- Job ID "{job.id}": Title: {job.title} | '
            f"Required Skills: {job_skills_str or 'None listed'} | "
            f"Min Experience: {exp_years} years | "
            f"Skills Fit: {skill_fit}, Experience Fit: {exp_fit}, Location Fit: {loc_fit}"
        )
        example_keys.append(f'  "{job.id}": "1-2 concise sentences for this job"')

    jobs_block = "\n".join(job_sections)
    schema_block = "{\n" + ",\n".join(example_keys) + "\n}"

    return f"""You are a career advisor. For each job below, write a 1-2 sentence explanation in plain English of how well the candidate matches the role.
Be specific about strengths and one gap if any. Do not mention specific scores, weights, or percentages.
Speak directly to the candidate using "your" and "you".

Candidate profile:
- Skills: {candidate_skills_str or "None listed"}

Jobs:
{jobs_block}

Respond ONLY with a valid JSON object mapping each string job_id to its explanation:
{schema_block}
"""


def build_combined_match_prompt(applicant, job, breakdown) -> str:
    """Build a single structured JSON prompt returning candidate + employer match texts."""
    candidate_skills = profile_view.skill_names(profile_view.skill_entries(applicant))
    candidate_skills_str = ", ".join(list(dict.fromkeys(candidate_skills))[:20])

    job_skills = profile_view.skill_names(job.required_skills)
    job_skills_str = ", ".join(list(dict.fromkeys(job_skills))[:20])
    exp_years = job.min_experience_years if job.min_experience_years is not None else 0

    return f"""You are a career advisor and expert talent acquisition assistant.
Analyze how well the candidate matches the job posting and return BOTH the candidate-facing explanation and the employer-facing recruiter analysis in one JSON object.

Candidate profile:
- Display Name: {applicant.display_name}
- Skills: {candidate_skills_str or "None listed"}

Job posting:
- Title: {job.title}
- Required Skills: {job_skills_str or "None listed"}
- Min Experience Required: {exp_years} years

Score breakdown:
- Technical Skills Fit: {breakdown.get("combined_skill_score", breakdown.get("skills_score", 0.0))}
- Experience Fit: {breakdown.get("experience_fit", breakdown.get("experience_score", 0.0))}
- Location Fit: {breakdown.get("location_score", 0.0)}

Generate a JSON object with exactly three string fields:
1. "explanation": 1-2 concise, encouraging sentences speaking directly to the candidate using "your" and "you". Be specific about strengths and one gap if any. Do not mention specific scores, weights, or percentages.
2. "employer_reasons": A 2-sentence recruiter summary of why this candidate matches the job. Use "The candidate has..." perspective. 40-50 words.
3. "employer_gaps": A 1-2 sentence constructive callout of missing skills or areas to probe for the employer.

Respond ONLY with a valid JSON object:
{{
  "explanation": "string",
  "employer_reasons": "string",
  "employer_gaps": "string"
}}
"""


# ---------------------------------------------------------------------------
# Direct LLM callers (single-shot adapter calls to guarantee exactly-once semantics)
# ---------------------------------------------------------------------------


def _try_opencode_once(
    prompt: str,
    *,
    max_tokens: int = 150,
    response_format: dict | None = None,
) -> str | None:
    """One explanation attempt through the router's shared adapter-call seam.

    Going through the router (rather than calling ``adapter.chat`` directly) is
    what makes the daily call budget and pacing apply here too. The router owns
    breaker/pacing/reporting; an OPEN breaker raises and is handled here as
    "no explanation from the provider".
    """
    if not llm_router.get_adapter("opencode").has_credentials():
        return None
    model = llm_router.model_for("opencode", "explanation")
    try:
        result = llm_router.generate_chat_completion(
            messages=[{"role": "user", "content": prompt}],
            provider="opencode",
            capability="explanation",
            model_name=model,
            temperature=0.7,
            max_tokens=max_tokens,
            response_format=response_format,
            timeout=_LLM_TIMEOUT_S,
        )
    except AdapterClientError as e:
        # Client errors - do NOT trip the breaker.
        logger.warning(f"OpenCode explanation call returned client error: {e}")
        return None
    except Exception as e:
        logger.warning(f"OpenCode explanation failed (breaker, timeout or error): {e}")
        return None
    text = result.get("content") or ""
    if not text:
        return None
    stripped = text.strip()
    return stripped if response_format else stripped.strip('"')


# ---------------------------------------------------------------------------
# Offline fallbacks
# ---------------------------------------------------------------------------


def _offline_explanation_with_embeddings(applicant, job, db=None) -> str:
    """Build an offline explanation from the skill overlap.

    Fully offline — no provider, no embedding call, and no database read: the stored
    applicant vectors are a ranking cache, not explanation input. ``db`` is kept in the
    signature because the caller has one.
    """
    # Step 1: collect job skills
    job_skills = profile_view.skill_names(job.required_skills)

    # Step 2: STRING MATCH path (offline — no embedding API calls).
    # (The pre-cutover live-embedding semantic path required GEMINI_API_KEY
    # and was removed; string match is the deterministic offline fallback.)

    candidate_skills_lower: set = {
        name.lower() for name in profile_view.skill_names(profile_view.skill_entries(applicant))
    }

    matched_skills = [s for s in job_skills if s.lower().strip() in candidate_skills_lower]
    missing_skills = [s for s in job_skills if s.lower().strip() not in candidate_skills_lower]

    if matched_skills:
        sentence1 = (
            f"You have strong skill overlap for this role, matching critical requirements "
            f"like {', '.join(matched_skills[:2])}."
        )
    else:
        sentence1 = "Your general profile matches the background requirements for this role."

    sentence2 = (
        f"To further improve your match, consider developing experience with {', '.join(missing_skills[:2])}."
        if missing_skills
        else "Your skills show an excellent match for this position."
    )
    return f"{sentence1} {sentence2}"


def _safe_offline_explanation(applicant, job, db=None) -> tuple[str, str]:
    """Run deterministic offline explanation with a safe last-resort sentence."""
    try:
        explanation = _offline_explanation_with_embeddings(applicant, job, db=db)
        return explanation, "offline_fallback"
    except Exception as e:
        logger.error(f"Offline fallback explainer crashed: {e}")
        return (
            "Your profile matches the required skills and experience for this role.",
            "offline_fallback",
        )


def _offline_employer_match_analysis(applicant, job) -> dict[str, str]:
    """Build deterministic offline recruiter reasons and gaps (no network, no DB)."""
    candidate_skills = profile_view.skill_names(profile_view.skill_entries(applicant))
    job_skills = profile_view.skill_names(job.required_skills)
    missing_skills = [s for s in job_skills if s not in candidate_skills]
    missing_str = ", ".join(missing_skills[:3]) if missing_skills else "None critical"
    return {
        "reasons": "Strong skill alignment with required keywords. Matches job profile with listed experience.",
        "gaps": (
            f"Missing direct mention of: {missing_str} in resume."
            if missing_skills
            else "No major skill gaps identified."
        ),
        "source": "offline_fallback",
    }


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------


def generate_explanation(applicant, job, breakdown, db=None) -> tuple[str | None, str | None]:
    """Generate a recommendation explanation. The LLM is tried EXACTLY ONCE.

    Execution order (fail-fast, no retries) follows the MODEL_EXPLAIN_*
    config slots (default: opencode only), then offline:
      1. Explanation primary    — single-shot adapter call
      2. Offline — deterministic skill-string match (no API calls, no DB read)

    Args:
        applicant: SQLAlchemy Applicant ORM object.
        job:       SQLAlchemy Job ORM object.
        breakdown: Score breakdown dict from aggregator.
        db:        SQLAlchemy Session, kept for the offline signature.

    Returns:
        (explanation_string, source_flag)
        source_flag: 'opencode' | 'offline_fallback'
    """
    prompt = build_explanation_prompt(applicant, job, breakdown)

    # Explanation provider (single configured primary) — tried exactly once.
    for adapter, _model in llm_router.ordered_adapters("explanation"):
        if adapter.name == "opencode":
            result = _try_opencode_once(prompt)
            source = "opencode"
        else:
            continue
        if result:
            logger.info(f"Explanation generated via {adapter.name} (direct, 1 attempt)")
            return result, source
        logger.warning(f"{adapter.name} explanation failed once — moving on immediately")

    # 2. Offline fallback — fires immediately, no further LLM attempts
    return _safe_offline_explanation(applicant, job, db=db)


def generate_explanations_batch(
    applicant,
    items: list[tuple[object, dict]],
    db=None,
) -> dict[int, tuple[str, str]]:
    """Generate explanations for multiple uncached jobs in one structured JSON LLM call.

    Falls back per job to ``_offline_explanation_with_embeddings`` whenever the
    batched call fails, returns malformed JSON, or omits a ``job_id``. Never
    reads ``db``.
    """
    if not items:
        return {}

    prompt = build_batch_explanation_prompt(applicant, items)
    results: dict[int, tuple[str, str]] = {}

    for adapter, _model in llm_router.ordered_adapters("explanation"):
        if adapter.name != "opencode":
            continue
        raw = _try_opencode_once(
            prompt,
            max_tokens=_BATCH_EXPLANATION_MAX_TOKENS,
            response_format={"type": "json_object"},
        )
        if raw:
            try:
                parsed = llm_json.parse_json_object(raw)
            except ValueError:
                parsed = None
            if parsed is not None:
                for job, _breakdown in items:
                    val = parsed.get(str(job.id))
                    if isinstance(val, str) and val.strip():
                        results[job.id] = (val.strip().strip('"'), "opencode")
                logger.info(
                    "Batched explanations generated via %s (%d/%d jobs from LLM, 1 attempt)",
                    adapter.name,
                    len(results),
                    len(items),
                )
                break
        logger.warning(f"{adapter.name} batched explanations failed once — moving on immediately")

    for job, _breakdown in items:
        if job.id not in results:
            results[job.id] = _safe_offline_explanation(applicant, job, db=db)

    return results


def generate_combined_match_explanations(
    applicant,
    job,
    breakdown,
    db=None,
) -> dict[str, str]:
    """Generate candidate explanation and employer match analysis in one JSON LLM call.

    Falls back independently for candidate vs employer fields when the LLM call
    fails or omits either section. Never reads ``db``.
    """
    prompt = build_combined_match_prompt(applicant, job, breakdown)
    parsed: dict | None = None

    for adapter, _model in llm_router.ordered_adapters("explanation"):
        if adapter.name != "opencode":
            continue
        raw = _try_opencode_once(
            prompt,
            max_tokens=_COMBINED_EXPLANATION_MAX_TOKENS,
            response_format={"type": "json_object"},
        )
        if raw:
            try:
                parsed = llm_json.parse_json_object(raw)
            except ValueError:
                parsed = None
            if parsed is not None:
                logger.info(
                    f"Combined match explanations generated via {adapter.name} (direct, 1 attempt)"
                )
                break
        logger.warning(
            f"{adapter.name} combined match explanations failed once — moving on immediately"
        )

    raw_explanation = parsed.get("explanation") if parsed else None
    if isinstance(raw_explanation, str) and raw_explanation.strip():
        explanation = raw_explanation.strip().strip('"')
        explanation_source = "opencode"
    else:
        explanation, explanation_source = _safe_offline_explanation(applicant, job, db=db)

    raw_reasons = parsed.get("employer_reasons") if parsed else None
    raw_gaps = parsed.get("employer_gaps") if parsed else None
    if (
        isinstance(raw_reasons, str)
        and raw_reasons.strip()
        and isinstance(raw_gaps, str)
        and raw_gaps.strip()
    ):
        employer_reasons = raw_reasons.strip()
        employer_gaps = raw_gaps.strip()
        employer_analysis_source = "opencode"
    else:
        offline_employer = _offline_employer_match_analysis(applicant, job)
        employer_reasons = offline_employer["reasons"]
        employer_gaps = offline_employer["gaps"]
        employer_analysis_source = offline_employer["source"]

    return {
        "explanation": explanation,
        "explanation_source": explanation_source,
        "employer_reasons": employer_reasons,
        "employer_gaps": employer_gaps,
        "employer_analysis_source": employer_analysis_source,
    }


def generate_employer_match_analysis(applicant, job, breakdown, db=None) -> dict:
    """Generate structured recruiter analysis. The LLM is tried EXACTLY ONCE.

    Falls back immediately to the offline skill-string analysis if the LLM fails.
    """
    candidate_skills = profile_view.skill_names(profile_view.skill_entries(applicant))
    candidate_skills_str = ", ".join(list(dict.fromkeys(candidate_skills))[:20])

    job_skills = profile_view.skill_names(job.required_skills)
    job_skills_str = ", ".join(list(dict.fromkeys(job_skills))[:20])

    prompt = f"""You are an expert recruiter and talent acquisition assistant.
Analyze the candidate's profile against the job posting and provide a structured matching analysis for the employer.

Candidate profile:
- Display Name: {applicant.display_name}
- Skills: {candidate_skills_str or "None listed"}

Job posting:
- Title: {job.title}
- Required Skills: {job_skills_str or "None listed"}
- Min Experience: {job.min_experience_years if job.min_experience_years is not None else 0} years

Score breakdown:
- Skills Score: {breakdown.get("combined_skill_score", breakdown.get("skills_score", 0.0))}
- Experience Fit: {breakdown.get("experience_fit", breakdown.get("experience_score", 0.0))}

Based on this, generate a JSON object with exactly two fields:
1. "reasons": A 2-sentence AI-generated summary of why this candidate matches the job. Use "The candidate has..." perspective. 40-50 words.
2. "gaps": A 1-2 sentence callout of missing skills or areas to probe. Constructive and professional.

Respond ONLY with a valid JSON object:
{{
  "reasons": "string",
  "gaps": "string"
}}
"""

    # Explanation provider (single configured primary) — tried exactly once.
    for adapter, _model in llm_router.ordered_adapters("explanation"):
        if adapter.name == "opencode":
            llm_result = _try_opencode_once(prompt)
        else:
            continue
        if llm_result:
            try:
                parsed = llm_json.parse_json_object(llm_result)
            except ValueError:
                parsed = None
            if parsed and "reasons" in parsed and "gaps" in parsed:
                parsed["source"] = "opencode"
                logger.info(f"Employer analysis generated via {adapter.name} (direct, 1 attempt)")
                return parsed
        logger.warning(f"{adapter.name} employer analysis failed once — moving on immediately")

    # 2. Offline fallback — fires immediately
    return _offline_employer_match_analysis(applicant, job)
