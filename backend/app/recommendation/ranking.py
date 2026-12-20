"""Stage 2 — ranking over the retrieved candidate set only.

Slimmed-down successor of engine.py: the heavy scorers (semantic,
personalization, temporal, document) plus the aggregator run over the ~100
jobs retrieval surfaced, with unchanged scoring logic. TF-IDF lives in
retrieval.py — ranking receives those scores as input and passes them
through to the aggregator (no recompute, no second corpus build).

The scorers/ directory is untouched behind this uniform entry point:
score_pair() -> rank_candidates().
"""

import logging
from collections.abc import Iterable
from types import SimpleNamespace

from sqlalchemy import func, null, select
from sqlalchemy.orm import Session, joinedload

from ..core.time import utcnow
from ..db import Applicant, Job, JobApplication, JobRecommendation, active_job_criteria
from ..resume import profile_view
from .aggregator import (
    aggregate_scores,
    compute_academic_fit,
    compute_experience_fit,
    compute_location_match,
    compute_role_match,
)
from .embedder import Embedder, GeminiEmbeddingUnavailable
from .explainer import generate_combined_match_explanations

# Persistence-side helper: the interview-domain read used by the scoring stage.
# The bounded explanation-retry write lives in .persistence too, but its owner is
# `reranking.persist_recommendations` (plus scripts/verify_llm_cost_guards.py);
# ranking does not re-export it.
from .persistence import fetch_interview_score
from .retrieval import get_tfidf_scorer, retrieve_candidate_jobs
from .scorers.document_scorer import DocumentScorer, build_job_document_payload
from .scorers.personalization_scorer import PersonalizationScorer
from .scorers.semantic_scorer import SemanticScorer, build_job_skills_payload
from .scorers.temporal_scorer import TemporalScorer
from .scorers.tfidf_scorer import TfidfScorer
from .scoring import display_score

logger = logging.getLogger(__name__)

# ``fetch on demand`` vs ``there is no interview score`` are different answers.
# ``None`` used to mean both, so every job pair re-queried the interview table
# when the applicant had never taken one (up to 100 identical reads per run).
_UNSET = object()


class RankingContext:
    """Uniform handle over the heavy scorers for one ranking run."""

    def __init__(self, db: Session, applicant_id: int):
        self.db = db
        self.embedder = Embedder(db)
        self.semantic_scorer = SemanticScorer(self.embedder)
        self.personalization_scorer = PersonalizationScorer(db)
        self.personalization_scorer.preload_preferences(applicant_id)
        self.temporal_scorer = TemporalScorer()
        self.document_scorer = DocumentScorer(self.embedder)
        self.application_counts: dict[int, int] | None = None


def fetch_application_counts(db: Session, job_ids: Iterable[int]) -> dict[int, int]:
    """Batch-fetch application counts for the given job IDs."""
    unique_ids = list(dict.fromkeys(jid for jid in job_ids if jid is not None))
    if not unique_ids:
        return {}
    rows = db.execute(
        select(JobApplication.job_id, func.count(JobApplication.id))
        .where(
            JobApplication.job_id.in_(unique_ids),
            JobApplication.status.notin_(("saved", "in_progress")),
        )
        .group_by(JobApplication.job_id)
    ).all()
    return {job_id: int(count) for job_id, count in rows}


def score_pair(
    applicant: Applicant,
    job: Job,
    db: Session,
    ctx: RankingContext,
    tfidf_score: float,
    interview_score=_UNSET,
) -> dict:
    """Score one applicant-job pair. Scoring logic identical to the former engine.

    tfidf_score comes from retrieval (no TF-IDF work happens here). The sentinel
    default fetches the interview score; passing ``None`` means "checked, none".
    """
    profile = profile_view.summary_fields(applicant)
    user_skills = profile["skills"]
    education_items = profile_view.education(applicant)

    if interview_score is _UNSET:
        interview_score = fetch_interview_score(db, applicant.id)

    semantic_skill_score = None
    doc_similarity = None
    embedding_fallback = False
    embedding_fallback_reason = None

    try:
        semantic_skill_score = ctx.semantic_scorer.score(user_skills, job, applicant=applicant)
        doc_similarity = ctx.document_scorer.score(applicant, job)
    except GeminiEmbeddingUnavailable as e:
        logger.warning(
            f"Local embeddings unavailable (using TF-IDF fallback) "
            f"for applicant_id={applicant.id}, job_id={job.id}: {e}"
        )
        embedding_fallback = True
        embedding_fallback_reason = str(e)
    except Exception as e:
        logger.error(
            f"Unexpected error during embedding extraction for job_id={job.id}: {e}",
            exc_info=True,
        )
        embedding_fallback = True
        embedding_fallback_reason = f"Unexpected: {str(e)}"

    personalization_multiplier = ctx.personalization_scorer.get_multiplier(applicant.id, job)
    app_counts = getattr(ctx, "application_counts", None)
    if app_counts is not None:
        opportunity_multiplier = ctx.temporal_scorer.opportunity_multiplier(
            job, application_count=app_counts.get(job.id, 0)
        )
    else:
        opportunity_multiplier = ctx.temporal_scorer.opportunity_multiplier(job)

    location_score = compute_location_match(
        profile["location"],
        job,
        preferred_locations=profile.get("preferred_locations"),
        work_types=profile.get("work_types"),
    )
    experience_fit = compute_experience_fit(
        profile["effective_experience_years"],
        job,
        experience_tiers=profile.get("experience_tiers"),
    )
    academic_score = compute_academic_fit(education_items, job)
    role_match_score = compute_role_match(profile.get("target_roles"), job)

    _, score_breakdown = aggregate_scores(
        tfidf_score=tfidf_score,
        semantic_skill_score=semantic_skill_score,
        doc_similarity=doc_similarity,
        location_score=location_score,
        experience_fit=experience_fit,
        academic_score=academic_score,
        interview_score=interview_score,
        opportunity_multiplier=opportunity_multiplier,
        personalization_multiplier=personalization_multiplier,
        embedding_fallback=embedding_fallback,
        embedding_fallback_reason=embedding_fallback_reason,
        role_match_score=role_match_score,
    )
    return score_breakdown


