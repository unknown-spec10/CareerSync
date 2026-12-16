"""Stage 3 — reranking: business rules live here, not scattered in scorers.

Applies, in order: purpose-weighted scoring, interview-score transparency,
diversity cap, explanation attach, persistence.

Purposes share one pipeline with different rerank weights (no forks):
  jobs       — default weights (StudentDashboard, JobsPage).
  skill_gaps — emphasizes missing-skill signals (LearningPathPage, SkillGapModal).
  digest     — lightweight top 5, cached/offline explanations only.

Only the ``jobs`` purpose is persisted (``service.get_recommendations`` enforces
it): digest/skill_gaps are served in memory and must not rewrite the applicant's
job rows or reset the refresh cooldown.
"""

import logging

from sqlalchemy import delete, null, or_, select
from sqlalchemy.orm import Session

from ..core.time import utcnow
from ..db import Applicant, Job, JobRecommendation, active_job_criteria
from ..resume import profile_view
from .explainer import (
    _offline_explanation_with_embeddings,
    generate_explanation,
    generate_explanations_batch,
)
from .scoring import display_score

logger = logging.getLogger(__name__)

TOP_N_EXPLANATIONS = 5
DIGEST_TOP_N = 5
DIVERSITY_MAX_PER_EMPLOYER = 3

VALID_PURPOSES = ("jobs", "skill_gaps", "digest")

# Purpose-specific rerank weights. Same pipeline, different emphasis. Freshness
# is deliberately absent: TemporalScorer already decays the ranking score by
# exp(-days/30), and a second Stage-3 boost double-counted it (and leaked it
# into digest, whose boost was reportedly suppressed but whose base score still
# carried the decay).
PURPOSE_WEIGHTS = {
    # Default: trust the ranking score as-is.
    "jobs": {"rank_weight": 1.0, "gap_weight": 0.0},
    # Skill gaps: blend in the missing-skill signal so stretch roles that
    # expose learnable gaps surface higher for LearningPath/SkillGap views.
    "skill_gaps": {"rank_weight": 0.7, "gap_weight": 0.3},
    # Digest: ranking order only, no gap blending.
    "digest": {"rank_weight": 1.0, "gap_weight": 0.0},
}


def missing_skills_for(applicant: Applicant, job: Job) -> list[str]:
    """Job-required skills absent from the applicant profile (case-insensitive)."""
    have = {name.lower() for name in profile_view.skills(applicant)}
    return [s for s in profile_view.skill_names(job.required_skills) if s.lower() not in have]


def gap_signal(
    applicant: Applicant,
    job: Job,
    breakdown: dict,
    missing_skills: list[str] | None = None,
) -> float:
    """Missing-skill emphasis signal in 0.0 - 1.0.

    Combines the unmet-skill fraction with headroom in the combined skill
    score: roles with several learnable gaps and semantic potential score
    higher. Deterministic, no network calls. ``missing_skills`` lets the rerank
    loop compute the list once and reuse it for the entry payload.
    """
    required = profile_view.skill_names(job.required_skills)
    if not required:
        return 0.0
    missing = missing_skills if missing_skills is not None else missing_skills_for(applicant, job)
    missing_frac = len(missing) / len(required)
    combined = breakdown.get("combined_skill_score")
    headroom = (1.0 - float(combined)) if combined is not None else 0.5
    return round(0.6 * missing_frac + 0.4 * max(0.0, min(1.0, headroom)), 3)


def apply_diversity_cap(
    ranked: list[tuple[Job, dict, float]],
    max_per_employer: int = DIVERSITY_MAX_PER_EMPLOYER,
) -> list[tuple[Job, dict, float]]:
    """Cap jobs from a single employer, preserving ranking order otherwise."""
    counts: dict = {}
    kept: list[tuple[Job, dict, float]] = []
    deferred: list[tuple[Job, dict, float]] = []
    for item in ranked:
        employer_id = getattr(item[0], "employer_id", None)
        used = counts.get(employer_id, 0)
        if used < max_per_employer:
            counts[employer_id] = used + 1
            kept.append(item)
        else:
            deferred.append(item)
    # Capped-out jobs stay visible below the diverse set (stable, no data loss).
    return kept + deferred


