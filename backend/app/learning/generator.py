"""
Learning Path Generator Service — Skill Gap Refactoring
Integrates YouTube Data API v3 and the configured chat provider (via llm_router) to discover and rank quality video tutorials
and structure personalized study plans, projects, and practice problems in an interactive roadmap.

P1-10 split: the discovery clients (LeetCode, YouTube, cache, heuristics) live in
:mod:`app.learning.discovery`; prompt text and JSON repair live in
:mod:`app.learning.prompts`. This module keeps the orchestration
(:func:`generate_learning_path`) and its credit-charge step.
"""
# pyright: reportAttributeAccessIssue=false
import datetime
import logging
from typing import List, Dict, Any, Optional

from sqlalchemy.exc import IntegrityError

# ``settings`` is patched as ``gen_mod.settings`` (YOUTUBE_DATA_API_KEY) by
# tests/test_interview_scale.py. The same object is what discovery's
# ``get_youtube_keys`` reads, so this binding is only that patch target.
from ..config import settings, CREDIT_CONFIG  # noqa: F401
from ..core.credit_service import CreditService, commit_credits
from ..db import Applicant, InterviewSession, LearningPath, SystemConfiguration
from ..interview.service import get_weak_skills, get_missing_concepts_summary
from .discovery import (
    YouTubeQuotaExhausted,
    _YOUTUBE_MEMORY_CACHE,
    fetch_leetcode_problems_for_skills,
    fetch_video_stats,
    filter_and_rank_videos,
    get_youtube_keys,
    load_youtube_cache as _discovery_load_youtube_cache,
    save_youtube_cache as _discovery_save_youtube_cache,
    search_youtube,
)
from .prompts import build_learning_path_json, generate_search_queries
from ..core.time import utcnow

logger = logging.getLogger(__name__)


class CreditChargeFailed(RuntimeError):
    """Raised when a generated learning path could not be charged for.

    The path is removed before this is raised, so the caller sees a failed request rather
    than a delivered artefact that cost nothing. The route maps it to 402.
    """

# Provider client helper removed in favor of llm_router


# ---------------------------------------------------------------------------
# Single-key adapters (historical names/signatures)
#
# These stay on this module rather than in :mod:`discovery` so the historical
# monkeypatch seams keep steering the pipeline: tests patch
# ``app.learning.generator.search_youtube`` / ``...fetch_video_stats`` and
# ``...search_youtube_with_rotation`` / ``...fetch_video_stats_with_rotation``,
# and the orchestrator must resolve those names here at call time.
# ---------------------------------------------------------------------------

def search_youtube_with_rotation(
    query: str,
    keys: Optional[List[str]] = None,
    max_results: int = 5,
) -> List[Dict[str, Any]]:
    """Search YouTube with the single configured key.

    Historical name/signature kept for backward compatibility; with a single
    key there is no rotation. Raises YouTubeQuotaExhausted when the key is
    over quota; other failures return [].
    """
    keys = keys if keys is not None else get_youtube_keys()
    key = keys[0] if keys else None
    if not key:
        return []
    return search_youtube(query, key, max_results=max_results)


def fetch_video_stats_with_rotation(
    video_ids: List[str],
    keys: Optional[List[str]] = None,
) -> Dict[str, Dict[str, Any]]:
    """Batched video stats with the single configured key (no rotation)."""
    keys = keys if keys is not None else get_youtube_keys()
    key = keys[0] if keys else None
    if not key:
        return {}
    return fetch_video_stats(video_ids, key)


# ---------------------------------------------------------------------------
# Cache adapters — bind this module's ``_YOUTUBE_MEMORY_CACHE``
#
# The cache itself and its SystemConfiguration persistence live in
# :mod:`discovery`. Binding the dict through these wrappers keeps the historical
# test isolation working: ``monkeypatch.setattr(app.learning.generator,
# "_YOUTUBE_MEMORY_CACHE", {})`` (tests/test_interview_scale.py) must isolate
# the in-memory cache the orchestrator actually uses.
# ---------------------------------------------------------------------------

