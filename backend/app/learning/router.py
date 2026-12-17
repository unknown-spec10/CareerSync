"""Learning paths — HTTP routes.

Promoted out of ``interview/`` into this top-level module. Owns the
``/api/learning-paths`` CRUD router plus the
``POST /api/interview/generate-learning-path/{session_id}`` trigger, which
keeps its original interview-prefixed path so the frontend API contract
(``SkillGapModal``) is unchanged.
"""

import logging
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session as DBSession
from sqlalchemy.orm import load_only
from sqlalchemy.orm.attributes import flag_modified

from ..api_deps import _get_applicant, get_db
from ..auth import require_role
from ..core.credit_service import CreditService
from ..db import Applicant, LearningPath
from ..db.helpers import latest_applicant_for_user
from ..live_interview.common import get_owned_live_session
from ..schemas import (
    LearningPathGenerateRequest,
    LearningPathProgressUpdate,
    LearningPathResponse,
    LearningPathSummary,
    LearningPathTitleUpdate,
)
from .generator import (
    CreditChargeFailed,
    InvalidGeneratedPath,
    PathPurgedError,
    generate_learning_path,
    generate_standalone_learning_path,
)
from .paths import collect_item_keys, compute_progress, is_deleted, restore, soft_delete
from .prompts import ProviderOutputUnavailable

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/learning-paths", tags=["Learning Paths"])

# Trigger stays on the /api/interview prefix (frontend contract), but the
# implementation lives here alongside the rest of the learning-path code.
interview_learning_router = APIRouter(prefix="/api/interview", tags=["Interview v2"])


# ``generate_learning_path`` reports every rejection as a bare ``ValueError`` (its
# error channel). AGENTS.md fixes the HTTP vocabulary, so the route maps the known
# messages onto it and leaves anything unrecognised at 400: a missing row is 404, a
# session that is not finished is a state conflict (409), and a credit or daily-cap
# rejection is an eligibility failure (402). Message prefixes, because the generator
# is owned elsewhere and offers no exception types to key off.
_VALUE_ERROR_STATUSES = (
    ("Interview session not found.", 404),
    ("Applicant profile not found.", 404),
    ("Job not found.", 404),
    ("Interview session is not completed yet.", 409),
    ("Insufficient credits", 402),
    ("Daily usage limit reached", 402),
    ("Daily limit reached", 402),
)


def _value_error_status(message: str) -> int:
    """Map the generator's rejection message to the contract's status code."""
    for prefix, status_code in _VALUE_ERROR_STATUSES:
        if message.startswith(prefix):
            return status_code
    return 400


# ---------------------------------------------------------------------------
# POST /api/interview/generate-learning-path/{session_id}
# ---------------------------------------------------------------------------


@interview_learning_router.post("/generate-learning-path/{session_id}")
def trigger_generate_learning_path(
    session_id: str, db: DBSession = Depends(get_db), current_user=Depends(require_role("student"))
):
    """
    Generate a personalized learning path based on the completed mock interview session.
    Charges 10 credits, enforces daily cap of 2 per user.
    """
    applicant = _get_applicant(current_user, db)
    get_owned_live_session(session_id, applicant, db)

    try:
        path = generate_learning_path(session_id, db)
        response = {
            "path_id": path.get("path_id"),
            "already_exists": path.get("already_exists", False),
        }
        # Pass through the generator's honest provenance. Every real path carries it;
        # tests that stub the generator with the historical two-key payload do not.
        if "generation_source" in path:
            response["generation_source"] = path["generation_source"]
        return response
    except HTTPException:
        raise
    except CreditChargeFailed as e:
        # The path was already removed by the generator; the request failed for money
        # reasons, so answer 402 rather than a generic 400/500.
        raise HTTPException(status_code=402, detail=str(e)) from e
    except InvalidGeneratedPath as e:
        # Aborted before any write or charge. 422 says the provider's structure was
        # unusable without echoing its raw text to the client.
        raise HTTPException(status_code=422, detail=str(e)) from e
    except ProviderOutputUnavailable as e:
        # The structuring call failed or its reply could not be parsed. The detail is
        # our fixed safe message: provider output is never echoed to the client.
        raise HTTPException(status_code=502, detail=str(e)) from e
    except PathPurgedError as e:
        # A hard purge removed the paid row but left its ledger key: regenerating would
        # be free work, so ask for a fresh interview instead.
        raise HTTPException(status_code=409, detail=str(e)) from e
    except ValueError as e:
        message = str(e)
        raise HTTPException(status_code=_value_error_status(message), detail=message) from e
    except Exception as e:
        logger.error("Error generating learning path: %s", e, exc_info=True)
        raise HTTPException(
            status_code=500, detail="Internal server error generating learning path."
        )


