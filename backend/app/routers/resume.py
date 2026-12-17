# pyright: reportGeneralTypeIssues=false, reportOptionalMemberAccess=false, reportAttributeAccessIssue=false
"""API routes split out of the former monolithic app module (paths/methods unchanged)."""

import asyncio
import io
import logging
import zipfile
from pathlib import Path
from typing import Annotated

from fastapi import (
    APIRouter,
    BackgroundTasks,
    Depends,
    File,
    Form,
    HTTPException,
    Request,
    UploadFile,
    status,
)
from fastapi.responses import JSONResponse
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..api_deps import get_db
from ..auth import (
    get_current_user,
)
from ..config import (
    ALLOWED_EXTENSIONS,
    API_MESSAGES,
    MAX_DOCX_UNCOMPRESSED_BYTES,
    MAX_FILE_SIZE_MB,
    MAX_MARKSHEETS_PER_UPLOAD,
    MAX_TEXT_RESUME_CHARS,
    PARSE_STATUS_ACCEPTED,
    PARSE_STATUS_FAILED,
    settings,
)
from ..db import (
    LLMParsedRecord,
)
from ..resume.uploads import (
    ApplicantStorageMissing,
    UploadError,
    resolve_applicant_dir,
    store_upload,
)
from .deps import (
    DATA_ROOT,
    authorize_applicant_access,
    rate_limit,
    resolve_applicant,
    validate_file_size,
)

logger = logging.getLogger(__name__)

router = APIRouter()


def _sniff_resume(content: bytes, extension: str) -> str | None:
    """Reject bytes that do not match the extension, before anything is stored.

    Extension-only validation accepts a renamed executable. PDF and DOCX have
    cheap structural signatures; DOCX is a ZIP, so its declared uncompressed
    sizes are checked before the parser ever expands ``word/document.xml``.
    Returns a human-readable reason, or ``None`` when the content is acceptable.
    """
    if extension == ".pdf":
        if not content.startswith(b"%PDF-"):
            return "not a PDF (missing %PDF- header)"
        return None

    if extension == ".docx":
        if not content.startswith(b"PK\x03\x04"):
            return "not a DOCX (missing ZIP header)"
        try:
            with zipfile.ZipFile(io.BytesIO(content)) as archive:
                try:
                    document = archive.getinfo("word/document.xml")
                except KeyError:
                    return "DOCX has no word/document.xml"
                if document.file_size > MAX_DOCX_UNCOMPRESSED_BYTES:
                    return (
                        f"DOCX document.xml expands to {document.file_size} bytes "
                        f"(limit {MAX_DOCX_UNCOMPRESSED_BYTES})"
                    )
                total = sum(info.file_size for info in archive.infolist())
                if total > MAX_DOCX_UNCOMPRESSED_BYTES:
                    return (
                        f"DOCX parts expand to {total} bytes (limit {MAX_DOCX_UNCOMPRESSED_BYTES})"
                    )
        except (zipfile.BadZipFile, OSError, RuntimeError):
            return "invalid DOCX archive"
        return None

    if extension == ".txt":
        if b"\x00" in content:
            return "TXT contains NUL bytes"
        try:
            text = content.decode("utf-8-sig")
        except UnicodeDecodeError:
            return "TXT is not valid UTF-8"
        # The byte cap alone is not enough: a 4 MB plain-text resume decodes to
        # millions of characters, and the offline parser reads the whole file
        # through regex and fuzzy matching. Reject here, before any storage row
        # or parse task exists. Count characters (not bytes) so ordinary UTF-8
        # resumes are not penalised for multi-byte characters.
        if len(text) > MAX_TEXT_RESUME_CHARS:
            return f"TXT has {len(text)} characters (limit {MAX_TEXT_RESUME_CHARS})"
        return None

    return "unsupported extension"


