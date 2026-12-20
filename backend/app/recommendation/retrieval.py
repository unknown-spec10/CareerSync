"""Stage 1 — candidate generation over ALL active jobs.

Pure offline retrieval: SQL hard filters (existing active_job_criteria plus
lenient location / experience fit) then TF-IDF skill overlap only.
No embeddings, no network calls. Output is a ranked list of ~100 job IDs
with their TF-IDF scores, consumed by ranking.py.
"""

import logging

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..core.time import utcnow
from ..db import Applicant, Job, active_job_criteria
from ..resume import profile_view
from .scorers.tfidf_scorer import TfidfScorer

logger = logging.getLogger(__name__)

RETRIEVAL_TOP_K = 100

# Hard-filter tolerances (deliberately lenient so recall stays high;
# ranking decides the final order, retrieval only drops obvious mismatches).
_EXPERIENCE_TOLERANCE_YEARS = 2.0

_tfidf_scorer_cache = None
_tfidf_scorer_jobs_hash = None


def get_tfidf_scorer(
    db: Session,
    active_jobs: list | None = None,
    *,
    include_job: Job | None = None,
) -> TfidfScorer:
    """Lazy-initialize and cache the TF-IDF scorer module.

    When ``active_jobs`` is omitted, cache freshness is checked with a
    lightweight ``(Job.id, Job.updated_at)`` query and only the columns
    needed by ``TfidfScorer.build_corpus`` are fetched on a cache miss.
    """
    global _tfidf_scorer_cache, _tfidf_scorer_jobs_hash

    if active_jobs is not None:
        jobs_hash = hash(tuple(sorted((j.id, getattr(j, "updated_at", None)) for j in active_jobs)))
        if _tfidf_scorer_cache is None or _tfidf_scorer_jobs_hash != jobs_hash:
            logger.info("Initializing/Rebuilding TF-IDF Scorer corpus cache...")
            scorer = TfidfScorer()
            scorer.build_corpus(active_jobs)
            _tfidf_scorer_cache = scorer
            _tfidf_scorer_jobs_hash = jobs_hash
        return _tfidf_scorer_cache

    now = utcnow()
    freshness_rows = list(
        db.execute(select(Job.id, Job.updated_at).where(*active_job_criteria(now))).all()
    )
    active_ids = {row[0] for row in freshness_rows}
    extra_job = (
        include_job if include_job is not None and include_job.id not in active_ids else None
    )
    if extra_job is not None:
        freshness_rows.append((extra_job.id, getattr(extra_job, "updated_at", None)))

    jobs_hash = hash(tuple(sorted((row[0], row[1]) for row in freshness_rows)))

    if _tfidf_scorer_cache is None or _tfidf_scorer_jobs_hash != jobs_hash:
        logger.info("Initializing/Rebuilding TF-IDF Scorer corpus cache...")
        corpus_rows = list(
            db.execute(
                select(
                    Job.id,
                    Job.title,
                    Job.description,
                    Job.required_skills,
                    Job.optional_skills,
                ).where(*active_job_criteria(now))
            ).all()
        )
        if extra_job is not None and extra_job.id not in {row.id for row in corpus_rows}:
            corpus_rows.append(extra_job)
        scorer = TfidfScorer()
        scorer.build_corpus(corpus_rows)
        _tfidf_scorer_cache = scorer
        _tfidf_scorer_jobs_hash = jobs_hash

    return _tfidf_scorer_cache


def passes_hard_filters(profile: dict, job: Job) -> bool:
    """Lenient location, work-type, and experience gate.

    Evaluates explicit job preferences (``experience_tiers``, ``work_types``,
    and every entry in ``preferred_locations``) when saved, and falls back to
    the legacy single-location / experience-years checks when no preferences
    are configured.
    """
    # Experience gate: explicit experience tiers take precedence when the job
    # carries a known tier; otherwise fall back to the years tolerance band.
    pref_tiers = [
        str(tier).strip().lower() for tier in (profile.get("experience_tiers") or []) if tier
    ]
    job_tier = str(getattr(job, "experience_tier", "") or "").strip().lower()
    if pref_tiers and job_tier and job_tier != "unknown":
        if job_tier not in pref_tiers:
            return False
    else:
        min_exp = float(getattr(job, "min_experience_years", 0.0) or 0.0)
        applicant_years = float(profile.get("effective_experience_years") or 0.0)
        if min_exp > applicant_years + _EXPERIENCE_TOLERANCE_YEARS:
            return False

    # Work-type gate
    work_type = str(getattr(job, "work_type", "") or "").strip().lower()
    pref_work_types = [str(wt).strip().lower() for wt in (profile.get("work_types") or []) if wt]
    if pref_work_types and work_type and work_type not in pref_work_types:
        return False

    # Location gate
    if work_type == "remote":
        return True

    pref_locs = [
        str(loc).strip().lower()
        for loc in (profile.get("preferred_locations") or [])
        if str(loc).strip()
    ]
    if pref_locs:
        locations_to_check = pref_locs
    else:
        applicant_loc = profile.get("location")
        if not applicant_loc:
            return True
        locations_to_check = [str(applicant_loc).strip().lower()]

    job_city = str(getattr(job, "location_city", "") or "").strip().lower()
    job_state = str(getattr(job, "location_state", "") or "").strip().lower()
    for loc_lower in locations_to_check:
        if job_city and job_city in loc_lower:
            return True
        if job_state and job_state in loc_lower:
            return True

    if work_type == "hybrid" and not pref_locs:
        return True
    # Strict mismatch only when the job names a concrete place.
    if job_city or job_state:
        return False
    return True


def retrieve_candidate_jobs(
    applicant: Applicant,
    active_jobs: list,
    db: Session | None = None,
    top_k: int = RETRIEVAL_TOP_K,
) -> list[tuple[Job, float]]:
    """Rank active jobs by TF-IDF skill overlap after hard-filter gating.

    Returns up to top_k (job, tfidf_score) pairs sorted by score descending.
    Jobs failing the hard filters are only used to top up when the filtered
    set is smaller than top_k, preserving recall.
    """
    if not active_jobs:
        return []

    profile = profile_view.summary_fields(applicant)
    scorer = get_tfidf_scorer(db, active_jobs) if db is not None else _build_scorer(active_jobs)

    scores = scorer.score_many(profile["skills"], [job.id for job in active_jobs])
    scored_all = list(zip(active_jobs, scores))
    scored_all.sort(key=lambda x: x[1], reverse=True)

    passing = [pair for pair in scored_all if passes_hard_filters(profile, pair[0])]
    if len(passing) >= min(top_k, len(scored_all)):
        return passing[:top_k]

    # Top up with the best of the filtered-out jobs so recall stays high.
    passing_ids = {job.id for job, _ in passing}
    topped_up = list(passing)
    for pair in scored_all:
        if len(topped_up) >= top_k:
            break
        if pair[0].id not in passing_ids:
            topped_up.append(pair)
    return topped_up


def _build_scorer(active_jobs: list) -> TfidfScorer:
    """Build an uncached TF-IDF scorer (used when no DB session is available)."""
    scorer = TfidfScorer()
    scorer.build_corpus(active_jobs)
    return scorer


# Re-exported for ranking convenience (single import site for structured fits).
__all__ = [
    "RETRIEVAL_TOP_K",
    "get_tfidf_scorer",
    "passes_hard_filters",
    "retrieve_candidate_jobs",
]