def rerank_scored(
    applicant: Applicant,
    scored: list[tuple[Job, dict, float]],
    db: Session,
    purpose: str = "jobs",
    interview_score: float | None = None,
) -> list[dict]:
    """Apply business rules to ranked pairs. Returns presentation-ready dicts.

    Each dict carries job, breakdown, score (0-100 rerank score), base_score,
    gap_signal, missing_skills and (after attach_explanations) explanation
    fields. Ranking breakdowns are never mutated. ``interview_score`` is the
    value stage 2 already blended; it is passed in, never re-queried here.
    """
    if purpose not in VALID_PURPOSES:
        raise ValueError(f"Unknown recommendation purpose: {purpose!r}")
    weights = PURPOSE_WEIGHTS[purpose]

    reranked: list[dict] = []
    for job, breakdown, score_percent in scored:
        base_score = float(score_percent)
        missing = missing_skills_for(applicant, job)
        gap = gap_signal(applicant, job, breakdown, missing) if weights["gap_weight"] else 0.0
        blended = weights["rank_weight"] * base_score + weights["gap_weight"] * gap * 100.0
        entry = {
            "job": job,
            "breakdown": dict(breakdown),
            "score": round(min(100.0, max(0.0, blended)), 2),
            "base_score": round(base_score, 2),
            "gap_signal": gap,
            "missing_skills": missing,
            "interview_score": interview_score,
        }
        # Interview blend is already inside the ranking base score via the
        # aggregator; record here whether it contributed (transparency).
        entry["breakdown"]["interview_blended"] = interview_score is not None
        reranked.append(entry)

    reranked.sort(key=lambda e: e["score"], reverse=True)
    ordered = [(e["job"], e["breakdown"], e["score"]) for e in reranked]
    capped = apply_diversity_cap(ordered)

    by_job_id = {(e["job"].id): e for e in reranked}
    result = []
    for job, _, score in capped:
        entry = by_job_id[job.id]
        entry["score"] = score  # diversity cap never changes scores, only order
        result.append(entry)

    if purpose == "digest":
        result = result[:DIGEST_TOP_N]
    return result


def _offline_match_sentence(job: Job, missing_skills: list[str]) -> str:
    """Deterministic skill-overlap sentence used wherever no LLM is bought."""
    matched = [
        name for name in profile_view.skill_names(job.required_skills) if name not in missing_skills
    ][:2]
    if matched:
        return (
            "You have strong skill overlap for this role, matching critical "
            f"requirements like {', '.join(matched)}."
        )
    return "Your general profile matches the background requirements for this role."