def run_pipeline_for_applicant_job(
    applicant: Applicant,
    job: Job,
    db: Session,
    tfidf_scorer: TfidfScorer,
    embedder: Embedder,
    semantic_scorer: SemanticScorer,
    personalization_scorer: PersonalizationScorer,
    temporal_scorer: TemporalScorer,
    document_scorer: DocumentScorer,
    interview_score=_UNSET,
) -> dict:
    """Backward-compatible per-pair entry point (kept for existing callers/tests).

    TF-IDF is scored here only for this legacy path; the staged pipeline
    (retrieve -> score_pair) never calls this.
    """
    user_skills = profile_view.skills(applicant)
    tfidf_score = tfidf_scorer.score(user_skills, job.id)

    ctx = RankingContext.__new__(RankingContext)
    ctx.db = db
    ctx.embedder = embedder
    ctx.semantic_scorer = semantic_scorer
    ctx.personalization_scorer = personalization_scorer
    ctx.temporal_scorer = temporal_scorer
    ctx.document_scorer = document_scorer
    return score_pair(applicant, job, db, ctx, tfidf_score, interview_score)


def rank_candidates(
    applicant: Applicant,
    candidates: list[tuple[Job, float]],
    db: Session,
    ctx: RankingContext | None = None,
    interview_score=_UNSET,
) -> list[tuple[Job, dict, float]]:
    """Run heavy scorers + aggregator over retrieved candidates only.

    Returns (job, breakdown, score_percent) tuples sorted by score descending.
    The interview score is resolved once here (or accepted from the caller) and
    passed down; ``None`` is a real answer, not a request to query again.
    """
    if not candidates:
        return []
    if ctx is None:
        ctx = RankingContext(db, applicant.id)
    if getattr(ctx, "application_counts", None) is None:
        ctx.application_counts = fetch_application_counts(db, [job.id for job, _ in candidates])
    if interview_score is _UNSET:
        interview_score = fetch_interview_score(db, applicant.id)

    preload = getattr(ctx.embedder, "preload_job_embeddings", None)
    if callable(preload):
        preload(
            [job for job, _ in candidates],
            (build_job_skills_payload, build_job_document_payload),
        )

    scored: list[tuple[Job, dict, float]] = []
    for job, tfidf_score in candidates:
        try:
            breakdown = score_pair(applicant, job, db, ctx, tfidf_score, interview_score)
            scored.append((job, breakdown, breakdown["final_score"] * 100))
        except Exception as e:
            logger.error(
                f"Failed to calculate score for applicant_id={applicant.id}, job_id={job.id}: {e}",
                exc_info=True,
            )
    scored.sort(key=lambda x: x[2], reverse=True)
    return scored


def load_applicant_with_profile(db: Session, applicant_id: int) -> Applicant | None:
    """Fetch applicant with parsed record eagerly loaded."""
    return db.scalars(
        select(Applicant)
        .options(joinedload(Applicant.parsed_record))
        .where(Applicant.id == applicant_id)
    ).first()


def load_active_jobs(db: Session) -> list[Job]:
    """All publicly visible jobs (existing active_job_criteria, unchanged)."""
    now = utcnow()
    return list(
        db.scalars(select(Job).options(joinedload(Job.meta)).where(*active_job_criteria(now))).all()
    )


def compute_ranked_for_applicant(
    applicant_id: int,
    db: Session,
    interview_score=_UNSET,
) -> tuple[Applicant | None, list[tuple[Job, dict, float]]]:
    """Retrieval -> ranking for one applicant. No business rules, no writes.

    ``interview_score`` lets a caller that already read the interview domain
    reuse that answer; the default fetches it exactly once for the run.
    """
    applicant = load_applicant_with_profile(db, applicant_id)
    if not applicant or not applicant.parsed_record:
        logger.warning(
            f"Cannot generate recommendations: Applicant {applicant_id} missing parsed profile data."
        )
        return None, []

    active_jobs = load_active_jobs(db)
    if not active_jobs:
        logger.warning("No active jobs to recommend.")
        return applicant, []

    candidates = retrieve_candidate_jobs(applicant, active_jobs, db)
    ctx = RankingContext(db, applicant_id)
    if interview_score is _UNSET:
        interview_score = fetch_interview_score(db, applicant_id)
    ranked = rank_candidates(applicant, candidates, db, ctx, interview_score)
    return applicant, ranked