def _get_or_create_manual_applicant(current_user, db: DBSession) -> Applicant:
    """Resolve or idempotently provision an Applicant + CreditAccount for manual paths."""
    if not getattr(current_user, "is_active", True):
        raise HTTPException(status_code=403, detail="Account is deactivated")

    applicant = latest_applicant_for_user(db, current_user.id)
    if applicant is not None:
        return applicant

    new_applicant_id = f"app_{uuid4().hex}"
    display_name = (
        getattr(current_user, "name", None) or ""
    ).strip() or f"Applicant {new_applicant_id[:8]}"
    applicant = Applicant(
        user_id=current_user.id,
        applicant_id=new_applicant_id,
        display_name=display_name,
    )
    try:
        db.add(applicant)
        db.flush()
    except IntegrityError:
        db.rollback()
        applicant = latest_applicant_for_user(db, current_user.id)
        if applicant is None:
            raise

    try:
        CreditService(db).get_or_create_account(applicant.id)
        db.commit()
    except IntegrityError:
        db.rollback()
        applicant = latest_applicant_for_user(db, current_user.id)
        if applicant is None:
            raise
    return applicant


def _get_applicant_with_parsed_resume(current_user, db: DBSession) -> Applicant:
    """Resolve an Applicant that has parsed resume data for job-based learning paths."""
    if not getattr(current_user, "is_active", True):
        raise HTTPException(status_code=403, detail="Account is deactivated")

    applicant = latest_applicant_for_user(db, current_user.id, with_parsed=True)
    if applicant is None or applicant.parsed_record is None:
        raise HTTPException(
            status_code=404,
            detail=(
                "Applicant profile not found. Please upload your resume to generate a "
                "job-based learning path."
            ),
        )
    return applicant


@router.post("/generate")
def trigger_standalone_learning_path(
    payload: LearningPathGenerateRequest,
    db: DBSession = Depends(get_db),
    current_user=Depends(require_role("student")),
):
    """Generate a standalone learning path from a custom goal or a job's missing skills.

    Charges 10 credits for new paths and enforces the daily generation cap.
    Repeat requests for the same job return (or restore) the existing path without
    charging a second time.
    """
    mode = "job" if payload.job_id is not None else "manual"
    if mode == "manual":
        cleaned_skills = [s.strip() for s in (payload.focus_skills or []) if str(s or "").strip()]
        if not cleaned_skills:
            raise HTTPException(status_code=400, detail="Select at least 1 focus skill (up to 5).")
        applicant = _get_or_create_manual_applicant(current_user, db)
    else:
        applicant = _get_applicant_with_parsed_resume(current_user, db)

    try:
        path = generate_standalone_learning_path(
            applicant.id,
            db,
            mode=mode,
            target_role=payload.target_role,
            experience_level=payload.experience_level,
            focus_skills=payload.focus_skills,
            job_id=payload.job_id,
            request_key=payload.idempotency_key,
        )
        response = {
            "path_id": path.get("path_id"),
            "already_exists": path.get("already_exists", False),
            "applicant_id": applicant.id,
        }
        if "generation_source" in path:
            response["generation_source"] = path["generation_source"]
        return response
    except HTTPException:
        raise
    except CreditChargeFailed as e:
        raise HTTPException(status_code=402, detail=str(e)) from e
    except InvalidGeneratedPath as e:
        raise HTTPException(status_code=422, detail=str(e)) from e
    except ProviderOutputUnavailable as e:
        raise HTTPException(status_code=502, detail=str(e)) from e
    except PathPurgedError as e:
        raise HTTPException(status_code=409, detail=str(e)) from e
    except ValueError as e:
        message = str(e)
        raise HTTPException(status_code=_value_error_status(message), detail=message) from e
    except Exception as e:
        logger.error("Error generating standalone learning path: %s", e, exc_info=True)
        raise HTTPException(
            status_code=500, detail="Internal server error generating learning path."
        )


