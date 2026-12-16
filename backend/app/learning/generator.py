"""
Learning Path Generator Service — Diagnose → Retrieve → Assemble → Hydrate.

Pipeline (two LLM calls on the happy path):

1. **Diagnose** — a compact digest of the whole interview debrief goes to
   ``diagnose_objectives``; out come 3–4 concrete objectives with YouTube
   queries and LeetCode hints. ``skill_gaps`` is computed deterministically
   in Python from the rubric scores — never model output.
2. **Retrieve** — primary YouTube queries run concurrently (backup query
   only for objectives with <3 floor survivors), one batched stats call per
   round, survivors scored; the local LeetCode catalog yields a P1..P8 pool.
3. **Assemble** — ``assemble_curriculum`` picks resources by ref over the
   candidate cards, so matching is semantic. ``video_ref: null`` is allowed.
4. **Hydrate & validate** — refs resolve against the retrieval maps (an
   unknown ref fails), programmes are checked for coverage/duplicates/URLs,
   and one bounded repair retry with the exact error is allowed before
   aborting unpaid.

The money plumbing is unchanged: session idempotency on
``source_session_id`` first, read transaction committed before network I/O,
persist-then-charge with delete compensation.

P1-10 split: the discovery clients (LeetCode, YouTube, cache, heuristics) live in
:mod:`app.learning.discovery`; prompt text and JSON repair live in
:mod:`app.learning.prompts`. This module keeps the orchestration
(:func:`generate_learning_path`) and its credit-charge step.
"""

# pyright: reportAttributeAccessIssue=false
import datetime
import hashlib
import logging
import re
import threading
import time
import weakref
from concurrent.futures import ThreadPoolExecutor, as_completed
from concurrent.futures import TimeoutError as FuturesTimeout
from typing import Any

from pydantic import ValidationError
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError

# ``settings`` is the shared config object discovery's ``get_youtube_keys``
# reads (YOUTUBE_DATA_API_KEY); tests patch it as ``gen_mod.settings``.
from ..config import CREDIT_CONFIG, settings  # noqa: F401
from ..core.credit_service import CreditService, commit_credits
from ..core.role_taxonomy import DEFAULT_ROLE, resolve_role
from ..core.time import utcnow
from ..db import (
    Applicant,
    CreditAccount,
    CreditTransaction,
    Job,
    LearningPath,
    LiveDebrief,
    LiveProblem,
    LiveSession,
    SystemConfiguration,
)
from ..db.helpers import active_job_criteria
from ..live_interview.adapters import debrief_objective_digest, debrief_skill_gaps
from ..schemas import RoadmapStage
from .discovery import (
    _YOUTUBE_MEMORY_CACHE,
    YouTubeQuotaExhausted,
    fetch_leetcode_candidates,
    fetch_video_stats,
    get_youtube_keys,
    rank_candidate_videos,
    search_youtube,
)
from .discovery import load_youtube_cache as _discovery_load_youtube_cache
from .discovery import save_youtube_cache as _discovery_save_youtube_cache
from .discovery import save_youtube_quota_exhausted as _discovery_save_youtube_quota_exhausted
from .paths import build_default_title, is_deleted, restore
from .prompts import (
    assemble_curriculum,
    deterministic_goal_objectives,
    diagnose_goal_objectives,
    diagnose_objectives,
)

logger = logging.getLogger(__name__)


class CreditChargeFailed(RuntimeError):
    """Raised when a generated learning path could not be charged for.

    The path is removed before this is raised, so the caller sees a failed request rather
    than a delivered artefact that cost nothing. The route maps it to 402.
    """


class InvalidGeneratedPath(ValueError):
    """The provider returned JSON that is not a usable learning path.

    Raised before the row is persisted and before any credit is spent. The router maps
    it to 422 with a safe public message; the provider's raw text is never echoed.
    """


class PathPurgedError(ValueError):
    """A session's paid path was hard-deleted, so its spend is not an idempotent hit.

    Regenerating here would deliver a new artefact paid for by a stale ledger key, so
    the caller is asked to start a new interview instead. The router maps this to 409.
    """


_INVALID_PATH_MESSAGE = (
    "The learning path could not be generated from the provider's response. Please try again."
)
_PURGED_PATH_MESSAGE = "This interview's learning path was removed. Please start a new interview."


# The daily-limit COUNT is advisory (two requests can read the same count). SQLite has
# no per-applicant reservation row without a migration, so generation is serialised
# in-process per applicant — the same shape the recommendation refresh uses — and the
# count is re-checked inside the lock. One demo instance is a correctness constraint.
_GENERATION_LOCKS: "weakref.WeakValueDictionary[int, threading.Lock]" = (
    weakref.WeakValueDictionary()
)
_GENERATION_LOCKS_GUARD = threading.Lock()


def _generation_lock(applicant_id: int) -> threading.Lock:
    """Return the process-wide generation lock for one applicant.

    Weak values keep the map from pinning one lock per applicant forever: a lock stays
    alive while its holder or a waiter references it.
    """
    with _GENERATION_LOCKS_GUARD:
        lock = _GENERATION_LOCKS.get(applicant_id)
        if lock is None:
            lock = threading.Lock()
            _GENERATION_LOCKS[applicant_id] = lock
        return lock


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
    keys: list[str] | None = None,
    max_results: int = 5,
    timeout: float = 10.0,
) -> list[dict[str, Any]]:
    """Search YouTube with the single configured key.

    Historical name/signature kept for backward compatibility; with a single
    key there is no rotation. Raises YouTubeQuotaExhausted when the key is
    over quota; other failures return [].
    """
    keys = keys if keys is not None else get_youtube_keys()
    key = keys[0] if keys else None
    if not key:
        return []
    return search_youtube(query, key, max_results=max_results, timeout=timeout)


def fetch_video_stats_with_rotation(
    video_ids: list[str],
    keys: list[str] | None = None,
) -> dict[str, dict[str, Any]]:
    """Batched video stats with the single configured key (no rotation)."""
    keys = keys if keys is not None else get_youtube_keys()
    key = keys[0] if keys else None
    if not key:
        return {}
    return fetch_video_stats(video_ids, key)


# Discovery budget. The searches are I/O-bound; four at a time keeps a burst of weak
# skills from serialising ten-second timeouts, and one deadline bounds the whole
# phase regardless of how many queries the planner produced.
YOUTUBE_SEARCH_WORKERS = 4
YOUTUBE_SEARCH_DEADLINE_SECONDS = 6.0
YOUTUBE_SEARCH_MAX_RESULTS = 8


