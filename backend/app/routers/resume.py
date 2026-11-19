# pyright: reportGeneralTypeIssues=false, reportOptionalMemberAccess=false, reportAttributeAccessIssue=false
"""API routes split out of the former monolithic app module (paths/methods unchanged)."""
from fastapi import APIRouter, File, UploadFile, Form, HTTPException, Depends, Request, status, BackgroundTasks
from fastapi.responses import JSONResponse
from sqlalchemy.orm import Session
from ..api_deps import get_db
from ..db import (
    LLMParsedRecord,
)
from typing import Optional, List
from ..config import (
    settings,
    ALLOWED_EXTENSIONS,
    MAX_FILE_SIZE_MB,
    API_MESSAGES,
    PARSE_STATUS_ACCEPTED,
)
from ..auth import (
    get_current_user,
)
from ..resume.uploads import (
    ApplicantStorageMissing,
    UploadError,
    resolve_applicant_dir,
    store_upload,
)
from pathlib import Path
import asyncio
import logging
from .deps import (
    resolve_applicant,
    authorize_applicant_access,
    validate_file_size,
    rate_limit,
    DATA_ROOT,
)

logger = logging.getLogger(__name__)

router = APIRouter()


@router.post("/upload")
@router.post("/api/upload/resume")
async def upload_resume(
    request: Request,
    background_tasks: BackgroundTasks,
    resume: UploadFile = File(...),
    jee_rank: Optional[int] = Form(None),
    location: Optional[str] = Form(None),
    preferences: Optional[str] = Form(None),
    marksheets: Optional[List[UploadFile]] = File(None),
    upload_type: str = Form("resume"),  # "resume" or "marksheet"
    twelfth_percentage: Optional[float] = Form(None),
    twelfth_board: Optional[str] = Form(None),
    twelfth_subjects: Optional[str] = Form(None),  # JSON string
    current_user = Depends(get_current_user),  # Authentication required (no anonymous uploads)
    db: Session = Depends(get_db)
):
    logger.info(f"Upload request received - resume: {resume.filename if resume else None}, jee_rank: {jee_rank}, location: {location}")

    # Apply rate limiting (5 uploads per 5 min)
    rate_limit(request, max_requests=5, window=300)

    # Pre-storage validation stays here: it reads the request's UploadFile objects and
    # must reject before anything is written. Everything after this point — storage,
    # hashing, duplicate policy, applicant/upload upsert, credits, parse dispatch — is
    # the one call below, in resume/uploads.py.
    if not resume.filename:
        raise HTTPException(status_code=400, detail="No filename provided")

    file_ext = Path(resume.filename).suffix.lower()
    if file_ext not in ALLOWED_EXTENSIONS:
        raise HTTPException(
            status_code=400,
            detail=API_MESSAGES['INVALID_FILE_TYPE']
        )

    await validate_file_size(resume, MAX_FILE_SIZE_MB)

    if marksheets:
        for marksheet in marksheets:
            await validate_file_size(marksheet, MAX_FILE_SIZE_MB)

    try:
        stored = await store_upload(
            db=db,
            user_id=current_user.id,
            resume=resume,
            data_root=DATA_ROOT,
            marksheets=marksheets,
            jee_rank=jee_rank,
            location=location,
            preferences=preferences,
            background_tasks=background_tasks,
        )
    except UploadError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc

    if stored.duplicate:
        created_at = stored.applicant.created_at
        return JSONResponse({
            "status": "duplicate",
            "message": "This resume has already been uploaded",
            "applicant_id": stored.applicant.applicant_id,
            "db_id": stored.applicant.id,
            "resume_hash": stored.resume_hash,
            "existing_created_at": created_at.isoformat() if created_at is not None else None
        })

    return JSONResponse({
        "status": "ok",
        "applicant_id": stored.applicant.applicant_id,
        "db_id": stored.applicant.id,
        "resume_hash": stored.resume_hash,
        "parse_task_id": stored.parse_task_id,
    })