def load_youtube_cache(db, query: str) -> Optional[List[Dict[str, Any]]]:
    """Return cached search results for (skill, query) when fresh, else None."""
    return _discovery_load_youtube_cache(db, query, memory_cache=_YOUTUBE_MEMORY_CACHE)


def save_youtube_cache(db, query: str, videos: List[Dict[str, Any]]) -> None:
    """Persist search results for (skill, query); never raises."""
    _discovery_save_youtube_cache(db, query, videos, memory_cache=_YOUTUBE_MEMORY_CACHE)


def _charge_for_path(db, applicant: Applicant, path_row: LearningPath, cost: int,
                     session_id: str) -> None:
    """Charge credits for a persisted learning path, or remove it and fail.

    The path is written before the charge so the charge can reference its id. If the charge
    fails, delivering the artefact would be free work, so the row is removed and
    ``CreditChargeFailed`` is raised — the caller answers 402 and the user can retry.
    """
    try:
        # One owner for the spend leg of "persist, then charge, then compensate on failure".
        CreditService(db).charge_for_success(
            applicant.id,
            "learning_path_generation",
            cost,
            reference_id=path_row.id,
            description=f"Learning path from session {session_id[:8]}",
        )
    except Exception as e:
        logger.error(
            "Credit deduction failed for learning path %s; removing it: %s",
            path_row.id,
            e,
            exc_info=True,
        )
        try:
            db.delete(path_row)
            db.commit()
        except Exception:
            db.rollback()
            logger.exception(
                "Could not remove learning path %s after a failed charge", path_row.id
            )
        raise CreditChargeFailed(
            "Could not charge credits for this learning path. Please try again."
        ) from e


def _path_payload(path_row: LearningPath, *, already_exists: bool,
                  source: Optional[str] = None) -> Dict[str, Any]:
    """Serialise a persisted learning path for the generator's callers.

    ``source`` is only present on a freshly generated path, matching the response
    shape the route returned before this helper existed.
    """
    payload: Dict[str, Any] = {
        "id": path_row.id,
        "path_id": path_row.id,
        "already_exists": already_exists,
        "skill_gaps": path_row.skill_gaps,
        "recommended_courses": path_row.recommended_courses,
        "recommended_projects": path_row.recommended_projects,
        "practice_problems": path_row.practice_problems,
        "topics_outline": path_row.topics_outline,
        "priority_skills": path_row.priority_skills,
        "status": path_row.status,
        "progress_percentage": path_row.progress_percentage,
        "path": {
            "id": path_row.id,
            "applicant_id": path_row.applicant_id,
            "skill_gaps": path_row.skill_gaps,
            "recommended_courses": path_row.recommended_courses,
            "recommended_projects": path_row.recommended_projects,
            "practice_problems": path_row.practice_problems,
            "topics_outline": path_row.topics_outline,
            "priority_skills": path_row.priority_skills,
            "status": path_row.status,
            "progress_percentage": path_row.progress_percentage,
        },
    }
    if source is not None:
        payload["source"] = source
    return payload


def _existing_path_for_session(db, applicant_id: int, session_id: str) -> Optional[LearningPath]:
    """Return the interviewer path already generated for this session, if any.

    ``learning_paths.source_session_id`` is the idempotency key — a unique index
    backs it, so at most one request can win the insert race for a session.
    """
    return db.query(LearningPath).filter(
        LearningPath.applicant_id == applicant_id,
        LearningPath.generated_from == "interview",
        LearningPath.source_session_id == str(session_id),
    ).first()


