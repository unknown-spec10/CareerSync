"""Shared facade for student recommendations: one pipeline, three purposes.

Pipeline: retrieval (TF-IDF candidates) -> ranking (heavy scorers over the
retrieved ~100) -> reranking (business rules, explanations, persistence).

Purposes (same pipeline, different rerank weights — no forks):
  jobs       — default weights for StudentDashboard and JobsPage.
  skill_gaps — emphasizes missing-skill signals for LearningPathPage and
               SkillGapModal; each entry carries missing_skills + gap_signal.
  digest     — lightweight top 5 (cached/offline explanations only).

Every backend consumer (routers/recommendations.py, embedding_tasks.py,
routers/resume.py, routers/applications.py, seed scripts) goes through
get_recommendations(). The 24-hour cooldown stays enforced in the router.
"""

from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session, joinedload

from ..db import Employer, Job, SessionLocal
from .persistence import fetch_interview_score
from .presentation import (
    MAX_PERSISTED_RECOMMENDATIONS,
    MORE_MATCHES_DEFAULT_LIMIT,
    PRESENT_PURPOSES,
    split_present,
)
from .presentation import MORE_MATCHES_MAX_LIMIT as MORE_MATCHES_MAX_LIMIT
from .presentation import PRESENT_TOP_N_BY_PURPOSE as PRESENT_TOP_N_BY_PURPOSE
from .presentation import present_top_n as present_top_n
from .ranking import compute_ranked_for_applicant
from .reranking import (
    TOP_N_EXPLANATIONS,
    attach_explanations,
    persist_recommendations,
    rerank_scored,
)

# Presentation-cut contract (response shape only — ranking is untouched): the
# constants and the split live in the leaf `presentation` module so the API
# router can serve a GET without importing this module's ranking pipeline. They
# are re-exported here because this facade is the documented import site.


def get_recommendations(
    applicant_id: int,
    db: Session,
    purpose: str = "jobs",
    more_offset: int = 0,
    more_limit: int = MORE_MATCHES_DEFAULT_LIMIT,
) -> dict[str, Any]:
    """Compute/refresh, persist (jobs only), and return recommendations."""
    if purpose not in PRESENT_PURPOSES:
        raise ValueError(f"Unknown recommendation purpose: {purpose!r}")
    # `browse` is a present-size-only purpose: same rerank weights as `jobs`
    # (ranking logic untouched), wider top slice for JobsPage browsing.
    rerank_purpose = "jobs" if purpose == "browse" else purpose

    # One interview-domain read per run, shared by ranking and reranking. The
    # scoring stage embeds missing vectors on demand (and persists them), so the
    # old post-ranking `ensure_applicant_embeddings` call only repeated work.
    interview_score = fetch_interview_score(db, applicant_id)
    applicant, ranked = compute_ranked_for_applicant(
        applicant_id, db, interview_score=interview_score
    )
    if applicant is None:
        return _response(split_present([], purpose, more_offset, more_limit), purpose)
    if not ranked:
        return _response(split_present([], purpose, more_offset, more_limit), purpose)

    reranked = rerank_scored(
        applicant, ranked, db, purpose=rerank_purpose, interview_score=interview_score
    )
    # Bound what this run stores and serves: the top `MAX_PERSISTED_RECOMMENDATIONS`
    # by rerank order. Everything a client can page to today is below the cap.
    reranked = reranked[:MAX_PERSISTED_RECOMMENDATIONS]
    lightweight = purpose == "digest"
    reranked = attach_explanations(
        applicant,
        reranked,
        db,
        top_n=TOP_N_EXPLANATIONS,
        lightweight=lightweight,
    )
    # Persistence is the jobs run's job. `browse` shares the jobs rerank weights
    # but is still a read: persisting it would rewrite the applicant's rows and
    # reset the 24-hour cooldown clock. Gate on the caller's purpose, not the
    # rerank purpose (which deliberately maps browse -> jobs).
    if purpose == "jobs":
        persist_recommendations(applicant, reranked, db)

    return _present(applicant_id, db, reranked, purpose, more_offset, more_limit)