def attach_explanations(
    applicant: Applicant,
    reranked: list[dict],
    db: Session,
    top_n: int = TOP_N_EXPLANATIONS,
    lightweight: bool = False,
) -> list[dict]:
    """Attach an explanation to every entry; buy LLM text only for the top N.

    One query loads the previous run's rows for all jobs instead of one query
    per entry. The top N (except digest/lightweight) reuse a cached v2
    explanation or make exactly one provider call; every other entry gets the
    deterministic offline sentence, so no row is persisted with a NULL
    explanation and no post-insert retry loop is needed.

    Employer-side analysis (``employer_reasons``/``employer_gaps``) is no longer
    generated here: no route or page in this profile consumes it, and buying it
    for the top N doubled the LLM calls on the refresh path. A non-fallback
    analysis already cached on the previous row is carried forward for free.
    """
    existing_by_job: dict[int, JobRecommendation] = {}
    job_ids = [entry["job"].id for entry in reranked]
    if job_ids:
        rows = db.scalars(
            select(JobRecommendation).where(
                JobRecommendation.applicant_id == applicant.id,
                JobRecommendation.job_id.in_(job_ids),
            )
        ).all()
        existing_by_job = {row.job_id: row for row in rows}

    resolved: list[tuple[dict, str | None, str | None, str | None, str | None, str | None]] = []
    uncached_top_items: list[tuple[Job, dict]] = []
    seen_uncached_job_ids: set[int] = set()

    for i, entry in enumerate(reranked):
        job = entry["job"]
        breakdown = entry["breakdown"]
        existing = existing_by_job.get(job.id)
        explanation = None
        explanation_source = None
        employer_reasons = None
        employer_gaps = None
        analysis_source = None

        if existing and existing.explanation and getattr(existing, "engine_version", "v1") == "v2":
            explanation = existing.explanation
            if existing.score_breakdown:
                explanation_source = existing.score_breakdown.get("explanation_source")
            # Carry a real analysis forward; never re-buy and never keep fallback text.
            cached_analysis = existing.explain or {}
            if not getattr(existing, "is_fallback", False):
                employer_reasons = cached_analysis.get("employer_reasons")
                employer_gaps = cached_analysis.get("employer_gaps")
                analysis_source = cached_analysis.get("employer_analysis_source")

        if (
            i < top_n
            and not lightweight
            and not explanation
            and job.id not in seen_uncached_job_ids
        ):
            seen_uncached_job_ids.add(job.id)
            uncached_top_items.append((job, breakdown))

        resolved.append(
            (
                entry,
                explanation,
                explanation_source,
                employer_reasons,
                employer_gaps,
                analysis_source,
            )
        )

    generated_by_job: dict[int, tuple[str | None, str | None]] = {}
    if len(uncached_top_items) == 1:
        job, breakdown = uncached_top_items[0]
        generated_by_job[job.id] = generate_explanation(applicant, job, breakdown, db=db)
    elif len(uncached_top_items) >= 2:
        generated_by_job = generate_explanations_batch(applicant, uncached_top_items, db=db)

    for i, (
        entry,
        explanation,
        explanation_source,
        employer_reasons,
        employer_gaps,
        analysis_source,
    ) in enumerate(resolved):
        job = entry["job"]
        if i < top_n and not lightweight:
            if not explanation:
                generated = generated_by_job.get(job.id)
                if generated and generated[0]:
                    explanation, explanation_source = generated
                else:
                    explanation = _offline_explanation_with_embeddings(applicant, job, db=db)
                    explanation_source = "offline_fallback"
            is_fallback = explanation_source == "offline_fallback"
            entry["is_fallback"] = is_fallback
            entry["fallback_source"] = "explainer" if is_fallback else None
        else:
            # Outside top-N (or digest): cached text or the deterministic sentence,
            # never a network call and never NULL.
            if not explanation:
                explanation = _offline_match_sentence(job, entry.get("missing_skills") or [])
                explanation_source = "offline_fallback"
            entry["is_fallback"] = explanation_source == "offline_fallback"
            entry["fallback_source"] = "explainer" if entry["is_fallback"] else None

        entry["explanation"] = explanation
        entry["explanation_source"] = explanation_source
        entry["breakdown"]["explanation_source"] = explanation_source
        entry["explain_compat"] = {
            "reasons": [explanation],
            "summary": explanation,
            "key_strengths": [],
            "improvement_areas": [],
            "employer_reasons": employer_reasons,
            "employer_gaps": employer_gaps,
            "employer_analysis_source": analysis_source,
        }
    return reranked


def calibrate_display_scores(reranked: list[dict]) -> list[dict]:
    """Set each entry's persisted ``score`` from its absolute rerank score.

    ``display_score`` is a fixed monotonic curve (``scoring.py``), so the same
    job keeps the same score across runs and a weak top match no longer reads
    as 100. Ranking order is untouched: the map is non-decreasing.
    """
    for entry in reranked:
        entry["score"] = display_score(float(entry["score"]) / 100.0)
    return reranked