def ensure_applicant_job_recommendation(
    applicant_id: int, job_id: int, db: Session
) -> JobRecommendation | None:
    """Ensure a JobRecommendation exists and contains employer match reasons and gaps."""
    rec = db.scalars(
        select(JobRecommendation).where(
            JobRecommendation.applicant_id == applicant_id,
            JobRecommendation.job_id == job_id,
        )
    ).first()

    if rec and rec.explain and "employer_reasons" in rec.explain:
        return rec

    applicant = db.scalars(
        select(Applicant)
        .options(joinedload(Applicant.parsed_record))
        .where(Applicant.id == applicant_id)
    ).first()
    job = db.scalars(select(Job).options(joinedload(Job.meta)).where(Job.id == job_id)).first()

    if not applicant or not job:
        logger.warning(
            f"Could not compute recommendation: applicant={applicant_id}, job={job_id} not found."
        )
        return None

    # Snapshot plain values needed for explanation generation before any
    # embedder commit or transaction release expires the ORM instances.
    applicant_snapshot = SimpleNamespace(
        id=applicant.id,
        display_name=applicant.display_name,
        parsed_record=SimpleNamespace(normalized=dict(profile_view.normalized_of(applicant))),
    )
    job_snapshot = SimpleNamespace(
        id=job.id,
        title=job.title,
        required_skills=job.required_skills,
        min_experience_years=job.min_experience_years,
    )

    tfidf_scorer = get_tfidf_scorer(db, include_job=job)
    ctx = RankingContext(db, applicant_id)
    ctx.application_counts = fetch_application_counts(db, [job.id])

    try:
        user_skills = profile_view.skills(applicant)
        breakdown = score_pair(applicant, job, db, ctx, tfidf_scorer.score(user_skills, job.id))

        # Release the active read transaction before the external LLM call so
        # no database connection is held across network I/O.
        if db.in_transaction():
            db.rollback()

        combined = generate_combined_match_explanations(
            applicant_snapshot, job_snapshot, breakdown, db=None
        )
        explanation = combined["explanation"]
        explanation_source = combined["explanation_source"]
        breakdown["explanation_source"] = explanation_source
        display = display_score(breakdown["final_score"])

        employer_reasons = combined["employer_reasons"]
        employer_gaps = combined["employer_gaps"]
        analysis_source = combined.get("employer_analysis_source", "offline_fallback")

        is_fallback = (
            explanation_source == "offline_fallback" or analysis_source == "offline_fallback"
        )
        fallback_sources = []
        if explanation_source == "offline_fallback":
            fallback_sources.append("explainer")
        if analysis_source == "offline_fallback":
            fallback_sources.append("employer_analysis")
        fallback_source_str = ", ".join(fallback_sources) if fallback_sources else None

        explain_compat = {
            "reasons": [explanation]
            if explanation
            else ["Matched based on your profile strength and skill overlap."],
            "summary": explanation or "Your profile aligns well with this role.",
            "key_strengths": [],
            "improvement_areas": [],
            "employer_reasons": employer_reasons,
            "employer_gaps": employer_gaps,
        }

        if rec:
            rec.score = display
            rec.score_breakdown = breakdown
            rec.explanation = explanation
            rec.explain = explain_compat
            # Deliberately NOT touching computed_at: that column is the applicant's
            # 24-hour refresh clock (max per applicant), and an apply-path precompute
            # for one job must not reset it. The row keeps the timestamp of the run
            # that produced it, or stays NULL when it is a one-job addition.
            rec.engine_version = "v2"
            rec.is_fallback = is_fallback
            rec.fallback_source = fallback_source_str
        else:
            rec = JobRecommendation(
                applicant_id=applicant_id,
                job_id=job_id,
                score=display,
                score_breakdown=breakdown,
                explanation=explanation,
                explain=explain_compat,
                # SQL NULL keeps this ad-hoc row out of max(computed_at), so it cannot
                # start a paid cooldown; `None` would let the column default fire and
                # stamp "now". A full generation replaces the row with one carrying
                # the run timestamp.
                computed_at=null(),
                engine_version="v2",
                is_fallback=is_fallback,
                fallback_source=fallback_source_str,
            )
            db.add(rec)

        db.commit()
        db.refresh(rec)
        logger.info(
            f"Dynamically generated and cached recommendation "
            f"for applicant_id={applicant_id}, job_id={job_id}"
        )
        return rec
    except Exception as e:
        logger.error(
            f"Failed to ensure recommendation for applicant_id={applicant_id}, "
            f"job_id={job_id}: {e}",
            exc_info=True,
        )
        db.rollback()
        return None