@router.post("/upload")
@router.post("/api/upload/resume")
async def upload_resume(
    request: Request,
    background_tasks: BackgroundTasks,
    resume: Annotated[UploadFile, File()],
    db: Annotated[Session, Depends(get_db)],
    jee_rank: Annotated[int | None, Form()] = None,
    location: Annotated[str | None, Form()] = None,
    preferences: Annotated[str | None, Form()] = None,
    marksheets: Annotated[list[UploadFile] | None, File()] = None,
    upload_type: Annotated[str, Form()] = "resume",  # "resume" or "marksheet"
    twelfth_percentage: Annotated[float | None, Form()] = None,
    twelfth_board: Annotated[str | None, Form()] = None,
    twelfth_subjects: Annotated[str | None, Form()] = None,  # JSON string
    label: Annotated[str | None, Form()] = None,
    sync_profile: Annotated[bool | None, Form()] = None,
    set_as_primary: Annotated[bool | None, Form()] = None,
    current_user=Depends(get_current_user),  # Authentication required (no anonymous uploads)
):
    logger.info(
        f"Upload request received - resume: {resume.filename if resume else None}, jee_rank: {jee_rank}, location: {location}"
    )

    # Apply rate limiting (5 uploads per 5 min)
    rate_limit(request, max_requests=5, window=300, key=f"user:{current_user.id}")

    # Pre-storage validation stays here: it reads the request's UploadFile objects and
    # must reject before anything is written. Everything after this point — storage,
    # hashing, duplicate policy, applicant/upload upsert, credits, parse dispatch — is
    # the one call below, in resume/uploads.py.
    if not resume.filename:
        raise HTTPException(status_code=400, detail="No filename provided")

    file_ext = Path(resume.filename).suffix.lower()
    if file_ext not in ALLOWED_EXTENSIONS:
        raise HTTPException(status_code=400, detail=API_MESSAGES["INVALID_FILE_TYPE"])

    await validate_file_size(resume, MAX_FILE_SIZE_MB)

    # Magic-byte/structure check: an extension is not trustworthy. The bytes are
    # read once here and the cursor reset, because store_upload reads them again
    # to hash and write them.
    content = await resume.read()
    rejection = _sniff_resume(content, file_ext)
    if rejection:
        raise HTTPException(
            status_code=400,
            detail=f"{API_MESSAGES['INVALID_FILE_CONTENT']}: {rejection}",
        )
    await resume.seek(0)

    if marksheets:
        if len(marksheets) > MAX_MARKSHEETS_PER_UPLOAD:
            raise HTTPException(
                status_code=400,
                detail=f"Too many marksheets uploaded (maximum {MAX_MARKSHEETS_PER_UPLOAD})",
            )
        for marksheet in marksheets:
            if not marksheet.filename or not marksheet.filename.strip():
                raise HTTPException(status_code=400, detail="No filename provided")

            marksheet_ext = Path(marksheet.filename).suffix.lower()
            if marksheet_ext not in ALLOWED_EXTENSIONS:
                raise HTTPException(
                    status_code=400,
                    detail=API_MESSAGES["INVALID_FILE_TYPE"],
                )

            await validate_file_size(marksheet, MAX_FILE_SIZE_MB)

            marksheet_content = await marksheet.read()
            rejection = _sniff_resume(marksheet_content, marksheet_ext)
            if rejection:
                raise HTTPException(
                    status_code=400,
                    detail=f"{API_MESSAGES['INVALID_FILE_CONTENT']}: {rejection}",
                )
            await marksheet.seek(0)

    resolved_label = label if isinstance(label, str) else None
    resolved_sync_profile = sync_profile if isinstance(sync_profile, bool) else None
    resolved_set_as_primary = set_as_primary if isinstance(set_as_primary, bool) else None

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
            label=resolved_label,
            sync_profile=resolved_sync_profile,
            set_as_primary=resolved_set_as_primary,
            background_tasks=background_tasks,
        )
    except UploadError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc

    if stored.duplicate:
        created_at = stored.applicant.created_at
        return JSONResponse(
            {
                "status": "duplicate",
                "message": "This resume has already been uploaded",
                "applicant_id": stored.applicant.applicant_id,
                "db_id": stored.applicant.id,
                "upload_id": stored.upload.id if stored.upload is not None else None,
                "resume_hash": stored.resume_hash,
                "existing_created_at": created_at.isoformat() if created_at is not None else None,
                "profile_synced": False,
            }
        )

    return JSONResponse(
        {
            "status": "ok",
            "applicant_id": stored.applicant.applicant_id,
            "db_id": stored.applicant.id,
            "upload_id": stored.upload.id if stored.upload is not None else None,
            "label": stored.upload.label if stored.upload is not None else None,
            "is_primary": bool(stored.upload.is_primary) if stored.upload is not None else False,
            "resume_hash": stored.resume_hash,
            "parse_task_id": stored.parse_task_id,
            "profile_synced": stored.profile_synced,
        }
    )


