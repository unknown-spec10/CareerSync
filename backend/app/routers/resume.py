# pyright: reportGeneralTypeIssues=false, reportOptionalMemberAccess=false, reportAttributeAccessIssue=false
"""API routes split out of the former monolithic app module (paths/methods unchanged)."""

import asyncio
import copy
import io
import json
import logging
import zipfile
import zlib
from pathlib import Path
from typing import Annotated, Any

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
    require_role,
)
from ..config import (
    ALLOWED_EXTENSIONS,
    API_MESSAGES,
    MAX_DOCX_UNCOMPRESSED_BYTES,
    MAX_FILE_SIZE_MB,
    MAX_MARKSHEETS_PER_UPLOAD,
    MAX_PDF_PAGES,
    MAX_TEXT_RESUME_CHARS,
    PARSE_STATUS_ACCEPTED,
    PARSE_STATUS_FAILED,
    settings,
)
from ..core.credit_service import CreditService
from ..core.time import utcnow
from ..db import (
    Applicant,
    LLMParsedRecord,
    User,
)
from ..db.helpers import latest_applicant_for_user
from ..resume import profile_view
from ..resume.ingest import (
    DocxTooLargeError,
    PdfTooLargeError,
    validate_docx_archive_bounded,
    validate_pdf_page_count_bounded,
)
from ..resume.linkedin_import import parse_linkedin_pdf_bytes
from ..resume.pdf_generator import VALID_TEMPLATES, generate_resume_pdf
from ..resume.uploads import (
    ApplicantStorageMissing,
    UploadError,
    resolve_applicant_dir,
    store_generated_resume,
    store_upload,
)
from ..schemas import LinkedInImportResponse
from .deps import (
    DATA_ROOT,
    authorize_applicant_access,
    rate_limit,
    resolve_applicant,
    validate_file_size,
    validate_file_size_sync,
)

logger = logging.getLogger(__name__)

router = APIRouter()