def _shape_entry(
    entry: dict, employers: dict[int, Employer | None], purpose: str
) -> dict[str, Any]:
    """Shape one reranked entry into the API response contract (fields unchanged)."""
    job = entry["job"]
    employer = employers.get(job.id)
    rec: dict[str, Any] = {
        "id": job.id,
        "job_id": job.id,
        "title": job.title,
        "company": employer.company_name if employer else "Unknown",
        "location": f"{job.location_city or ''}, {job.location_state or ''}".strip(", "),
        "work_type": job.work_type,
        "description": job.description,
        "min_experience_years": job.min_experience_years,
        "required_skills": job.required_skills,
        "match_score": float(entry["score"]),
        "score": float(entry["score"]),
        "match_breakdown": entry["breakdown"],
        "score_breakdown": entry["breakdown"],
        "explanation": entry.get("explanation"),
        "recommendation_reason": entry.get("explanation") or "Good overall profile fit",
    }
    if purpose == "skill_gaps":
        rec["missing_skills"] = entry.get("missing_skills", [])
        rec["gap_signal"] = entry.get("gap_signal", 0.0)
    return rec


def _response(split: dict[str, Any], purpose: str) -> dict[str, Any]:
    """The one recommendation response shape: top slice + paged remainder + counts.

    The ranked list is never repeated under a second key — that duplicated the
    whole payload (52% of the bytes at 50 rows).
    """
    return {
        "recommended": split["recommended"],
        "more_matches": split["more_matches"],
        "total": split["total"],
        "recommended_count": split["recommended_count"],
        "more_total": split["more_total"],
        "more_offset": split["more_offset"],
        "more_limit": split["more_limit"],
        "purpose": purpose,
    }


def _present(
    applicant_id: int,
    db: Session,
    reranked: list[dict],
    purpose: str,
    more_offset: int = 0,
    more_limit: int = MORE_MATCHES_DEFAULT_LIMIT,
) -> dict[str, Any]:
    """Shape reranked entries into the API response contract.

    The full shaped list is split into `recommended` (top slice) + paged
    `more_matches`; callers page the remainder rather than receiving it twice.
    """
    job_ids = [e["job"].id for e in reranked]
    employers: dict[int, Employer | None] = {}
    if job_ids:
        jobs = db.scalars(
            select(Job).options(joinedload(Job.employer)).where(Job.id.in_(job_ids))
        ).all()
        employers = {j.id: getattr(j, "employer", None) for j in jobs}

    shaped = [_shape_entry(entry, employers, purpose) for entry in reranked]
    return _response(split_present(shaped, purpose, more_offset, more_limit), purpose)


def request_recommendations_async(
    applicant_id: int,
    purpose: str = "jobs",
    more_offset: int = 0,
    more_limit: int = MORE_MATCHES_DEFAULT_LIMIT,
) -> dict[str, Any]:
    """Background-task entry point: opens its own session (never a request db)."""
    db = SessionLocal()
    try:
        return get_recommendations(
            applicant_id, db, purpose=purpose, more_offset=more_offset, more_limit=more_limit
        )
    finally:
        db.close()


class RecommendationFacade:
    """Object-style wrapper around the shared facade (drop-in replacement)."""

    def __init__(self, db: Session):
        self.db = db

    def get_recommendations(
        self,
        applicant_id: int,
        purpose: str = "jobs",
        more_offset: int = 0,
        more_limit: int = MORE_MATCHES_DEFAULT_LIMIT,
    ) -> dict[str, Any]:
        return get_recommendations(
            applicant_id, self.db, purpose=purpose, more_offset=more_offset, more_limit=more_limit
        )


# Backwards-compatible alias: RecommendationService(db).get_recommendations(id)
# now runs the staged pipeline through this facade.
class RecommendationService(RecommendationFacade):
    """Legacy name kept so existing imports keep working unchanged."""