@router.post("/parse/{applicant_id}")
async def parse_applicant(
    applicant_id: str,
    request: Request,
    background_tasks: BackgroundTasks,
    db: Annotated[Session, Depends(get_db)],
    sync: bool = False,
    current_user=Depends(get_current_user),
):
    from ..db import Applicant, LLMParsedRecord

    # Authorization: only the owning student (or an admin) may trigger paid LLM
    # parsing. `authorize_applicant_access` owns the decision; `employer_scoped=False`
    # preserves this endpoint's stricter rule (an employer that received the
    # applicant's application still may not spend their parse). Denials keep this
    # endpoint's historical detail, which clients and the operations runbook quote.
    # The lookup is by the external applicant id only — `resolve_applicant` would
    # also accept the numeric db_id, which this route has always rejected.
    def _load_and_authorize():
        owner = db.scalars(select(Applicant).where(Applicant.applicant_id == applicant_id)).first()
        if owner is None:
            # A row that does not exist is a 404, not an ownership denial. The
            # authorizer sees ``None`` as "no owner" and answers 403, which told a
            # caller probing ids that something was there to be denied.
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Applicant not found")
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

    await asyncio.to_thread(_load_and_authorize)

    # The parse is the expensive operation this route starts (page rendering at 300 DPI,
    # OCR, skill matching); without a throttle one authenticated student can loop it.
    # Same 5 / 300 s budget as /upload. Counted after the ownership check, so a 401 or
    # 403 answer keeps its meaning and does not consume a caller's allowance.
    rate_limit(request, max_requests=5, window=300, key=f"user:{current_user.id}")

    try:
        applicant_dir_str = await asyncio.to_thread(resolve_applicant_dir, applicant_id, DATA_ROOT)
    except ApplicantStorageMissing as exc:
        # Domain error from the storage read: the applicant row was resolved and
        # authorised above, so a missing directory keeps this route's historical
        # 404 body rather than surfacing a storage internals detail.
        raise HTTPException(status_code=404, detail="applicant_id not found") from exc

    from ..tasks.dispatch import ParseInputTooLarge, text_resume_over_limit

    # Both the queued and the inline path must refuse a stored text resume that
    # is too large to parse safely. The upload gate rejects new ones; this is
    # the guard for a file that predates it (or was written by another caller).
    # Without it an explicit re-parse could still wedge this single instance.
    oversized_chars = await asyncio.to_thread(text_resume_over_limit, applicant_dir_str)
    if oversized_chars is not None:
        raise HTTPException(
            status_code=413,
            detail=(
                f"Resume text has {oversized_chars} characters "
                f"(limit {MAX_TEXT_RESUME_CHARS}). Upload a shorter resume."
            ),
        )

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
        except ParseInputTooLarge as exc:
            # A size refusal is not a dispatch failure: falling back to a sync
            # parse here would run the same unbounded work inside the request.
            raise HTTPException(status_code=413, detail=str(exc)) from exc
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
        # endpoint keeps its historical 200-with-JSON answer for those. The top-level
        # `status` is what the client keys off ("queued" vs a finished parse): without it
        # a failed parse body read as a success.
        logger.warning(
            "Sync parse for %s did not persist: %s",
            applicant_id,
            outcome.get("reason"),
        )
        return JSONResponse({**outcome, "status": PARSE_STATUS_FAILED})

    db_applicant_id = outcome.get("db_applicant_id")

    # The task committed through its own session; drop this session's identity map so
    # the response is built from what was actually written.
    def _load_parsed_result() -> dict:
        db.expire_all()
        llm_record = db.scalars(
            select(LLMParsedRecord).where(LLMParsedRecord.applicant_id == db_applicant_id)
        ).first()
        return dict(llm_record.raw_llm_output or {}) if llm_record is not None else {}

    result = await asyncio.to_thread(_load_parsed_result)
    result["db_applicant_id"] = db_applicant_id
    # The parse status, repeated at the top level so one field tells the client what
    # happened; `parse_status` inside the body is the parser's own key and stays as is.
    result["status"] = outcome.get("status")

    if outcome.get("status") == PARSE_STATUS_ACCEPTED:
        # Generated inline by the pipeline, instead of a BackgroundTask that Cloud Run
        # freezes once the response is sent.
        result["auto_recommendations_generated"] = "generated"

    logger.info(
        "✓ Saved parsed data for applicant %s (ID: %s, status=%s)",
        applicant_id,
        db_applicant_id,
        outcome.get("status"),
    )
    return JSONResponse(result)


@router.get("/api/applicant/{applicant_id}")
def get_applicant_details(
    applicant_id: str,
    db: Annotated[Session, Depends(get_db)],
    current_user=Depends(get_current_user),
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
    llm_record = db.scalars(
        select(LLMParsedRecord).where(LLMParsedRecord.applicant_id == applicant.id)
    ).first()

    return {
        "applicant": {
            "id": applicant.id,
            "applicant_id": applicant.applicant_id,
            "display_name": applicant.display_name,
            "location_city": applicant.location_city,
            "location_state": applicant.location_state,
            "country": applicant.country,
            "preferred_locations": applicant.preferred_locations,
            "created_at": applicant.created_at.isoformat()
            if applicant.created_at is not None
            else None,
            "user_id": applicant.user_id,
            "is_active": applicant.user.is_active if applicant.user else True,
        },
        "parsed_data": llm_record.normalized if llm_record else None,
        "needs_review": llm_record.needs_review if llm_record else False,
        "per_section_confidence": llm_record.per_section_confidence if llm_record else None,
    }