def generate_learning_path(session_id: str, db) -> Dict[str, Any]:
    """
    Orchestration controller for Learning Path Generation pipeline.
    """
    # 1. Load InterviewSession
    session: Optional[InterviewSession] = db.query(InterviewSession).filter_by(id=session_id).first()
    if not session:
        raise ValueError("Interview session not found.")
        
    if session.status != "completed":
        raise ValueError("Interview session is not completed yet.")
        
    applicant = db.query(Applicant).filter_by(id=session.applicant_id).first()
    if not applicant:
        raise ValueError("Applicant profile not found.")
        
    # 2. Check credit eligibility
    credit_service = CreditService(db)
    eligible, msg, ctx = credit_service.check_eligibility(applicant.id, "learning_path_generation")
    # Eligibility may have staged writes (account/stats creation, a due refill,
    # counter resets). The service only flushes; the caller commits here, before the
    # ineligible return, preserving the old service-side commit.
    commit_credits(db, context=f"learning path eligibility for applicant {applicant.id}")
    if not eligible:
        raise ValueError(msg)
        
    # 3. Session-Specific Idempotency check:
    # `learning_paths.source_session_id` is the key (and carries a unique index), so
    # this is an indexed lookup rather than a scan of `skill_gaps` JSON. A concurrent
    # request that loses the insert race is answered by the IntegrityError branch below.
    existing_path = _existing_path_for_session(db, applicant.id, session_id)
    if existing_path is not None:
        logger.info("Found cached learning path matching session_id %s, returning directly.", session_id)
        return _path_payload(existing_path, already_exists=True)

    # 4. Enforce 2-generations-per-day daily limit
    limit_cutoff = utcnow() - datetime.timedelta(hours=24)
    daily_gen_count = db.query(LearningPath).filter(
        LearningPath.applicant_id == applicant.id,
        LearningPath.created_at >= limit_cutoff
    ).count()

    config_limit = db.query(SystemConfiguration).filter_by(key="learning_path_daily_limit").first()
    daily_limit = int(config_limit.value) if config_limit else 2

    if daily_gen_count >= daily_limit:
        raise ValueError(f"Daily limit reached. You can only generate up to {daily_limit} learning paths per day.")

    # Resolve variables & settings
    weak_skills = get_weak_skills(session_id, db)
    if not weak_skills:
        weak_skills = ["Software Engineering Core"]
        
    missing_concepts = get_missing_concepts_summary(session_id, db) or "Syntax and architecture gaps"
    
    # Target role and seniority come from the parsed record through its one accessor —
    # `normalized` has no target_role/total_experience keys, so reading them directly made
    # every path "junior" / "Software Developer" (see app/resume/profile_view.py).
    from ..resume.profile_view import experience_level as _experience_level
    from ..resume.profile_view import target_role as _target_role

    parsed_record = applicant.parsed_record
    target_role = _target_role(parsed_record) or "Software Developer"
    experience_level = _experience_level(parsed_record)

    groq_client = None
    youtube_keys = get_youtube_keys()

    filtered_videos_by_skill = {}

    if youtube_keys:
        try:
            # 5. Core execution steps
            # Phase A: Query Generation
            queries = generate_search_queries(
                weak_skills=weak_skills,
                missing_concepts=missing_concepts,
                target_role=target_role,
                experience_level=experience_level,
                groq_client=groq_client
            )

            # Phase B: YouTube Video Search (cached per query; quota-exhausted uses template fallback)
            all_videos_list = []
            videos_by_skill = {}
            for q_obj in queries:
                skill = q_obj.get("skill")
                query = q_obj.get("query")
                if not skill or not query:
                    continue
                videos = load_youtube_cache(db, query)
                if videos is None:
                    try:
                        videos = search_youtube_with_rotation(query, youtube_keys, max_results=5)
                    except YouTubeQuotaExhausted:
                        logger.warning(
                            "YouTube quota exhausted for query '%s'; using template fallback.", query
                        )
                        videos = []
                    if videos:
                        save_youtube_cache(db, query, videos)
                if videos:
                    # tag skill within video objects
                    for v in videos:
                        v["skill"] = skill
                    videos_by_skill[skill] = videos
                    all_videos_list.extend(videos)

            # Phase C: Fetch Stats & Parse ISO-8601 Durations
            v_ids = [v["video_id"] for v in all_videos_list]
            try:
                stats_map = fetch_video_stats_with_rotation(v_ids, youtube_keys) if v_ids else {}
            except YouTubeQuotaExhausted:
                logger.warning("YouTube quota exhausted fetching video stats; using template fallback.")
                stats_map = {}

            # Phase D: Pythonic Quality Score Heuristics Filter
            for skill, v_list in videos_by_skill.items():
                ranked = filter_and_rank_videos(v_list, stats_map)
                if ranked:
                    filtered_videos_by_skill[skill] = ranked

        except Exception as api_err:
            logger.error("Error executing YouTube discovery pipeline: %s. Falling back to LLM structure.", api_err)
            filtered_videos_by_skill = {}
    else:
        logger.warning("YOUTUBE_DATA_API_KEY is not configured. Skipping YouTube statistics fetching.")

    # Phase E: Structural path generation via chat provider
    # Fetch real LeetCode problems
    real_problems = fetch_leetcode_problems_for_skills(weak_skills, experience_level)

    learning_path_payload = build_learning_path_json(
        weak_skills=weak_skills,
        filtered_videos_by_skill=filtered_videos_by_skill,
        target_role=target_role,
        experience_level=experience_level,
        missing_concepts=missing_concepts,
        groq_client=groq_client
    )

    # Inject real valid LeetCode problems
    if real_problems:
        learning_path_payload["practice_problems"] = real_problems

    # Label the video provenance: live YouTube results vs the quota-exhausted
    # LLM-template fallback (audit §4.3).
    if filtered_videos_by_skill:
        learning_path_payload.setdefault("source", "youtube")
    else:
        learning_path_payload.setdefault("source", "llm_generated")

    # Inject the session ID into the skill gaps JSON as an idempotency cache key
    skill_gaps_cache = learning_path_payload.get("skill_gaps", {})
    if isinstance(skill_gaps_cache, dict):
        skill_gaps_cache["session_id"] = session_id
    learning_path_payload["skill_gaps"] = skill_gaps_cache

    # 6. Persist learning path
    # Extract courses (video objects from roadmap_stages)
    courses = []
    for stage in learning_path_payload.get("roadmap_stages", []):
        if "video" in stage and stage["video"]:
            courses.append(stage["video"])

    new_lp = LearningPath(
        applicant_id=applicant.id,
        generated_from="interview",
        source_session_id=str(session_id),
        skill_gaps=learning_path_payload.get("skill_gaps"),
        recommended_courses=courses,
        recommended_projects=learning_path_payload.get("recommended_projects"),
        practice_problems=learning_path_payload.get("practice_problems"),
        topics_outline=learning_path_payload.get("roadmap_stages"),
        priority_skills=learning_path_payload.get("priority_skills"),
        status="active",
        progress_percentage=0.0
    )
    
    db.add(new_lp)
    try:
        db.commit()
    except IntegrityError:
        # Two requests can pass the idempotency read together. The unique index on
        # source_session_id lets exactly one insert win; the loser returns the winner's
        # path instead of charging a second time. Any other IntegrityError is re-raised.
        db.rollback()
        existing_path = _existing_path_for_session(db, applicant.id, session_id)
        if existing_path is None:
            raise
        logger.info(
            "Learning path for session %s was created by a concurrent request (id=%d); "
            "returning it without charging again.",
            session_id,
            existing_path.id,
        )
        return _path_payload(existing_path, already_exists=True)
    db.refresh(new_lp)

    # 7. Deduct credits
    config_cost = db.query(SystemConfiguration).filter_by(key="learning_path_generation_cost").first()
    cost = int(config_cost.value) if config_cost else CREDIT_CONFIG.get('LEARNING_PATH_GENERATION_COST', 10)

    _charge_for_path(db, applicant, new_lp, cost, session_id)

    logger.info("Successfully persisted new LearningPath record (id=%d)", new_lp.id)
    return _path_payload(
        new_lp,
        already_exists=False,
        source=learning_path_payload.get("source", "llm_generated"),
    )