def persist_recommendations(
    applicant: Applicant,
    reranked: list[dict],
    db: Session,
) -> list[dict]:
    """Replace the applicant's rows with the fresh reranked set. Returns light dicts.

    This is the **jobs run** writer: stage 3 calls it only for ``purpose ==
    "jobs"`` so a digest or skill-gap request can never shrink the persisted
    list or reset the cooldown clock.

    Delete-then-insert in a single transaction: the dashboard reads
    top-by-score, so stale high rows must never survive a recompute. A rejected
    write (for example a duplicated job in ``reranked`` violating
    ``uq_job_recommendations_applicant_job``) is logged and re-raised after the
    failed transaction is rolled back, so the caller answers honestly and its
    compensating refund runs on a usable session.
    """
    calibrate_display_scores(reranked)
    now = utcnow()
    # Captured before the try: a rejected flush expires the instance, and reading an
    # expired attribute while the session needs a rollback raised PendingRollbackError
    # in place of the real error.
    applicant_id = applicant.id

    light = []
    try:
        # Snapshot saved and dismissed rows before replacing recommendations so
        # student triage survives a refresh (including active saved/dismissed jobs
        # that drop outside MAX_PERSISTED_RECOMMENDATIONS).
        preserved_rows = db.scalars(
            select(JobRecommendation).where(
                JobRecommendation.applicant_id == applicant_id,
                or_(
                    JobRecommendation.is_saved.is_(True),
                    JobRecommendation.status == "dismissed",
                ),
            )
        ).all()
        preserved_by_job_id = {
            row.job_id: {
                "job_id": row.job_id,
                "score": row.score,
                "score_breakdown": row.score_breakdown,
                "explanation": row.explanation,
                "explain": row.explain,
                "status": row.status,
                "computed_at": row.computed_at,
                "engine_version": row.engine_version or "v2",
                "is_saved": bool(row.is_saved),
                "is_fallback": bool(row.is_fallback),
                "fallback_source": row.fallback_source,
            }
            for row in preserved_rows
        }

        fresh_job_ids = {entry["job"].id for entry in reranked}
        extra_job_ids = [jid for jid in preserved_by_job_id if jid not in fresh_job_ids]
        active_extra_ids = set()
        if extra_job_ids:
            active_extra_ids = set(
                db.scalars(
                    select(Job.id).where(Job.id.in_(extra_job_ids), *active_job_criteria(now))
                ).all()
            )

        for row in preserved_rows:
            db.expunge(row)

        db.execute(
            delete(JobRecommendation)
            .where(JobRecommendation.applicant_id == applicant_id)
            .execution_options(synchronize_session=False)
        )

        for entry in reranked:
            job = entry["job"]
            prior = preserved_by_job_id.get(job.id)
            prior_dismissed = prior is not None and prior["status"] == "dismissed"
            prior_saved = prior is not None and prior["is_saved"] and not prior_dismissed
            db.add(
                JobRecommendation(
                    applicant_id=applicant_id,
                    job_id=job.id,
                    score=entry["score"],
                    score_breakdown=entry["breakdown"],
                    explanation=entry.get("explanation"),
                    explain=entry.get("explain_compat", {}),
                    status="dismissed" if prior_dismissed else "recommended",
                    computed_at=now,
                    engine_version="v2",
                    is_saved=prior_saved,
                    is_fallback=entry.get("is_fallback", False),
                    fallback_source=entry.get("fallback_source"),
                )
            )
            light.append(
                {"job_id": job.id, "score": entry["score"], "explanation": entry.get("explanation")}
            )

        for jid in extra_job_ids:
            if jid not in active_extra_ids:
                continue
            prior = preserved_by_job_id[jid]
            db.add(
                JobRecommendation(
                    applicant_id=applicant_id,
                    job_id=jid,
                    score=prior["score"],
                    score_breakdown=prior["score_breakdown"],
                    explanation=prior["explanation"],
                    explain=prior["explain"],
                    status=prior["status"],
                    computed_at=prior["computed_at"]
                    if prior["computed_at"] is not None
                    else null(),
                    engine_version=prior["engine_version"],
                    is_saved=prior["is_saved"],
                    is_fallback=prior["is_fallback"],
                    fallback_source=prior["fallback_source"],
                )
            )

        db.commit()
        logger.info(
            f"Persisted {len(light)} reranked recommendations for applicant_id={applicant_id}"
        )
    except Exception as e:
        # End the failed transaction before logging or touching a mapped attribute:
        # every statement on a poisoned session raises PendingRollbackError, which
        # would mask this error and leave the caller's refund unusable.
        try:
            db.rollback()
        except Exception:
            logger.error(
                f"Rollback failed after saving recommendations for applicant_id={applicant_id}",
                exc_info=True,
            )
        logger.error(f"Failed to save recommendations for applicant_id={applicant_id}: {e}")
        raise

    return light