@router.get("/{path_id}", response_model=LearningPathResponse)
def get_learning_path_by_id(
    path_id: int, db: DBSession = Depends(get_db), current_user=Depends(require_role("student"))
):
    """
    Retrieve a learning path by ID. Verified against logged-in user.

    A soft-deleted path is gone from the API's point of view: the id 404s until it is
    restored, so the detail page cannot open a row in the trash.
    """
    applicant = _get_applicant(current_user, db)
    path = db.scalars(
        select(LearningPath).where(
            LearningPath.id == path_id,
            LearningPath.applicant_id == applicant.id,
        )
    ).first()
    if not path or is_deleted(path):
        raise HTTPException(status_code=404, detail="Learning path not found.")
    return path


@router.get("/by-session/{session_id}")
def get_learning_path_by_session(
    session_id: str, db: DBSession = Depends(get_db), current_user=Depends(require_role("student"))
):
    """Resolve the active path already generated for a session, if any.

    Read-only probe for the debrief page so its CTA can render "Open" instead
    of "Create" — and never trigger (or pay for) a generation on page load.
    Ownership follows the trigger route: unknown session 404, another
    student's session 403. A trashed path resolves to ``path_id: None``; the
    trigger route restores it in place when the student chooses to create.
    """
    applicant = _get_applicant(current_user, db)
    get_owned_live_session(session_id, applicant, db)
    path = db.scalars(
        select(LearningPath).where(
            LearningPath.applicant_id == applicant.id,
            LearningPath.generated_from == "interview",
            LearningPath.source_session_id == str(session_id),
        )
    ).first()
    if path is None or is_deleted(path):
        return {"path_id": None}
    return {"path_id": path.id}


@router.get("/applicant/{applicant_id}", response_model=list[LearningPathSummary])
def get_learning_paths_by_applicant(
    applicant_id: int,
    skip: int = Query(0, ge=0),
    limit: int = Query(100, ge=1, le=100),
    db: DBSession = Depends(get_db),
    current_user=Depends(require_role("student")),
):
    """
    Retrieve a page of learning paths for a given applicant, newest first.

    Soft-deleted rows are included: the client splits on the top-level ``is_deleted``
    field and renders the trash countdown from ``deleted_at``. Retention is a startup
    sweep, never a read.

    The response is a summary projection: the generated JSON documents stay on the
    by-id route, and ``limit`` defaults to 100 so the list page still gets every
    demo row without paginating. ``skip``/``limit`` are validated, not clamped.
    """
    applicant = _get_applicant(current_user, db)
    # Existence first: a 403 for an unknown id would confirm nothing but leaks the
    # distinction between "someone else's profile" and "no such profile". Resolve the
    # row, then check ownership.
    target = db.scalars(select(Applicant).where(Applicant.id == applicant_id)).first()
    if target is None:
        raise HTTPException(status_code=404, detail="Applicant not found.")
    if applicant.id != applicant_id:
        raise HTTPException(
            status_code=403, detail="Unauthorized access to applicant learning paths."
        )

    return db.scalars(
        select(LearningPath)
        # Deferred columns are never serialised by LearningPathSummary, so stop
        # SQLite/Postgres from shipping the blobs at all. ``id`` is the paging
        # tiebreaker, hence the second sort key.
        .options(
            load_only(
                LearningPath.id,
                LearningPath.title,
                LearningPath.skill_gaps,
                LearningPath.priority_skills,
                LearningPath.status,
                LearningPath.progress_percentage,
                LearningPath.created_at,
                LearningPath.is_deleted,
                LearningPath.deleted_at,
            )
        )
        .where(LearningPath.applicant_id == applicant_id)
        .order_by(LearningPath.created_at.desc(), LearningPath.id.desc())
        .offset(skip)
        .limit(limit)
    ).all()