def _sniff_resume(content: bytes, extension: str) -> str | None:
    """Reject bytes that do not match the extension, before anything is stored.

    Extension-only validation accepts a renamed executable. PDF and DOCX have
    cheap structural signatures; DOCX is a ZIP, so its declared uncompressed
    sizes are checked before the parser ever expands ``word/document.xml``.
    PDF page-count inspection may parse page trees, so callers enforce it via
    ``_enforce_pdf_page_limit_off_loop`` (async routes) or the sync helper in the
    LinkedIn import route instead of doing it on the event loop here.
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
                validate_docx_archive_bounded(archive, max_bytes=MAX_DOCX_UNCOMPRESSED_BYTES)
        except KeyError:
            return "DOCX has no word/document.xml"
        except DocxTooLargeError as exc:
            return str(exc)
        except (zipfile.BadZipFile, zlib.error, OSError, RuntimeError):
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


def _pdf_page_limit_detail() -> str:
    return f"Resume PDF exceeds the limit of {MAX_PDF_PAGES} pages. Upload a shorter resume."


async def _enforce_pdf_page_limit_off_loop(content: bytes) -> None:
    try:
        await asyncio.to_thread(validate_pdf_page_count_bounded, content, max_pages=MAX_PDF_PAGES)
    except PdfTooLargeError as exc:
        raise HTTPException(status_code=413, detail=_pdf_page_limit_detail()) from exc


@router.post("/upload")
@router.post("/api/upload/resume")
async def upload_resume(
    request: Request,
    background_tasks: BackgroundTasks,
    resume: Annotated[UploadFile, File()],
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[
        User, Depends(get_current_user)
    ],  # Authentication required (no anonymous uploads)
    jee_rank: Annotated[int | None, Form()] = None,
    location: Annotated[str | None, Form()] = None,
    preferences: Annotated[str | None, Form()] = None,
    marksheets: Annotated[list[UploadFile] | None, File()] = None,
    label: Annotated[str | None, Form()] = None,
    sync_profile: Annotated[bool | None, Form()] = None,
    set_as_primary: Annotated[bool | None, Form()] = None,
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
    if file_ext == ".pdf":
        await _enforce_pdf_page_limit_off_loop(content)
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
            if marksheet_ext == ".pdf":
                await _enforce_pdf_page_limit_off_loop(marksheet_content)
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


def _is_blank_value(value: object) -> bool:
    return value is None or value == "" or value == [] or value == {}


def _merge_override_item_key(section: str, item: object) -> str:
    if section == "skills":
        if isinstance(item, str):
            return item.strip().lower()
        if isinstance(item, dict):
            name = item.get("name") or item.get("skill") or item.get("title")
            if isinstance(name, str) and name.strip():
                return name.strip().lower()
    if isinstance(item, str):
        return item.strip().lower()
    return json.dumps(item, sort_keys=True, default=str, ensure_ascii=False).lower()


def _merge_linkedin_normalized(
    existing: dict[str, Any],
    imported: dict[str, Any],
) -> dict[str, Any]:
    """Fill gaps from a LinkedIn export without discarding existing profile data."""
    merged: dict[str, Any] = copy.deepcopy(existing) if isinstance(existing, dict) else {}

    existing_personal = merged.get("personal")
    personal_out: dict[str, Any] = (
        dict(existing_personal) if isinstance(existing_personal, dict) else {}
    )
    imported_personal = imported.get("personal")
    if isinstance(imported_personal, dict):
        for field, value in imported_personal.items():
            if _is_blank_value(personal_out.get(field)) and not _is_blank_value(value):
                personal_out[field] = value
    if personal_out:
        merged["personal"] = personal_out

    list_sections = {
        "education",
        "experience",
        "skills",
        "projects",
        "certifications",
        "awards",
        "languages_spoken",
        "publications",
        "volunteer",
    }
    for section, imported_value in imported.items():
        if section == "personal" or _is_blank_value(imported_value):
            continue
        existing_value = merged.get(section)
        if section in list_sections:
            existing_list = list(existing_value) if isinstance(existing_value, list) else []
            seen = {_merge_override_item_key(section, item) for item in existing_list}
            for item in imported_value if isinstance(imported_value, list) else [imported_value]:
                key = _merge_override_item_key(section, item)
                if key not in seen:
                    existing_list.append(copy.deepcopy(item))
                    seen.add(key)
            if existing_list:
                merged[section] = existing_list
        elif _is_blank_value(existing_value):
            merged[section] = copy.deepcopy(imported_value)
    return merged


@router.post("/api/student/resumes/import-linkedin", response_model=LinkedInImportResponse)
def import_linkedin_pdf(
    request: Request,
    file: Annotated[UploadFile, File()],
    current_user: Annotated[User, Depends(require_role("student"))],
    db: Annotated[Session, Depends(get_db)],
    generate_pdf: Annotated[bool, Form()] = False,
    template: Annotated[str, Form()] = "classic",
    label: Annotated[str | None, Form()] = None,
):
    """Import a LinkedIn 'Save to PDF' export into the student's structured profile.

    Extracts personal details, summary, education, experience, and skills with
    the existing PDF text pipeline and populates ``LLMParsedRecord.normalized``.
    When ``generate_pdf=true``, also renders and stores a clean ATS PDF resume
    in the student's library.
    """
    from uuid import uuid4

    from .profile import _build_student_profile_response, _serialize_resume_item, _split_location

    rate_limit(request, max_requests=5, window=300, key=f"user:{current_user.id}")

    if not file.filename:
        raise HTTPException(status_code=400, detail="No filename provided")

    file_ext = Path(file.filename).suffix.lower()
    if file_ext != ".pdf":
        raise HTTPException(
            status_code=400,
            detail="LinkedIn import only supports PDF files exported from LinkedIn.",
        )

    validate_file_size_sync(file, MAX_FILE_SIZE_MB)

    content = file.file.read()
    rejection = _sniff_resume(content, ".pdf")
    if rejection:
        raise HTTPException(
            status_code=400,
            detail=f"{API_MESSAGES['INVALID_FILE_CONTENT']}: {rejection}",
        )
    # This route is a sync def (runs in FastAPI's worker threadpool), so the
    # bounded page-count parse does not block the event loop here.
    try:
        validate_pdf_page_count_bounded(content, max_pages=MAX_PDF_PAGES)
    except PdfTooLargeError as exc:
        raise HTTPException(status_code=413, detail=_pdf_page_limit_detail()) from exc

    resolved_template = (template or "classic").strip().lower()
    if resolved_template not in VALID_TEMPLATES:
        raise HTTPException(
            status_code=422,
            detail=f"Template must be one of: {', '.join(VALID_TEMPLATES)}",
        )

    try:
        imported_normalized = parse_linkedin_pdf_bytes(content)
    except PdfTooLargeError as exc:
        raise HTTPException(status_code=413, detail=_pdf_page_limit_detail()) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    user = db.scalars(select(User).where(User.id == current_user.id).limit(1)).first()
    if user is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="User not found")

    applicant = latest_applicant_for_user(db, current_user.id, with_parsed=True)
    if applicant is None:
        new_applicant_id = f"app_{uuid4().hex}"
        applicant = Applicant(
            user_id=current_user.id,
            applicant_id=new_applicant_id,
            display_name=(user.name or "").strip() or f"Applicant {new_applicant_id[:8]}",
        )
        db.add(applicant)
        db.flush()
        CreditService(db).get_or_create_account(applicant.id)

    authorize_applicant_access(db, current_user, applicant, employer_scoped=False)

    parsed_personal = profile_view.personal(imported_normalized)
    if parsed_personal.get("name"):
        imported_name = str(parsed_personal["name"]).strip()[:200]
        if imported_name:
            if not (applicant.display_name or "").strip():
                applicant.display_name = imported_name
            if not (user.name or "").strip():
                user.name = imported_name
    if parsed_personal.get("location") and not (applicant.location_city or "").strip():
        city, state = _split_location(str(parsed_personal["location"]))
        if city:
            applicant.location_city = city[:100]
            applicant.location_state = state[:100] if state else None
    if not parsed_personal.get("email") and user.email:
        parsed_personal["email"] = user.email
    if not parsed_personal.get("phone") and user.phone:
        parsed_personal["phone"] = user.phone
    imported_normalized["personal"] = parsed_personal

    imported_sections: list[str] = []
    if any(parsed_personal.get(k) for k in ("name", "email", "phone", "location", "linkedin_url")):
        imported_sections.append("personal")
    if imported_normalized.get("summary"):
        imported_sections.append("summary")
    if profile_view.education(imported_normalized):
        imported_sections.append("education")
    if profile_view.experience(imported_normalized):
        imported_sections.append("experience")
    if profile_view.skills(imported_normalized):
        imported_sections.append("skills")
    if imported_normalized.get("certifications"):
        imported_sections.append("certifications")

    now = utcnow()
    parsed = applicant.parsed_record
    existing_normalized = (
        dict(parsed.normalized)
        if parsed is not None and isinstance(parsed.normalized, dict)
        else {}
    )
    merged_normalized = _merge_linkedin_normalized(existing_normalized, imported_normalized)
    provenance = {
        "source": "linkedin_pdf_import",
        "imported_at": now.isoformat(),
        "imported_sections": imported_sections,
        "merged_into_existing": bool(existing_normalized),
    }
    if parsed is None:
        parsed = LLMParsedRecord(
            applicant_id=applicant.id,
            raw_llm_output=provenance,
            normalized=merged_normalized,
            parse_status=PARSE_STATUS_ACCEPTED,
            needs_review=False,
            llm_provenance=provenance,
            updated_at=now,
        )
        db.add(parsed)
    else:
        parsed.normalized = merged_normalized
        parsed.raw_llm_output = provenance
        parsed.parse_status = PARSE_STATUS_ACCEPTED
        parsed.needs_review = False
        existing_prov = (
            dict(parsed.llm_provenance) if isinstance(parsed.llm_provenance, dict) else {}
        )
        existing_prov.update(provenance)
        parsed.llm_provenance = existing_prov
        parsed.updated_at = now

    applicant.updated_at = now
    db.commit()
    db.refresh(applicant)
    db.refresh(parsed)

    # Best-effort embedding refresh
    try:
        from ..recommendation.precompute import ensure_applicant_embeddings

        ensure_applicant_embeddings(applicant, db)
        db.commit()
    except Exception as exc:  # noqa: BLE001
        db.rollback()
        logger.warning("Embedding refresh after LinkedIn import failed: %s", exc)

    generated_item = None
    if generate_pdf:
        fallback_personal = {
            "name": (user.name or "").strip() or (applicant.display_name or "").strip(),
            "email": (user.email or "").strip(),
            "phone": (user.phone or "").strip(),
        }
        normalized_snapshot = (
            copy.deepcopy(parsed.normalized) if isinstance(parsed.normalized, dict) else {}
        )
        pdf_bytes = generate_resume_pdf(
            normalized_snapshot,
            template=resolved_template,
            fallback_personal=fallback_personal,
        )
        resolved_label = (label or "").strip() or "LinkedIn Imported Resume"
        try:
            upload = store_generated_resume(
                db=db,
                applicant=applicant,
                pdf_bytes=pdf_bytes,
                file_name="linkedin_imported_resume.pdf",
                data_root=DATA_ROOT,
                label=resolved_label,
                set_as_primary=True,
            )
            generated_item = _serialize_resume_item(upload, 0)
        except UploadError as exc:
            logger.warning("Skipping auto-generated PDF after LinkedIn import: %s", exc.detail)

    profile_payload = _build_student_profile_response(applicant, parsed, user, db)
    return LinkedInImportResponse(
        status="ok",
        profile=profile_payload,
        imported_sections=imported_sections,
        generated_resume=generated_item,
    )


@router.post("/parse/{applicant_id}")
async def parse_applicant(
    applicant_id: str,
    request: Request,
    background_tasks: BackgroundTasks,
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(get_current_user)],
    sync: bool = False,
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

    from ..tasks.dispatch import (
        ParseInputTooLarge,
        pdf_resume_over_limit,
        text_resume_over_limit,
    )

    # Both the queued and the inline path must refuse a stored resume that is
    # too large to parse safely. The upload gate rejects new ones; this is the
    # guard for a file that predates it (or was written by another caller).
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
    oversized_pages = await asyncio.to_thread(pdf_resume_over_limit, applicant_dir_str)
    if oversized_pages is not None:
        raise HTTPException(
            status_code=413,
            detail=_pdf_page_limit_detail(),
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

    outcome = await asyncio.to_thread(parse_resume_task, applicant_id)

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
    current_user: Annotated[User, Depends(get_current_user)],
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