def _search_youtube_concurrently(
    pending: list[tuple[str, str]],
    youtube_keys: list[str],
) -> dict[str, tuple[list[dict[str, Any]], bool]]:
    """Run pending searches in a small pool under one global deadline.

    Returns ``{query: (videos, quota_exhausted)}``.

    Workers receive a query string and return a result; they never touch the
    database. A SQLAlchemy ``Session`` is a single-thread object, so all cache reads
    and writes stay on the request thread in the caller. On deadline expiry the
    remaining futures are abandoned (``shutdown(wait=False)``) and each in-flight
    HTTP call carries the same bound, so no worker outlives the request by more than
    one timeout.
    """
    results: dict[str, tuple[list[dict[str, Any]], bool]] = {}
    if not pending or not youtube_keys:
        return results

    deadline = time.monotonic() + YOUTUBE_SEARCH_DEADLINE_SECONDS
    pool = ThreadPoolExecutor(max_workers=YOUTUBE_SEARCH_WORKERS)
    try:
        future_to_query = {
            pool.submit(
                search_youtube_with_rotation,
                query,
                youtube_keys,
                YOUTUBE_SEARCH_MAX_RESULTS,
                YOUTUBE_SEARCH_DEADLINE_SECONDS,
            ): query
            for _skill, query in pending
        }
        try:
            for future in as_completed(
                future_to_query,
                timeout=max(0.0, deadline - time.monotonic()),
            ):
                query = future_to_query[future]
                try:
                    results[query] = (future.result(), False)
                except YouTubeQuotaExhausted:
                    results[query] = ([], True)
                except Exception as e:
                    logger.warning("YouTube search failed for query '%s': %s", query, e)
                    results[query] = ([], False)
        except FuturesTimeout:
            logger.warning(
                "YouTube discovery hit the %.1fs deadline; keeping the results gathered so far.",
                YOUTUBE_SEARCH_DEADLINE_SECONDS,
            )
    finally:
        pool.shutdown(wait=False, cancel_futures=True)
    return results


# ---------------------------------------------------------------------------
# Cache adapters — bind this module's ``_YOUTUBE_MEMORY_CACHE``
#
# The cache itself and its SystemConfiguration persistence live in
# :mod:`discovery`. Binding the dict through these wrappers keeps the historical
# test isolation working: ``monkeypatch.setattr(app.learning.generator,
# "_YOUTUBE_MEMORY_CACHE", {})`` (tests/test_interview_scale.py) must isolate
# the in-memory cache the orchestrator actually uses.
# ---------------------------------------------------------------------------


def load_youtube_cache(db, query: str) -> list[dict[str, Any]] | None:
    """Return cached search results for (skill, query) when fresh, else None."""
    return _discovery_load_youtube_cache(db, query, memory_cache=_YOUTUBE_MEMORY_CACHE)


def save_youtube_cache(db, query: str, videos: list[dict[str, Any]]) -> None:
    """Persist search results for (skill, query); never raises."""
    _discovery_save_youtube_cache(db, query, videos, memory_cache=_YOUTUBE_MEMORY_CACHE)


def save_youtube_quota_exhausted(db, query: str) -> None:
    """Remember an exhausted key for this query (60-minute negative cache); never raises."""
    _discovery_save_youtube_quota_exhausted(db, query, memory_cache=_YOUTUBE_MEMORY_CACHE)