@router.patch("/{path_id}/progress", response_model=LearningPathResponse)
def update_learning_path_progress(
    path_id: int,
    payload: LearningPathProgressUpdate,
    db: DBSession = Depends(get_db),
    current_user=Depends(require_role("student")),
):
    """Toggle or set completion for a single item in a learning path."""
    applicant = _get_applicant(current_user, db)
    path = db.scalars(
        select(LearningPath).where(
            LearningPath.id == path_id,
            LearningPath.applicant_id == applicant.id,
        )
    ).first()
    if not path:
        raise HTTPException(status_code=404, detail="Learning path not found.")
    if is_deleted(path):
        raise HTTPException(
            status_code=409,
            detail="Cannot update progress on a deleted learning path. Restore it first.",
        )

    valid_keys = collect_item_keys(path)
    if payload.item_key not in valid_keys:
        raise HTTPException(
            status_code=400,
            detail=f"Unknown learning path item key: {payload.item_key}",
        )

    current = list(path.completed_items or [])
    is_present = payload.item_key in current
    should_complete = (not is_present) if payload.completed is None else payload.completed

    if should_complete and not is_present:
        current.append(payload.item_key)
    elif not should_complete and is_present:
        current = [key for key in current if key != payload.item_key]

    normalized, progress_percentage, status = compute_progress(current, valid_keys)
    path.completed_items = normalized
    flag_modified(path, "completed_items")
    path.progress_percentage = progress_percentage
    path.status = status
    db.commit()
    db.refresh(path)
    return path


@router.patch("/{path_id}", response_model=LearningPathResponse)
def rename_learning_path(
    path_id: int,
    payload: LearningPathTitleUpdate,
    db: DBSession = Depends(get_db),
    current_user=Depends(require_role("student")),
):
    """Rename a learning path title."""
    applicant = _get_applicant(current_user, db)
    path = db.scalars(
        select(LearningPath).where(
            LearningPath.id == path_id,
            LearningPath.applicant_id == applicant.id,
        )
    ).first()
    if not path:
        raise HTTPException(status_code=404, detail="Learning path not found.")
    if is_deleted(path):
        raise HTTPException(
            status_code=409,
            detail="Cannot rename a deleted learning path. Restore it first.",
        )

    path.title = payload.title
    db.commit()
    db.refresh(path)
    return path


@router.post("/{path_id}/complete", response_model=LearningPathResponse)
def mark_learning_path_completed(
    path_id: int, db: DBSession = Depends(get_db), current_user=Depends(require_role("student"))
):
    """Mark a learning path as completed."""
    applicant = _get_applicant(current_user, db)
    path = db.scalars(
        select(LearningPath).where(
            LearningPath.id == path_id,
            LearningPath.applicant_id == applicant.id,
        )
    ).first()
    if not path:
        raise HTTPException(status_code=404, detail="Learning path not found.")
    if is_deleted(path):
        raise HTTPException(
            status_code=409,
            detail="Cannot complete a deleted learning path. Restore it first.",
        )

    path.completed_items = collect_item_keys(path)
    flag_modified(path, "completed_items")
    path.status = "completed"
    path.progress_percentage = 100.0
    db.commit()
    db.refresh(path)
    return path


@router.post("/{path_id}/delete", response_model=LearningPathResponse)
def soft_delete_learning_path(
    path_id: int, db: DBSession = Depends(get_db), current_user=Depends(require_role("student"))
):
    """Soft delete a learning path (deletes permanently after 30 days)."""
    applicant = _get_applicant(current_user, db)
    path = db.scalars(
        select(LearningPath).where(
            LearningPath.id == path_id,
            LearningPath.applicant_id == applicant.id,
        )
    ).first()
    if not path:
        raise HTTPException(status_code=404, detail="Learning path not found.")
    if is_deleted(path):
        raise HTTPException(
            status_code=409,
            detail="Learning path is already deleted.",
        )

    soft_delete(path)

    db.commit()
    db.refresh(path)
    return path


@router.post("/{path_id}/restore", response_model=LearningPathResponse)
def restore_learning_path(
    path_id: int, db: DBSession = Depends(get_db), current_user=Depends(require_role("student"))
):
    """Restore a soft-deleted learning path."""
    applicant = _get_applicant(current_user, db)
    path = db.scalars(
        select(LearningPath).where(
            LearningPath.id == path_id,
            LearningPath.applicant_id == applicant.id,
        )
    ).first()
    if not path:
        raise HTTPException(status_code=404, detail="Learning path not found.")
    if not is_deleted(path):
        raise HTTPException(
            status_code=409,
            detail="Learning path is not deleted; there is nothing to restore.",
        )

    restore(path)

    db.commit()
    db.refresh(path)
    return path