@router.post("/parse/{applicant_id}")
async def parse_applicant(
    applicant_id: str,
    background_tasks: BackgroundTasks,
    sync: bool = False,
    db: Session = Depends(get_db),
    current_user = Depends(get_current_user)
):
    from ..db import Applicant, LLMParsedRecord

    # Authorization: only the owning student (or an admin) may trigger paid LLM
    # parsing. `authorize_applicant_access` owns the decision; `employer_scoped=False`
    # preserves this endpoint's stricter rule (an employer that received the
    # applicant's application still may not spend their parse). Denials keep this
    # endpoint's historical detail, which clients and the operations runbook quote.
    # The lookup is by the external applicant id only — `resolve_applicant` would
    # also accept the numeric db_id, which this route has always rejected.
    owner = db.query(Applicant).filter(Applicant.applicant_id == applicant_id).first()
    try:
        authorize_applicant_access(db, current_user, owner, employer_scoped=False)
    except HTTPException:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=(
                "Access denied. You can only parse your own resume."
                if current_user.role == "student"
                else "Access denied. Only the owning student or an admin can trigger parsing."
            ),
        )

    try:
        applicant_dir_str = resolve_applicant_dir(applicant_id, DATA_ROOT)
    except ApplicantStorageMissing as exc:
        # Domain error from the storage read: the applicant row was resolved and
        # authorised above, so a missing directory keeps this route's historical
        # 404 body rather than surfacing a storage internals detail.
        raise HTTPException(status_code=404, detail="applicant_id not found") from exc

    # Async-first parsing: queue worker task and return immediately.
    # Use ?sync=true to force in-process parsing for debugging/rollback.
    if settings.ASYNC_PARSE_ENABLED and not sync:
        try:
            from ..tasks.dispatch import dispatch_parse_task

            parse_task_id = dispatch_parse_task(applicant_id, applicant_dir_str, background_tasks)
            return JSONResponse(
                {
                    "status": "queued",
                    "applicant_id": applicant_id,
                    "parse_task_id": parse_task_id,
                    "message": "Parse job queued.",
                }
            )
        except Exception as e:
            logger.warning("Failed to queue parse task for %s: %s", applicant_id, e)
            logger.warning("Falling back to sync parse for %s", applicant_id)
    
    # Sync path: run the *same* pipeline the background task runs, but off the event loop.
    # This used to be a second, divergent implementation: it skipped the `processing`
    # placeholder, the human_reviews row and the embedding/recommendation chain, and it
    # called the CPU-bound `run_parse` directly inside this `async def`, blocking the
    # loop. `parse_resume_task` opens its own session, so nothing here writes with the
    # request session.
    from ..embedding_tasks import parse_resume_task

    outcome = await asyncio.to_thread(parse_resume_task, applicant_id, applicant_dir_str)

    if not outcome.get("ok"):
        # applicant_not_found / applicant_dir_not_found are reported, not raised; the
        # endpoint keeps its historical 200-with-JSON answer for those.
        logger.warning(
            "Sync parse for %s did not persist: %s",
            applicant_id,
            outcome.get("reason"),
        )
        return JSONResponse(outcome)

    db_applicant_id = outcome.get("db_applicant_id")

    # The task committed through its own session; drop this session's identity map so
    # the response is built from what was actually written.
    db.expire_all()
    llm_record = (
        db.query(LLMParsedRecord)
        .filter(LLMParsedRecord.applicant_id == db_applicant_id)
        .first()
    )
    result = dict(llm_record.raw_llm_output or {}) if llm_record is not None else {}
    result['db_applicant_id'] = db_applicant_id

    if outcome.get("status") == PARSE_STATUS_ACCEPTED:
        # Generated inline by the pipeline, instead of a BackgroundTask that Cloud Run
        # freezes once the response is sent.
        result['auto_recommendations_generated'] = "generated"

    logger.info(
        "✓ Saved parsed data for applicant %s (ID: %s, status=%s)",
        applicant_id,
        db_applicant_id,
        outcome.get("status"),
    )
    return JSONResponse(result)


@router.get("/api/applicant/{applicant_id}")
async def get_applicant_details(
    applicant_id: str,
    db: Session = Depends(get_db),
    current_user = Depends(get_current_user)
):
    """Get detailed applicant information.

    Access policy:
      - admin: any applicant
      - student: only their own profile
      - employer: only applicants who applied to one of the employer's jobs

    This endpoint accepts either the numeric DB id (e.g. `1`) or the external applicant id
    string (e.g. `app_7488d09...`). It resolves the DB id and returns parsed records.
    """
    # Resolve applicant identifier to DB id
    applicant = resolve_applicant(db, applicant_id)

    if not applicant:
        raise HTTPException(status_code=404, detail="Applicant not found")

    # Authorization: prevent IDOR / BOLA on applicant résumé data
    authorize_applicant_access(db, current_user, applicant)

    # Fetch parsed record using the resolved DB id
    llm_record = db.query(LLMParsedRecord).filter(LLMParsedRecord.applicant_id == applicant.id).first()

    return {
        "applicant": {
            "id": applicant.id,
            "applicant_id": applicant.applicant_id,
            "display_name": applicant.display_name,
            "location_city": applicant.location_city,
            "location_state": applicant.location_state,
            "country": applicant.country,
            "preferred_locations": applicant.preferred_locations,
            "created_at": applicant.created_at.isoformat() if applicant.created_at is not None else None,
            "user_id": applicant.user_id,
            "is_active": applicant.user.is_active if applicant.user else True
        },
        "parsed_data": llm_record.normalized if llm_record else None,
        "needs_review": llm_record.needs_review if llm_record else False,
        "per_section_confidence": llm_record.per_section_confidence if llm_record else None
    }
