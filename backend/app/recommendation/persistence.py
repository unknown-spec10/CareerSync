"""Persistence-side helpers for the recommendation pipeline.

Two routines used to live in `ranking.py` (stage 2, scoring) but are not
scoring at all:

  * `fetch_interview_score` reads the interview domain's `InterviewSession`
    table — a cross-domain read that belongs at the boundary, not inside the
    scorer stage.
  * `retry_null_explanations` is a **write** routine (it mutates
    `score_breakdown`, retries explanation generation a bounded number of
    times and commits). Stage 3 (`reranking.persist_recommendations`) used to
    call it through `ranking`, which made the write path depend on the
    scoring path.

Both live here, and callers import them from here: `ranking` reads
`fetch_interview_score`; `reranking` reads both. This module imports neither
`ranking` nor `reranking`, which keeps the dependency graph one-directional:
stages -> persistence.
"""
import logging
from typing import Optional

from sqlalchemy.orm import Session

from ..db import Applicant, InterviewSession, Job, JobRecommendation
from .explainer import generate_explanation

# A recommendation row that failed to get an explanation this many times
# stops being retried; rewriting the row (a fresh generation) resets it.
MAX_EXPLANATION_ATTEMPTS = 3

logger = logging.getLogger(__name__)


def fetch_interview_score(db: Session, applicant_id: int) -> Optional[float]:
    """Latest completed interview score normalized to 0.0 - 1.0, or None."""
    latest = (
        db.query(InterviewSession)
        .filter(
            InterviewSession.applicant_id == applicant_id,
            InterviewSession.status == "completed",
        )
        .order_by(InterviewSession.completed_at.desc())
        .first()
    )
    if latest and latest.overall_score is not None:
        return float(latest.overall_score) / 100.0
    return None


def retry_null_explanations(applicant_id: int, db: Session, limit: int = 10) -> None:
    """Fetch and retry explanation generation for cached recommendations that failed both LLM backends."""
    null_recs = (
        db.query(JobRecommendation)
        .join(Job)
        .filter(
            JobRecommendation.applicant_id == applicant_id,
            JobRecommendation.explanation.is_(None),
            JobRecommendation.engine_version == "v2",
        )
        .order_by(JobRecommendation.score.desc())
        .limit(limit)
        .all()
    )

    if not null_recs:
        return

    logger.info(f"Retrying {len(null_recs)} null explanations for applicant_id={applicant_id}...")
    applicant = db.query(Applicant).filter(Applicant.id == applicant_id).first()
    if not applicant:
        return

    # Backfill only explanation fields: computed_at must keep the generation
    # timestamp written by persist_recommendations so one call leaves exactly
    # one generation (a bump here fragments the run into two computed_at
    # batches ~1s apart).
    for rec in null_recs:
        # Bound the retries: rows that keep failing would otherwise re-buy a
        # call on every single recommendation generation, forever.
        breakdown = dict(rec.score_breakdown or {})
        attempts = int(breakdown.get("explanation_attempts") or 0)
        if attempts >= MAX_EXPLANATION_ATTEMPTS:
            continue
        breakdown["explanation_attempts"] = attempts + 1
        rec.score_breakdown = breakdown
        try:
            explanation, explanation_source = generate_explanation(
                applicant, rec.job, breakdown, db=db
            )
            if explanation:
                rec.explanation = explanation
                if rec.score_breakdown:
                    rec.score_breakdown["explanation_source"] = explanation_source
                is_fallback = explanation_source == "offline_fallback"
                rec.is_fallback = is_fallback
                rec.fallback_source = "explainer" if is_fallback else None
                rec.explain = {
                    "reasons": [explanation],
                    "summary": explanation,
                    "key_strengths": [],
                    "improvement_areas": [],
                    "employer_reasons": rec.explain.get("employer_reasons") if rec.explain else None,
                    "employer_gaps": rec.explain.get("employer_gaps") if rec.explain else None,
                }
        except Exception as e:
            logger.error(f"Failed to compute retry explanation for job_id={rec.job_id}: {e}")

    try:
        db.commit()
    except Exception as e:
        logger.error(f"Failed to commit retried explanations: {e}")
        db.rollback()