def _charge_for_path(
    db, applicant_id: int, path_row: LearningPath, cost: int, session_id: str
) -> None:
    """Charge credits for a persisted learning path, or remove it and fail.

    The path is written before the charge so the charge can reference its id. If the charge
    fails, delivering the artefact would be free work, so the row is removed and
    ``CreditChargeFailed`` is raised — the caller answers 402 and the user can retry.

    ``applicant_id`` is the integer FK captured before the commit expired the ORM
    instance. Passing the row itself would trigger a fresh SELECT before a network call.
    An ``Applicant`` row is still accepted for older direct callers of this helper.
    """
    owner_id = applicant_id if isinstance(applicant_id, int) else applicant_id.id
    # A stale spend for the same key can only belong to a path that was hard-deleted
    # (a purge). Never let it make this new row a free artefact: spend_credits would
    # otherwise return the old transaction without debiting anything.
    prior_spend = _existing_spend_for_session(db, owner_id, session_id)
    if prior_spend is not None and prior_spend.reference_id != path_row.id:
        logger.error(
            "Session %s was already charged for path %s, which no longer exists; "
            "removing the replacement path %s instead of charging twice.",
            session_id,
            prior_spend.reference_id,
            path_row.id,
        )
        try:
            db.delete(path_row)
            db.commit()
        except Exception:
            db.rollback()
        raise PathPurgedError(_PURGED_PATH_MESSAGE)

    try:
        # One owner for the spend leg of "persist, then charge, then compensate on failure".
        CreditService(db).charge_for_success(
            owner_id,
            "learning_path_generation",
            cost,
            reference_id=path_row.id,
            description=f"Learning path from session {session_id[:8]}",
            # The source-session unique index is the primary idempotency guard; this
            # key is the ledger-level backstop. It is only safe after the two checks
            # above have established that the paid row still exists.
            idempotency_key=f"learning_path:{session_id}",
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
            logger.exception("Could not remove learning path %s after a failed charge", path_row.id)
        raise CreditChargeFailed(
            "Could not charge credits for this learning path. Please try again."
        ) from e


def _path_payload(
    path_row: LearningPath,
    *,
    already_exists: bool,
    source: str | None = None,
    generation_source: str | None = None,
) -> dict[str, Any]:
    """Serialise a persisted learning path for the generator's callers.

    ``source`` is only present on a freshly generated path, matching the response
    shape the route returned before this helper existed. ``generation_source`` comes
    from the builder for new paths and from the row for cached ones, so the POST can
    expose the same provenance the GET serves.
    """
    payload: dict[str, Any] = {
        "id": path_row.id,
        "path_id": path_row.id,
        "title": path_row.title
        or build_default_title(path_row.priority_skills, path_row.skill_gaps, path_id=path_row.id),
        "already_exists": already_exists,
        "generation_source": generation_source
        or getattr(path_row, "generation_source", "llm_generated"),
        "skill_gaps": path_row.skill_gaps,
        "recommended_courses": path_row.recommended_courses,
        "recommended_projects": path_row.recommended_projects,
        "practice_problems": path_row.practice_problems,
        "topics_outline": path_row.topics_outline,
        "priority_skills": path_row.priority_skills,
        "status": path_row.status,
        "progress_percentage": path_row.progress_percentage,
        "completed_items": list(path_row.completed_items or []),
        "is_deleted": bool(path_row.is_deleted),
        "deleted_at": path_row.deleted_at,
        "path": {
            "id": path_row.id,
            "applicant_id": path_row.applicant_id,
            "title": path_row.title
            or build_default_title(
                path_row.priority_skills, path_row.skill_gaps, path_id=path_row.id
            ),
            "skill_gaps": path_row.skill_gaps,
            "recommended_courses": path_row.recommended_courses,
            "recommended_projects": path_row.recommended_projects,
            "practice_problems": path_row.practice_problems,
            "topics_outline": path_row.topics_outline,
            "priority_skills": path_row.priority_skills,
            "status": path_row.status,
            "progress_percentage": path_row.progress_percentage,
            "completed_items": list(path_row.completed_items or []),
            "is_deleted": bool(path_row.is_deleted),
            "deleted_at": path_row.deleted_at,
        },
    }
    if source is not None:
        payload["source"] = source
    return payload


def _existing_path_for_session(db, applicant_id: int, session_id: str) -> LearningPath | None:
    """Return the interviewer path already generated for this session, if any.

    ``learning_paths.source_session_id`` is the idempotency key — a unique index
    backs it, so at most one request can win the insert race for a session. A
    soft-deleted row still answers this lookup (the key does not lapse when a student
    trashes the path); the caller owns what to do with that state.
    """
    return db.scalars(
        select(LearningPath).where(
            LearningPath.applicant_id == applicant_id,
            LearningPath.generated_from == "interview",
            LearningPath.source_session_id == str(session_id),
        )
    ).first()


def _existing_spend_for_session(db, applicant_id: int, session_id: str) -> CreditTransaction | None:
    """The ledger row behind this session's idempotency key, if one was ever charged."""
    return _existing_spend_for_key(db, applicant_id, f"learning_path:{session_id}")


def _existing_spend_for_key(
    db, applicant_id: int, idempotency_key: str
) -> CreditTransaction | None:
    """The ledger row behind an idempotency key, if one was ever charged."""
    return db.scalars(
        select(CreditTransaction)
        .join(CreditAccount, CreditAccount.id == CreditTransaction.account_id)
        .where(
            CreditAccount.applicant_id == applicant_id,
            CreditTransaction.idempotency_key == idempotency_key,
        )
        .limit(1)
    ).first()


def _existing_path_for_job(db, applicant_id: int, job_id: int) -> LearningPath | None:
    """Return the job-linked learning path already generated for this applicant/job, if any."""
    return db.scalars(
        select(LearningPath)
        .where(
            LearningPath.applicant_id == applicant_id,
            LearningPath.generated_from == "job",
            LearningPath.job_id == job_id,
        )
        .order_by(LearningPath.id.desc())
        .limit(1)
    ).first()


def _skill_matches(candidate_skills: list[str], required_skill: str) -> bool:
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


def _compute_missing_job_skills(job: Job, applicant: Applicant) -> list[str]:
    """Compute up to 5 missing required skills for ``job`` against ``applicant``'s profile."""
    from ..resume.profile_view import skills as _profile_skills

    candidate_skills = _profile_skills(applicant.parsed_record)
    missing: list[str] = []
    seen: set[str] = set()
    for raw in job.required_skills or []:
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
        if not _skill_matches(candidate_skills, name):
            missing.append(name)
        if len(missing) >= 5:
            break
    return missing


def _check_eligibility_and_daily_limit(db, applicant_id: int) -> None:
    """Enforce credit eligibility and 24-hour generation cap before external calls."""
    credit_service = CreditService(db)
    eligible, msg, _ctx = credit_service.check_eligibility(applicant_id, "learning_path_generation")
    commit_credits(db, context=f"learning path eligibility for applicant {applicant_id}")
    if not eligible:
        raise ValueError(msg)

    limit_cutoff = utcnow() - datetime.timedelta(hours=24)
    daily_gen_count = (
        db.scalar(
            select(func.count())
            .select_from(LearningPath)
            .where(
                LearningPath.applicant_id == applicant_id,
                LearningPath.created_at >= limit_cutoff,
            )
        )
        or 0
    )

    config_limit = db.scalars(
        select(SystemConfiguration)
        .where(SystemConfiguration.key == "learning_path_daily_limit")
        .limit(1)
    ).first()
    daily_limit = int(config_limit.value) if config_limit else 2

    if daily_gen_count >= daily_limit:
        raise ValueError(
            f"Daily limit reached. You can only generate up to {daily_limit} learning paths per day."
        )


def _learning_path_cost(db) -> int:
    config_cost = db.scalars(
        select(SystemConfiguration)
        .where(SystemConfiguration.key == "learning_path_generation_cost")
        .limit(1)
    ).first()
    return (
        int(config_cost.value)
        if config_cost
        else CREDIT_CONFIG.get("LEARNING_PATH_GENERATION_COST", 10)
    )


def _charge_for_standalone_path(
    db,
    applicant_id: int,
    path_row: LearningPath,
    cost: int,
    *,
    idempotency_key: str,
    description: str,
) -> None:
    """Charge credits for a persisted standalone path, removing the row on failure."""
    try:
        CreditService(db).charge_for_success(
            applicant_id,
            "learning_path_generation",
            cost,
            reference_id=path_row.id,
            description=description,
            idempotency_key=idempotency_key,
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
            logger.exception("Could not remove learning path %s after a failed charge", path_row.id)
        raise CreditChargeFailed(
            "Could not charge credits for this learning path. Please try again."
        ) from e


def _run_curriculum_pipeline(
    db,
    *,
    objectives: list[dict[str, Any]],
    target_role: str,
    experience_level: str,
    skill_gaps: dict[str, Any],
    exclude_problems: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Run Stage 2–4: YouTube retrieval, LeetCode selection, grounded assembly + repair."""
    seen_objective_ids: set[str] = set()
    for position, objective in enumerate(objectives, start=1):
        objective_id = str(objective.get("id") or "").strip()
        if not objective_id or objective_id in seen_objective_ids:
            objective_id = f"O{position}"
            suffix = 1
            while objective_id in seen_objective_ids:
                suffix += 1
                objective_id = f"O{position}_{suffix}"
        objective["id"] = objective_id
        seen_objective_ids.add(objective_id)

    youtube_keys = get_youtube_keys()
    video_cards: list[dict[str, Any]] = []
    video_by_ref: dict[str, dict[str, Any]] = {}
    if youtube_keys:
        try:
            video_cards, video_by_ref = _retrieve_video_candidates(
                objectives,
                db,
                youtube_keys,
            )
        except Exception as api_err:
            logger.error(
                "Error executing YouTube discovery pipeline: %s. Continuing without videos.",
                api_err,
            )
            video_cards, video_by_ref = [], {}
    else:
        logger.warning(
            "YOUTUBE_DATA_API_KEY is not configured. Skipping YouTube statistics fetching."
        )

    db.commit()
    problem_candidates = fetch_leetcode_candidates(
        objectives,
        experience_level,
        exclude_problems=exclude_problems or [],
    )
    problem_by_ref = {
        f"P{index + 1}": candidate for index, candidate in enumerate(problem_candidates)
    }
    problem_cards = [
        {
            "ref": ref,
            "objective_id": candidate.get("objective_id"),
            "title": candidate.get("title"),
            "difficulty": candidate.get("difficulty"),
            "tags": candidate.get("tags") or [],
        }
        for ref, candidate in problem_by_ref.items()
    ]

    def _assemble_and_hydrate(repair_feedback=None):
        raw_payload = assemble_curriculum(
            objectives=objectives,
            video_candidates=video_cards,
            problem_candidates=problem_cards,
            target_role=target_role,
            experience_level=experience_level,
            repair_feedback=repair_feedback,
        )
        return _hydrate_and_validate(
            raw_payload,
            objectives=objectives,
            video_by_ref=video_by_ref,
            problem_by_ref=problem_by_ref,
            skill_gaps=skill_gaps,
        )

    try:
        return _assemble_and_hydrate()
    except _AssemblyValidationError as first_error:
        logger.warning(
            "Learning path assembly failed validation (%s); attempting one repair.",
            first_error,
        )
        try:
            return _assemble_and_hydrate(repair_feedback=str(first_error))
        except _AssemblyValidationError as second_error:
            logger.warning(
                "Learning path repair also failed validation (%s); aborting.", second_error
            )
            raise InvalidGeneratedPath(_INVALID_PATH_MESSAGE) from second_error


class _AssemblyValidationError(ValueError):
    """The assembly reply parsed but failed hydration/quality validation.

    The message is specific enough to feed back verbatim as repair feedback
    for the one bounded retry. It never reaches the client: a second failure
    is re-raised as the generic :class:`InvalidGeneratedPath`.
    """


_URL_RE = re.compile(r"https?://|www\.", re.IGNORECASE)

# Candidate-pool bounds handed to the assembly call as V*/P* cards.
_MAX_VIDEO_CANDIDATES = 12
_MAX_VIDEOS_PER_OBJECTIVE = 4
_VIDEO_BACKUP_MIN_SURVIVORS = 3


def _objective_queries(objective: dict[str, Any]) -> list[str]:
    """[primary, backup] YouTube queries for one objective, defensively read."""
    raw = objective.get("youtube_queries")
    queries: list[str] = []
    if isinstance(raw, dict):
        raw = [raw.get("primary"), raw.get("backup")]
    if isinstance(raw, str):
        raw = [raw]
    if isinstance(raw, list):
        for entry in raw:
            query = str(entry or "").strip()
            if query and query not in queries:
                queries.append(query)
    title = str(objective.get("title") or "").strip()[:80]
    if not queries and title:
        queries.append(f"{title} tutorial")
    if len(queries) == 1 and title:
        backup = f"{title} explained"
        queries.append(backup if backup != queries[0] else f"{queries[0]} for beginners")
    return queries


def _search_queries_with_cache(
    db,
    pairs: list[tuple[str, str]],
    youtube_keys: list[str],
) -> dict[str, list[dict[str, Any]]]:
    """Run searches for ``(objective_id, query)`` pairs through the cache.

    Cache reads/writes stay on the request thread (a SQLAlchemy Session is
    single-threaded); only the HTTP calls run concurrently, each round under
    the one global deadline. Returns ``{query: [video copies]}`` — copies, so
    annotating a result can never pollute the cached dicts. A negative
    (quota) cache entry reads back as ``[]`` and is not re-searched.
    """
    by_query: dict[str, list[dict[str, Any]]] = {}
    pending: list[tuple[str, str]] = []
    seen_queries = set()
    for objective_id, query in pairs:
        if not query or query in seen_queries:
            continue
        seen_queries.add(query)
        videos = load_youtube_cache(db, query)
        # The cache lookup is a read and auto-begins a transaction; end it
        # before any HTTP call runs inside an open transaction.
        db.commit()
        if videos is None:
            pending.append((objective_id, query))
        elif videos:
            by_query[query] = [dict(v) for v in videos if isinstance(v, dict)]

    search_results = _search_youtube_concurrently(pending, youtube_keys)
    for _objective_id, query in pending:
        videos, quota_exhausted = search_results.get(query, ([], False))
        if quota_exhausted:
            logger.warning(
                "YouTube quota exhausted for query '%s'; no video will be attached.",
                query,
            )
            save_youtube_quota_exhausted(db, query)
        elif videos:
            save_youtube_cache(db, query, videos)
        if videos:
            by_query[query] = [dict(v) for v in videos if isinstance(v, dict)]
    return by_query


def _fetch_stats_map(
    db,
    video_ids: list[str],
    youtube_keys: list[str],
) -> dict[str, dict[str, Any]]:
    """One batched stats call for *new* ids; never inside an open transaction."""
    fresh = [vid for vid in dict.fromkeys(video_ids) if vid]
    if not fresh:
        return {}
    db.commit()
    try:
        return fetch_video_stats_with_rotation(fresh, youtube_keys) or {}
    except YouTubeQuotaExhausted:
        logger.warning("YouTube quota exhausted fetching video stats; no videos will be attached.")
        return {}


def _retrieve_video_candidates(
    objectives: list[dict[str, Any]],
    db,
    youtube_keys: list[str],
) -> tuple[list[dict[str, Any]], dict[str, dict[str, Any]]]:
    """Build the V1.. card pool: primary searches, scored, backup on demand.

    The backup query for an objective fires only when fewer than three
    videos survive the sanity floor/scoring for it. Stats are fetched in one
    batched call per round (new ids only in the backup round). Selection is
    round-robin by rank across objectives, deduplicated globally, capped at
    four per objective and twelve overall.
    """
    raw_by_objective: dict[str, list[dict[str, Any]]] = {
        str(obj.get("id")): [] for obj in objectives
    }
    primary_pairs = [
        (str(obj.get("id")), _objective_queries(obj)[0])
        for obj in objectives
        if _objective_queries(obj)
    ]
    primary_results = _search_queries_with_cache(db, primary_pairs, youtube_keys)
    for obj in objectives:
        queries = _objective_queries(obj)
        if queries:
            raw_by_objective[str(obj.get("id"))].extend(primary_results.get(queries[0], []))

    stats_map = _fetch_stats_map(
        db,
        [v.get("video_id") for videos in raw_by_objective.values() for v in videos],
        youtube_keys,
    )
    ranked_by_objective = {
        oid: rank_candidate_videos(videos, stats_map) for oid, videos in raw_by_objective.items()
    }

    needy = [
        obj
        for obj in objectives
        if len(ranked_by_objective.get(str(obj.get("id")), [])) < _VIDEO_BACKUP_MIN_SURVIVORS
        and len(_objective_queries(obj)) > 1
    ]
    if needy:
        backup_pairs = [(str(obj.get("id")), _objective_queries(obj)[1]) for obj in needy]
        backup_results = _search_queries_with_cache(db, backup_pairs, youtube_keys)
        new_ids: list[Any] = []
        for obj in needy:
            oid = str(obj.get("id"))
            known = {str(v.get("video_id")) for v in raw_by_objective[oid]}
            for video in backup_results.get(_objective_queries(obj)[1], []):
                if str(video.get("video_id")) not in known:
                    raw_by_objective[oid].append(video)
                    known.add(str(video.get("video_id")))
                    new_ids.append(video.get("video_id"))
        stats_map.update(_fetch_stats_map(db, new_ids, youtube_keys))
        for obj in needy:
            oid = str(obj.get("id"))
            ranked_by_objective[oid] = rank_candidate_videos(
                raw_by_objective[oid],
                stats_map,
            )

    video_by_ref: dict[str, dict[str, Any]] = {}
    cards: list[dict[str, Any]] = []
    used_ids = set()
    for rank in range(_MAX_VIDEOS_PER_OBJECTIVE):
        for obj in objectives:
            if len(cards) >= _MAX_VIDEO_CANDIDATES:
                break
            ranked = ranked_by_objective.get(str(obj.get("id")), [])
            if rank >= len(ranked):
                continue
            video = ranked[rank]
            video_id = str(video.get("video_id"))
            if video_id in used_ids:
                continue
            used_ids.add(video_id)
            ref = f"V{len(cards) + 1}"
            enriched = {
                "video_id": video_id,
                "title": video.get("title"),
                "channel_title": video.get("channel_title") or video.get("channel") or "",
                "thumbnail_url": video.get("thumbnail_url") or video.get("thumbnail") or "",
                "url": video.get("url") or f"https://www.youtube.com/watch?v={video_id}",
                "duration_minutes": video.get("duration_minutes", 0),
                "view_count": video.get("view_count", 0),
                "published_at": video.get("published_at"),
                "description": str(video.get("description") or "")[:300],
            }
            video_by_ref[ref] = enriched
            cards.append(
                {
                    "ref": ref,
                    "objective_id": obj.get("id"),
                    "title": enriched["title"],
                    "channel_title": enriched["channel_title"],
                    "duration_minutes": enriched["duration_minutes"],
                    "description": enriched["description"][:150],
                }
            )
        if len(cards) >= _MAX_VIDEO_CANDIDATES:
            break
    return cards, video_by_ref


def _hydrate_and_validate(
    raw_payload: Any,
    *,
    objectives: list[dict[str, Any]],
    video_by_ref: dict[str, dict[str, Any]],
    problem_by_ref: dict[str, dict[str, Any]],
    skill_gaps: dict[str, Any],
) -> dict[str, Any]:
    """Hydrate V*/P* refs from the retrieval maps and validate quality.

    Any ref not in its map fails immediately — hallucinated resources are
    impossible by construction. Quality rules beyond shape: every stage maps
    to a diagnosed objective and every objective is covered, no video/problem
    is reused across stages, every selected problem carries a non-empty
    ``practice_focus``, projects carry no URLs, and (when candidates were
    available) at least two grounded resources are attached. Raises
    :class:`_AssemblyValidationError` with a repair-ready message.
    """
    if not isinstance(raw_payload, dict):
        raise _AssemblyValidationError(
            f"the reply must be a JSON object, got {type(raw_payload).__name__}"
        )
    stages_raw = raw_payload.get("roadmap_stages")
    if not isinstance(stages_raw, list) or not stages_raw:
        raise _AssemblyValidationError("roadmap_stages must be a non-empty array of stages")

    objective_by_id = {str(obj.get("id")): obj for obj in objectives}
    stages: list[dict[str, Any]] = []
    courses: list[dict[str, Any]] = []
    practice_problems: list[dict[str, Any]] = []
    used_video_refs: set = set()
    used_problem_refs: set = set()
    covered_objectives: set = set()
    grounded = 0

    for index, stage in enumerate(stages_raw):
        where = f"roadmap_stages[{index}]"
        if not isinstance(stage, dict):
            raise _AssemblyValidationError(f"{where} must be an object")
        objective_ref = str(stage.get("objective_ref") or "").strip()
        objective = objective_by_id.get(objective_ref)
        if objective is None:
            raise _AssemblyValidationError(
                f"{where}.objective_ref {objective_ref!r} is not a diagnosed objective "
                f"(valid: {', '.join(sorted(objective_by_id))})"
            )
        covered_objectives.add(objective_ref)

        action = str(stage.get("action") or "").strip()
        if not action:
            raise _AssemblyValidationError(f"{where}.action is required and must be non-empty")
        for field in ("week", "title", "skill_focus", "why_recommended", "what_it_achieves"):
            if stage.get(field) is not None and not isinstance(stage[field], (str, int)):
                raise _AssemblyValidationError(f"{where}.{field} must be a string")

        hydrated: dict[str, Any] = {
            "week": stage.get("week") if stage.get("week") is not None else f"Week {index + 1}",
            "objective_ref": objective_ref,
            # Short heading for the stage card; older payloads and the template
            # fallback fall back to the diagnosed objective's own title so the
            # UI never renders a sentence where a label belongs.
            "title": str(stage.get("title") or objective.get("title") or "").strip(),
            "skill_focus": str(stage.get("skill_focus") or objective.get("title") or "").strip(),
            "action": action,
            "why_recommended": str(stage.get("why_recommended") or "").strip(),
            "what_it_achieves": str(stage.get("what_it_achieves") or "").strip(),
        }

        video_ref = stage.get("video_ref")
        if video_ref is not None and str(video_ref).strip():
            video_ref = str(video_ref).strip()
            if video_ref not in video_by_ref:
                if not video_by_ref:
                    raise _AssemblyValidationError(
                        f"{where}.video_ref {video_ref!r} cannot be used: the video candidate "
                        "list is empty, so video_ref must be null for every stage"
                    )
                raise _AssemblyValidationError(
                    f"{where}.video_ref {video_ref!r} is not a retrieved video candidate "
                    f"(valid: {', '.join(sorted(video_by_ref))}); use a V-ref from "
                    "the candidates or null"
                )
            if video_ref in used_video_refs:
                raise _AssemblyValidationError(
                    f"video_ref {video_ref!r} is used by more than one stage; each video may appear once"
                )
            used_video_refs.add(video_ref)
            hydrated["video"] = dict(video_by_ref[video_ref])
            courses.append(dict(video_by_ref[video_ref]))
            grounded += 1

        problems_raw = stage.get("problems")
        if problems_raw is None:
            problems_raw = []
        if not isinstance(problems_raw, list):
            raise _AssemblyValidationError(
                f'{where}.problems must be an array of {{"problem_ref": ..., "practice_focus": ...}}'
            )
        hydrated_problems: list[dict[str, Any]] = []
        problem_refs: list[str] = []
        for p_index, entry in enumerate(problems_raw):
            p_where = f"{where}.problems[{p_index}]"
            if not isinstance(entry, dict):
                raise _AssemblyValidationError(
                    f"{p_where} must be an object with problem_ref and practice_focus"
                )
            problem_ref = str(entry.get("problem_ref") or "").strip()
            if problem_ref not in problem_by_ref:
                if not problem_by_ref:
                    raise _AssemblyValidationError(
                        f"{p_where}.problem_ref {problem_ref!r} cannot be used: the problem "
                        "candidate list is empty, so problems must be [] for every stage"
                    )
                raise _AssemblyValidationError(
                    f"{p_where}.problem_ref {problem_ref!r} is not a retrieved problem candidate "
                    f"(valid: {', '.join(sorted(problem_by_ref))})"
                )
            if problem_ref in used_problem_refs:
                raise _AssemblyValidationError(
                    f"problem_ref {problem_ref!r} is used by more than one stage; each problem may appear once"
                )
            practice_focus = str(entry.get("practice_focus") or "").strip()
            if not practice_focus:
                raise _AssemblyValidationError(
                    f"{p_where}.practice_focus is required for every selected problem"
                )
            used_problem_refs.add(problem_ref)
            candidate = problem_by_ref[problem_ref]
            hydrated_problem = {
                "problem_ref": problem_ref,
                "practice_focus": practice_focus,
                "title": candidate.get("title"),
                "platform": candidate.get("platform", "LeetCode"),
                "difficulty": candidate.get("difficulty"),
                "url": candidate.get("url"),
            }
            hydrated_problems.append(hydrated_problem)
            problem_refs.append(problem_ref)
            practice_problems.append(
                {
                    "title": candidate.get("title"),
                    "platform": candidate.get("platform", "LeetCode"),
                    "difficulty": candidate.get("difficulty"),
                    "url": candidate.get("url"),
                    "practice_focus": practice_focus,
                }
            )
            grounded += 1
        if hydrated_problems:
            hydrated["problem_refs"] = problem_refs
            hydrated["problems"] = hydrated_problems

        try:
            RoadmapStage.model_validate(hydrated)
        except ValidationError as exc:
            raise _AssemblyValidationError(f"{where} failed schema validation: {exc}") from exc
        stages.append(hydrated)

    missing_objectives = [oid for oid in objective_by_id if oid not in covered_objectives]
    if missing_objectives:
        raise _AssemblyValidationError(
            f"no stage covers diagnosed objective(s): {', '.join(sorted(missing_objectives))}; "
            "emit one stage per objective, in order"
        )

    required_grounded = min(2, len(video_by_ref) + len(problem_by_ref))
    if grounded < required_grounded:
        raise _AssemblyValidationError(
            f"only {grounded} grounded resource(s) attached; attach at least "
            f"{required_grounded} candidate videos/problems (more refs or nulls only "
            "where they truly do not fit)"
        )

    projects_raw = raw_payload.get("recommended_projects")
    if not isinstance(projects_raw, list) or not (1 <= len(projects_raw) <= 2):
        raise _AssemblyValidationError(
            "recommended_projects must be an array of 1 to 2 tightly scoped projects"
        )
    projects: list[dict[str, Any]] = []
    for index, project in enumerate(projects_raw):
        where = f"recommended_projects[{index}]"
        if not isinstance(project, dict):
            raise _AssemblyValidationError(f"{where} must be an object")
        title = str(project.get("title") or "").strip()
        description = str(project.get("description") or "").strip()
        if not title or not description:
            raise _AssemblyValidationError(f"{where} requires non-empty title and description")
        skills: list[str] = []
        raw_skills = project.get("skills_practiced")
        if raw_skills is not None:
            if not isinstance(raw_skills, list) or any(not isinstance(s, str) for s in raw_skills):
                raise _AssemblyValidationError(
                    f"{where}.skills_practiced must be an array of strings"
                )
            skills = [s.strip() for s in raw_skills if s.strip()]
        if _URL_RE.search(f"{title} {description} {' '.join(skills)}"):
            raise _AssemblyValidationError(
                f"{where} contains a URL; project descriptions must not contain URLs"
            )
        projects.append(
            {
                "title": title,
                "description": description,
                "skills_practiced": skills,
            }
        )

    return {
        "skill_gaps": skill_gaps,
        "priority_skills": [
            str(obj.get("title") or "").strip()
            for obj in objectives
            if str(obj.get("title") or "").strip()
        ],
        "roadmap_stages": stages,
        "recommended_courses": courses,
        "practice_problems": practice_problems,
        "recommended_projects": projects,
        "source": "youtube" if courses else "llm_generated",
    }


def generate_learning_path(session_id: str, db) -> dict[str, Any]:
    """Orchestration controller; serialised per applicant while it runs."""
    applicant_id = _applicant_id_for_generation(session_id, db)
    with _generation_lock(applicant_id):
        return _generate_learning_path_locked(session_id, db)


def _applicant_id_for_generation(session_id: str, db) -> int:
    """Validate the session before taking the lock; return the integer applicant FK."""
    session = db.scalars(select(LiveSession).where(LiveSession.id == session_id)).first()
    if not session:
        raise ValueError("Interview session not found.")
    if session.status != "ready":
        raise ValueError("Interview session is not completed yet.")
    applicant = db.scalars(select(Applicant).where(Applicant.id == session.applicant_id)).first()
    if not applicant:
        raise ValueError("Applicant profile not found.")
    return applicant.id


def _generate_learning_path_locked(session_id: str, db) -> dict[str, Any]:
    """
    Orchestration controller, called only while holding this applicant's lock.
    """
    # 1. Load the live session (ready = debrief complete; the error strings
    # are the router's status contract and intentionally unchanged).
    session: LiveSession | None = db.scalars(
        select(LiveSession).where(LiveSession.id == session_id)
    ).first()
    if not session:
        raise ValueError("Interview session not found.")

    if session.status != "ready":
        raise ValueError("Interview session is not completed yet.")

    applicant = db.scalars(select(Applicant).where(Applicant.id == session.applicant_id)).first()
    if not applicant:
        raise ValueError("Applicant profile not found.")
    # Capture the integer FK now: the commit below expires ORM instances, and every
    # later use of `applicant.id` would otherwise re-SELECT (opening a transaction)
    # just before a network call.
    applicant_id = applicant.id

    # 2. Session-specific idempotency comes FIRST. This path was paid for when it was
    # generated; handing it back (or restoring it from the trash) is not a new
    # generation, so it must not depend on the current balance or the daily cap.
    # Eligibility used to run first, which answered 402 to a student with 0 credits
    # asking for a path they already owned; the original charge is never repeated.
    # `learning_paths.source_session_id` is the key (and carries a unique index), so
    # this is an indexed lookup rather than a scan of `skill_gaps` JSON. A concurrent
    # request that loses the insert race is answered by the IntegrityError branch below.
    existing_path = _existing_path_for_session(db, applicant_id, session_id)
    if existing_path is not None:
        if is_deleted(existing_path):
            # The detail GET 404s a soft-deleted row, so returning it here answered 200
            # with an id the client immediately failed to open. Filtering it out and
            # inserting a replacement cannot work (the unique index on source_session_id
            # rejects the insert), so the trashed row is restored in place, free, as the
            # same already_exists hit.
            path_id = existing_path.id
            restore(existing_path)
            db.commit()
            db.refresh(existing_path)
            logger.info(
                "Restored trashed learning path %d for session %s instead of returning "
                "a row the detail route 404s.",
                path_id,
                session_id,
            )
        logger.info(
            "Found cached learning path matching session_id %s, returning directly.", session_id
        )
        return _path_payload(existing_path, already_exists=True)

    # The session's idempotency key also guards the spend. A hard purge deletes the
    # path but leaves that spend behind, so the key alone must never prove this request
    # was already paid for: a fresh path would otherwise be delivered for free.
    prior_spend = _existing_spend_for_session(db, applicant_id, session_id)
    if prior_spend is not None:
        prior_path = (
            db.get(LearningPath, prior_spend.reference_id)
            if prior_spend.reference_id is not None
            else None
        )
        # Fail fast, before any LLM/YouTube work: a spend keyed to this session
        # whose artefact is gone (hard purge) — or is not this session's path
        # at all (row-id reuse after a replacement) — can never be charged
        # again, which _charge_for_path would otherwise only discover after a
        # full generation.
        if prior_path is None or prior_path.source_session_id != str(session_id):
            raise PathPurgedError(_PURGED_PATH_MESSAGE)

    # 3. Check credit eligibility for a new generation
    credit_service = CreditService(db)
    eligible, msg, ctx = credit_service.check_eligibility(applicant_id, "learning_path_generation")
    # Eligibility may have staged writes (account/stats creation, a due refill,
    # counter resets). The service only flushes; the caller commits here, before the
    # ineligible return, preserving the old service-side commit.
    commit_credits(db, context=f"learning path eligibility for applicant {applicant_id}")
    if not eligible:
        raise ValueError(msg)

    # 4. Enforce 2-generations-per-day daily limit
    limit_cutoff = utcnow() - datetime.timedelta(hours=24)
    daily_gen_count = (
        db.scalar(
            select(func.count())
            .select_from(LearningPath)
            .where(
                LearningPath.applicant_id == applicant_id,
                LearningPath.created_at >= limit_cutoff,
            )
        )
        or 0
    )

    config_limit = db.scalars(
        select(SystemConfiguration).where(SystemConfiguration.key == "learning_path_daily_limit")
    ).first()
    daily_limit = int(config_limit.value) if config_limit else 2

    if daily_gen_count >= daily_limit:
        raise ValueError(
            f"Daily limit reached. You can only generate up to {daily_limit} learning paths per day."
        )

    # Inputs: the full debrief digest (not rubric labels collapsed in Python),
    # the deterministic skill-gap map, and the problem actually attempted.
    debrief_row = db.get(LiveDebrief, session_id)
    debrief_payload = (debrief_row.payload or {}) if debrief_row else {}
    skill_gaps = debrief_skill_gaps(debrief_payload)
    problem_row = db.get(LiveProblem, session.problem_id) if session.problem_id else None
    problem_attempted = (
        {
            "id": session.problem_id,
            "title": problem_row.title if problem_row else None,
            "difficulty": problem_row.difficulty if problem_row else None,
        }
        if session.problem_id
        else None
    )
    digest = debrief_objective_digest(
        debrief_payload,
        problem_attempted=problem_attempted,
        overall_score=session.overall_score,
    )

    # Target role and seniority come from the parsed record through its one accessor —
    # `normalized` has no target_role/total_experience keys, so reading them directly made
    # every path "junior" / "Software Developer" (see app/resume/profile_view.py).
    from ..resume.profile_view import experience_level as _experience_level
    from ..resume.profile_view import target_role as _target_role

    parsed_record = applicant.parsed_record
    # A role the student actually interviewed for wins over the resume's
    # target role: the path is meant to close the gaps the debrief found in
    # that interview.
    target_role = str(session.role_title or "").strip() or _target_role(parsed_record)
    experience_level = _experience_level(parsed_record)

    # The read phase is over. `check_eligibility`'s writes were committed above and
    # everything since has been a read, so end the auto-begun transaction here: from
    # this point every remaining step is a network call or an LLM call, and holding
    # SQLite's read transaction (and its write lock) for their latency serialises
    # every other request on the single demo instance.
    db.commit()

    # 1. Diagnose concrete objectives (LLM Call #1, deterministic fallback inside).
    objectives = diagnose_objectives(
        digest=digest,
        target_role=target_role,
        experience_level=experience_level,
    )
    if not objectives:
        # A patched/foreign diagnose result must never leave retrieval empty-handed.
        from .prompts import deterministic_objectives

        objectives = deterministic_objectives(digest, experience_level)
    # Retrieval/hydration key everything by objective id; guarantee unique ids
    # even if a diagnose result arrives without them or with duplicates.
    seen_objective_ids = set()
    for position, objective in enumerate(objectives, start=1):
        objective_id = str(objective.get("id") or "").strip()
        if not objective_id or objective_id in seen_objective_ids:
            objective_id = f"O{position}"
            suffix = 1
            while objective_id in seen_objective_ids:
                suffix += 1
                objective_id = f"O{position}_{suffix}"
        objective["id"] = objective_id
        seen_objective_ids.add(objective_id)

    # 2. Retrieve scored candidate pools (pure code; searches concurrent).
    youtube_keys = get_youtube_keys()
    video_cards: list[dict[str, Any]] = []
    video_by_ref: dict[str, dict[str, Any]] = {}
    if youtube_keys:
        try:
            video_cards, video_by_ref = _retrieve_video_candidates(
                objectives,
                db,
                youtube_keys,
            )
        except Exception as api_err:
            # Discovery is best-effort: a failed search round ships a video-less
            # (but still grounded-in-problems) path, never a failed generation.
            logger.error(
                "Error executing YouTube discovery pipeline: %s. Continuing without videos.",
                api_err,
            )
            video_cards, video_by_ref = [], {}
    else:
        logger.warning(
            "YOUTUBE_DATA_API_KEY is not configured. Skipping YouTube statistics fetching."
        )

    # A read may have survived the discovery phase (cache hits, quota saves), so
    # end any transaction before the next (pure-code) retrieval step as well.
    db.commit()
    problem_candidates = fetch_leetcode_candidates(
        objectives,
        experience_level,
        exclude_problems=[problem_attempted] if problem_attempted else [],
    )
    problem_by_ref = {
        f"P{index + 1}": candidate for index, candidate in enumerate(problem_candidates)
    }
    problem_cards = [
        {
            "ref": ref,
            "objective_id": candidate.get("objective_id"),
            "title": candidate.get("title"),
            "difficulty": candidate.get("difficulty"),
            "tags": candidate.get("tags") or [],
        }
        for ref, candidate in problem_by_ref.items()
    ]

    # 3+4. Grounded assembly (LLM Call #2), hydration and quality validation,
    # with exactly one bounded repair retry fed the exact validation error.
    # An unparseable reply raises ProviderOutputUnavailable from the assembly
    # call itself and aborts here — before any write and before any debit.
    # There is no template fallback: paying 10 credits for boilerplate is the
    # bug this gate prevents.
    def _assemble_and_hydrate(repair_feedback=None):
        raw_payload = assemble_curriculum(
            objectives=objectives,
            video_candidates=video_cards,
            problem_candidates=problem_cards,
            target_role=target_role,
            experience_level=experience_level,
            repair_feedback=repair_feedback,
        )
        return _hydrate_and_validate(
            raw_payload,
            objectives=objectives,
            video_by_ref=video_by_ref,
            problem_by_ref=problem_by_ref,
            skill_gaps=skill_gaps,
        )

    try:
        learning_path_payload = _assemble_and_hydrate()
    except _AssemblyValidationError as first_error:
        logger.warning(
            "Learning path assembly failed validation (%s); attempting one repair.",
            first_error,
        )
        try:
            learning_path_payload = _assemble_and_hydrate(repair_feedback=str(first_error))
        except _AssemblyValidationError as second_error:
            logger.warning(
                "Learning path repair also failed validation (%s); aborting.", second_error
            )
            raise InvalidGeneratedPath(_INVALID_PATH_MESSAGE) from second_error

    # Provenance: a successful assembly came from the model; the display-level
    # source label additionally records whether any retrieved video was used.
    generation_source = "llm_generated"
    courses = learning_path_payload["recommended_courses"]

    # 6. Persist learning path. Every course/problem above was hydrated from
    # the retrieval maps — the model only ever supplied V*/P* refs.
    default_title = build_default_title(
        learning_path_payload.get("priority_skills"),
        learning_path_payload.get("skill_gaps"),
    )
    new_lp = LearningPath(
        applicant_id=applicant_id,
        generated_from="interview",
        source_session_id=str(session_id),
        generation_source=generation_source,
        title=default_title,
        skill_gaps=learning_path_payload.get("skill_gaps"),
        recommended_courses=courses,
        recommended_projects=learning_path_payload.get("recommended_projects"),
        practice_problems=learning_path_payload.get("practice_problems"),
        topics_outline=learning_path_payload.get("roadmap_stages"),
        priority_skills=learning_path_payload.get("priority_skills"),
        status="active",
        progress_percentage=0.0,
        completed_items=[],
    )

    db.add(new_lp)
    try:
        db.commit()
    except IntegrityError:
        # Two requests can pass the idempotency read together. The unique index on
        # source_session_id lets exactly one insert win; the loser returns the winner's
        # path instead of charging a second time. Any other IntegrityError is re-raised.
        db.rollback()
        existing_path = _existing_path_for_session(db, applicant_id, session_id)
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
    config_cost = db.scalars(
        select(SystemConfiguration).where(
            SystemConfiguration.key == "learning_path_generation_cost"
        )
    ).first()
    cost = (
        int(config_cost.value)
        if config_cost
        else CREDIT_CONFIG.get("LEARNING_PATH_GENERATION_COST", 10)
    )

    # The commit expired `applicant`; pass the captured integer FK so the charge does
    # not trigger a fresh SELECT before it does its own work.
    _charge_for_path(db, applicant_id, new_lp, cost, session_id)

    logger.info("Successfully persisted new LearningPath record (id=%d)", new_lp.id)
    return _path_payload(
        new_lp,
        already_exists=False,
        source=learning_path_payload.get("source", "llm_generated"),
        generation_source=generation_source,
    )


def generate_standalone_learning_path(
    applicant_id: int,
    db,
    *,
    mode: str,
    target_role: str | None = None,
    experience_level: str | None = None,
    focus_skills: list[str] | None = None,
    job_id: int | None = None,
    request_key: str | None = None,
) -> dict[str, Any]:
    """Generate a standalone (manual or job-linked) learning path, serialised per applicant."""
    with _generation_lock(applicant_id):
        return _generate_standalone_learning_path_locked(
            applicant_id,
            db,
            mode=mode,
            target_role=target_role,
            experience_level=experience_level,
            focus_skills=focus_skills,
            job_id=job_id,
            request_key=request_key,
        )


def _generate_standalone_learning_path_locked(
    applicant_id: int,
    db,
    *,
    mode: str,
    target_role: str | None = None,
    experience_level: str | None = None,
    focus_skills: list[str] | None = None,
    job_id: int | None = None,
    request_key: str | None = None,
) -> dict[str, Any]:
    """Standalone learning path controller, called only while holding this applicant's lock."""
    applicant = db.scalars(select(Applicant).where(Applicant.id == applicant_id).limit(1)).first()
    if not applicant:
        raise ValueError("Applicant profile not found.")

    from ..resume.profile_view import experience_level as _profile_experience_level
    from ..resume.profile_view import target_role as _profile_target_role

    parsed_record = applicant.parsed_record
    resolved_experience_level = (
        experience_level
        if experience_level in ("junior", "mid-level", "senior")
        else _profile_experience_level(parsed_record)
    )

    job: Job | None = None
    path_idempotency_key = ""
    if mode == "job":
        if job_id is None:
            raise ValueError("Job ID is required.")
        job = db.scalars(
            select(Job).where(Job.id == job_id, *active_job_criteria(utcnow())).limit(1)
        ).first()
        if not job:
            raise ValueError("Job not found.")

        # Per-job idempotency comes first: return or restore an existing path for free.
        existing_path = _existing_path_for_job(db, applicant_id, job.id)
        if existing_path is not None:
            if is_deleted(existing_path):
                restore(existing_path)
                db.commit()
                db.refresh(existing_path)
                logger.info(
                    "Restored trashed learning path %d for job %d instead of charging twice.",
                    existing_path.id,
                    job.id,
                )
            return _path_payload(existing_path, already_exists=True)

        path_idempotency_key = f"learning_path:job:{applicant_id}:{job.id}"
        prior_spend = _existing_spend_for_key(db, applicant_id, path_idempotency_key)
        if prior_spend is not None:
            prior_path = (
                db.get(LearningPath, prior_spend.reference_id)
                if prior_spend.reference_id is not None
                else None
            )
            if (
                prior_path is None
                or prior_path.generated_from != "job"
                or prior_path.job_id != job.id
            ):
                raise PathPurgedError(
                    "This job's learning path was removed. Please create a custom learning path instead."
                )

        resolved_skills = _compute_missing_job_skills(job, applicant)
        if not resolved_skills:
            raise ValueError("You already match all required skills for this job.")

        classified_job_role = resolve_role(job.title)
        resolved_role = (
            classified_job_role
            if classified_job_role != DEFAULT_ROLE
            else _profile_target_role(parsed_record)
        )
    elif mode == "manual":
        resolved_skills = [s.strip() for s in (focus_skills or []) if str(s or "").strip()][:5]
        if not resolved_skills:
            raise ValueError("Select at least 1 focus skill (up to 5).")
        resolved_role = (
            resolve_role(target_role)
            if (target_role and target_role.strip())
            else _profile_target_role(parsed_record)
        )
        # Retried/double-submitted manual requests share an idempotency key. Prefer
        # the client-supplied request key; fall back to a canonical digest of the
        # goal so legacy callers still cannot debit twice for the same request.
        if request_key and request_key.strip():
            token = hashlib.sha256(request_key.strip().encode("utf-8")).hexdigest()[:32]
        else:
            canonical = "|".join(
                [
                    resolved_role or "",
                    str(resolved_experience_level or ""),
                    *[skill.casefold() for skill in sorted(resolved_skills)],
                ]
            )
            token = "auto-" + hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:32]
        path_idempotency_key = f"learning_path:manual:{applicant_id}:{token}"
        prior_spend = _existing_spend_for_key(db, applicant_id, path_idempotency_key)
        if prior_spend is not None:
            prior_path = (
                db.get(LearningPath, prior_spend.reference_id)
                if prior_spend.reference_id is not None
                else None
            )
            if (
                prior_path is None
                or prior_path.generated_from != "manual"
                or prior_path.applicant_id != applicant_id
            ):
                raise PathPurgedError(
                    "This learning path was removed. Please start a new generation."
                )
            if is_deleted(prior_path):
                restore(prior_path)
                db.commit()
                db.refresh(prior_path)
            return _path_payload(prior_path, already_exists=True)
    else:
        raise ValueError("Unsupported learning path generation mode.")

    # Enforce credit eligibility and daily limit before external video/LLM calls.
    _check_eligibility_and_daily_limit(db, applicant_id)

    skill_gaps = {skill: "weak" for skill in resolved_skills}
    job_id_value = job.id if job is not None else None
    job_title_value = str(job.title or "").strip() if job is not None else ""

    # End any read transaction before network/LLM I/O.
    db.commit()

    # Stage 1: Goal-oriented objective diagnosis (LLM Call #1 with deterministic fallback).
    objectives = diagnose_goal_objectives(
        focus_skills=resolved_skills,
        target_role=resolved_role,
        experience_level=resolved_experience_level,
        source=mode,
    )
    if not objectives:
        objectives = deterministic_goal_objectives(
            resolved_skills,
            resolved_role,
            resolved_experience_level,
        )

    # Stages 2–4: Video retrieval, LeetCode candidates, grounded assembly + validation.
    learning_path_payload = _run_curriculum_pipeline(
        db,
        objectives=objectives,
        target_role=resolved_role,
        experience_level=resolved_experience_level,
        skill_gaps=skill_gaps,
    )

    generation_source = "llm_generated"
    courses = learning_path_payload["recommended_courses"]
    default_title = (
        f"{job_title_value[:110]} Skill Gap Path"
        if mode == "job" and job_title_value
        else build_default_title(
            resolved_skills,
            learning_path_payload.get("skill_gaps"),
        )
    )

    new_lp = LearningPath(
        applicant_id=applicant_id,
        job_id=job_id_value,
        generated_from=mode,
        source_session_id=None,
        generation_source=generation_source,
        title=default_title,
        skill_gaps=learning_path_payload.get("skill_gaps"),
        recommended_courses=courses,
        recommended_projects=learning_path_payload.get("recommended_projects"),
        practice_problems=learning_path_payload.get("practice_problems"),
        topics_outline=learning_path_payload.get("roadmap_stages"),
        priority_skills=learning_path_payload.get("priority_skills"),
        status="active",
        progress_percentage=0.0,
        completed_items=[],
    )

    db.add(new_lp)
    db.commit()
    db.refresh(new_lp)

    cost = _learning_path_cost(db)
    description = (
        f"Learning path for job #{job_id_value}"
        if mode == "job"
        else f"Custom learning path ({resolved_role})"
    )
    _charge_for_standalone_path(
        db,
        applicant_id,
        new_lp,
        cost,
        idempotency_key=path_idempotency_key,
        description=description,
    )

    logger.info(
        "Successfully persisted standalone LearningPath record (id=%d, mode=%s)",
        new_lp.id,
        mode,
    )
    return _path_payload(
        new_lp,
        already_exists=False,
        source=learning_path_payload.get("source", "llm_generated"),
        generation_source=generation_source,
    )
