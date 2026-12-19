# pyright: reportGeneralTypeIssues=false, reportOptionalMemberAccess=false, reportAttributeAccessIssue=false
"""API routes split out of the former monolithic app module (paths/methods unchanged)."""

import datetime as dt
import io
import json
import logging
from pathlib import Path
from typing import Any
from uuid import uuid4

from fastapi import APIRouter, Body, Depends, HTTPException, Query, Request, status
from fastapi.responses import FileResponse, RedirectResponse
from sqlalchemy import func, or_, select, update
from sqlalchemy.orm import Session

from ..api_deps import get_db
from ..auth import (
    decode_access_token,
    get_current_user,
    get_current_user_allow_preview,
    require_role,
)
from ..config import MAX_RESUMES_PER_APPLICANT, PARSE_STATUS_ACCEPTED, settings
from ..core.credit_service import CreditService
from ..core.time import utcnow
from ..db import (
    Applicant,
    AuditLog,
    Employer,
    ExternalJobSource,
    Job,
    JobApplication,
    LLMParsedRecord,
    Upload,
    User,
)
from ..db.helpers import active_job_criteria, latest_applicant_for_user
from ..recommendation.locking import get_applicant_lock
from ..resume import profile_view
from ..resume.pointer import METADATA_FILE_NAME
from ..resume.uploads import default_resume_label
from ..schemas import (
    ResumeDeleteResponse,
    ResumeItemResponse,
    ResumeListResponse,
    ResumeUpdateRequest,
    StudentProfileResponse,
    StudentProfileUpdateRequest,
)
from .auth.session import clean_profile_text
from .deps import authorize_applicant_access, rate_limit

logger = logging.getLogger(__name__)

router = APIRouter()


def _recommendation_lock(applicant_id: int):
    """Return the shared lock serializing recommendation work per applicant."""
    return get_applicant_lock(applicant_id)


def _split_location(location: str) -> tuple[str, str | None]:
    parts = [part.strip() for part in location.split(",")]
    city = parts[0] if parts else ""
    state = parts[1] if len(parts) > 1 and parts[1] else None
    return city, state


def _clean_nested_dict(entry: dict[str, Any], max_length: int = 2000) -> dict[str, Any]:
    cleaned: dict[str, Any] = {}
    for key, value in entry.items():
        if isinstance(value, str):
            cleaned[key] = clean_profile_text(value, max_length=max_length)
        elif isinstance(value, list):
            cleaned[key] = [
                clean_profile_text(item, max_length=max_length) if isinstance(item, str) else item
                for item in value
            ]
        else:
            cleaned[key] = value
    return cleaned


def _existing_list(normalized: dict[str, Any], key: str) -> list[Any]:
    value = normalized.get(key)
    return value if isinstance(value, list) else []


def _clean_profile_entries(
    items: list[Any],
    existing: list[Any],
    required_fields: tuple[str, ...],
    max_length: int,
    missing_detail: str,
) -> list[dict[str, Any]]:
    cleaned: list[dict[str, Any]] = []
    for idx, item in enumerate(items):
        raw = item.model_dump(exclude_none=True)
        entry = _clean_nested_dict(raw, max_length=max_length)
        if all(entry.get(field) for field in required_fields):
            cleaned.append(entry)
            continue

        # Parsed resumes can store legacy rows with a missing required field
        # (for example `company: null`). The inline editor sends the full list
        # back on every profile save, so preserve such a row instead of failing
        # the whole PATCH. A new or explicitly cleared entry is still refused.
        legacy = existing[idx] if idx < len(existing) and isinstance(existing[idx], dict) else None
        legacy_missing = legacy is not None and not all(
            isinstance(legacy.get(field), str) and legacy.get(field).strip()
            for field in required_fields
        )
        if legacy_missing:
            cleaned.append(_clean_nested_dict({**legacy, **raw}, max_length=max_length))
            continue

        raise HTTPException(status_code=422, detail=missing_detail)
    return cleaned


def _primary_active_resume(db: Session, applicant_id: int) -> Upload | None:
    """Return the applicant's primary active resume (newest active resume as fallback)."""
    return db.scalars(
        select(Upload)
        .where(
            Upload.applicant_id == applicant_id,
            Upload.file_type == "resume",
            Upload.archived_at.is_(None),
        )
        .order_by(Upload.is_primary.desc(), Upload.created_at.desc(), Upload.id.desc())
        .limit(1)
    ).first()


def _resolve_owned_resume(
    db: Session,
    applicant: Applicant,
    upload_id: int | None,
    *,
    allow_archived: bool = False,
) -> Upload:
    """Resolve an owned resume by id, or fall back to the applicant's primary active resume."""
    if upload_id is None:
        upload = _primary_active_resume(db, applicant.id)
        if not upload:
            raise HTTPException(status_code=404, detail="No resume uploaded yet")
        return upload

    upload = db.scalars(
        select(Upload).where(Upload.id == upload_id, Upload.file_type == "resume").limit(1)
    ).first()
    if not upload or (not allow_archived and upload.archived_at is not None):
        raise HTTPException(status_code=404, detail="Resume not found")
    if upload.applicant_id != applicant.id:
        raise HTTPException(
            status_code=403,
            detail="Access denied. You can only access your own resumes.",
        )
    return upload


def _serialize_resume_item(upload: Upload, application_count: int = 0) -> ResumeItemResponse:
    file_name = upload.file_name or (Path(upload.storage_path).name if upload.storage_path else "")
    label = (upload.label or "").strip() or default_resume_label(file_name)
    return ResumeItemResponse(
        id=upload.id,
        label=label,
        file_name=file_name,
        is_primary=bool(upload.is_primary),
        created_at=upload.created_at.isoformat() if upload.created_at else None,
        application_count=application_count,
    )


def _build_student_profile_response(
    applicant: Applicant,
    parsed: LLMParsedRecord | None,
    current_user: User,
    db: Session,
) -> dict[str, Any]:
    upload = _primary_active_resume(db, applicant.id)
    resume_filename = upload.file_name if upload else None
    primary_resume_id = upload.id if upload else None

    if not parsed:
        return {
            "applicant_id": applicant.applicant_id,
            "id": applicant.id,
            "skills": [],
            "education": [],
            "experience": [],
            "projects": [],
            "certifications": [],
            "jee_rank": None,
            "resume_filename": resume_filename,
            "primary_resume_id": primary_resume_id,
            "llm_provenance": None,
            "parse_status": None,
            "parse_updated_at": None,
            "needs_review": False,
        }

    normalized = parsed.normalized or {}

    def get_list(key: str) -> list[Any]:
        val = normalized.get(key)
        return val if isinstance(val, list) else []

    skills = profile_view.skill_entries(parsed)
    parsed_personal = profile_view.personal(parsed)

    auth_name = (getattr(current_user, "name", None) or "").strip()
    auth_phone = (getattr(current_user, "phone", None) or "").strip()
    auth_location = ""
    if getattr(applicant, "location_city", None):
        auth_location = str(getattr(applicant, "location_city")).strip()
    if getattr(applicant, "location_state", None):
        state = str(getattr(applicant, "location_state")).strip()
        auth_location = f"{auth_location}, {state}" if auth_location else state

    personal_info = {
        "name": auth_name or (parsed_personal.get("name") or ""),
        "email": (getattr(current_user, "email", None) or "").strip()
        or (parsed_personal.get("email") or ""),
        "phone": auth_phone or (parsed_personal.get("phone") or ""),
        "location": auth_location or (parsed_personal.get("location") or ""),
    }
    summary = normalized.get("summary")

    if not summary:
        top_skills = profile_view.skill_names(skills[:5])

        person_name = personal_info.get("name") if isinstance(personal_info, dict) else None
        if person_name and top_skills:
            summary = f"{person_name} with skills in {', '.join(top_skills)}."
        elif top_skills:
            summary = (
                f"Parsed skills include {', '.join(top_skills)}."
                if resume_filename
                else f"Skills include {', '.join(top_skills)}."
            )
        elif resume_filename and person_name:
            summary = f"{person_name}'s resume has been parsed successfully."
        elif resume_filename:
            summary = "Resume parsed successfully."
        else:
            summary = None

    profile_pic = getattr(current_user, "profile_picture_url", None)
    if profile_pic:
        from .media import avatar_public_url

        profile_pic = avatar_public_url(current_user.id)

    return {
        "applicant_id": applicant.applicant_id,
        "id": applicant.id,
        "display_name": applicant.display_name or current_user.name,
        "skills": skills,
        "education": get_list("education"),
        "experience": get_list("experience"),
        "projects": get_list("projects"),
        "certifications": get_list("certifications"),
        "jee_rank": normalized.get("jee_rank"),
        "summary": summary,
        "personal_info": personal_info,
        "resume_filename": resume_filename,
        "primary_resume_id": primary_resume_id,
        "profile_picture_url": profile_pic,
        "llm_provenance": parsed.llm_provenance
        if isinstance(parsed.llm_provenance, dict)
        else None,
        "parse_status": parsed.parse_status,
        "parse_updated_at": parsed.updated_at.isoformat() if parsed.updated_at else None,
        "needs_review": bool(parsed.needs_review),
    }


@router.get("/api/student/profile")
def get_student_profile(current_user=Depends(get_current_user), db: Session = Depends(get_db)):
    """Get student resume profile with parsed data.

    Identifier contract (AGENTS.md #1): ``applicant_id`` is the opaque
    ``app_<32 hex>`` string the API exposes; the integer ``applicants.id`` is
    returned separately as ``id`` for callers that need the DB key.
    """

    # Always use the latest applicant record linked to this user. `with_parsed` keeps the
    # parsed record in the same round trip — this handler serialises it below.
    applicant = latest_applicant_for_user(db, current_user.id, with_parsed=True)

    if not applicant:
        # Return empty profile structure if no applicant found
        return {
            "applicant_id": None,
            "id": None,
            "skills": [],
            "education": [],
            "experience": [],
            "projects": [],
            "certifications": [],
            "jee_rank": None,
            "llm_provenance": None,
            "parse_status": None,
            "parse_updated_at": None,
            "needs_review": False,
        }

    return _build_student_profile_response(applicant, applicant.parsed_record, current_user, db)


@router.patch("/api/student/profile", response_model=StudentProfileResponse)
def update_student_profile(
    request: Request,
    payload: StudentProfileUpdateRequest,
    current_user: User = Depends(require_role("student")),
    db: Session = Depends(get_db),
):
    """Create or update the student's profile sections in ``LLMParsedRecord.normalized``.

    Supports manual onboarding without an uploaded resume by upserting the
    ``Applicant``, ``CreditAccount``, and ``LLMParsedRecord`` rows when absent.
    Leaves ``Applicant.candidate_profile`` untouched (owned by AI Guru).
    Refreshes embeddings synchronously and triggers recommendation generation only
    when the applicant is not in the 24-hour recommendation cooldown.
    """
    rate_limit(request, max_requests=10, window=60, key=f"user:{current_user.id}")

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

    parsed = applicant.parsed_record
    created_parsed = False
    if parsed is None:
        created_parsed = True
        parsed = LLMParsedRecord(
            applicant_id=applicant.id,
            raw_llm_output={"source": "manual"},
            normalized={},
            parse_status=PARSE_STATUS_ACCEPTED,
            needs_review=False,
        )
        db.add(parsed)

    normalized: dict[str, Any] = dict(parsed.normalized or {})
    edited_fields: list[str] = []

    if payload.personal is not None:
        edited_fields.append("personal")
        existing_personal = dict(profile_view.personal(normalized))
        if payload.personal.name is not None:
            cleaned_name = clean_profile_text(payload.personal.name, max_length=200)
            existing_personal["name"] = cleaned_name
            user.name = cleaned_name
            if cleaned_name:
                applicant.display_name = cleaned_name
        if payload.personal.email is not None:
            existing_personal["email"] = clean_profile_text(payload.personal.email, max_length=255)
        elif not existing_personal.get("email") and user.email:
            existing_personal["email"] = user.email
        if payload.personal.phone is not None:
            cleaned_phone = clean_profile_text(payload.personal.phone, max_length=20)
            existing_personal["phone"] = cleaned_phone
            user.phone = cleaned_phone or None
        if payload.personal.location is not None:
            cleaned_location = clean_profile_text(payload.personal.location, max_length=200)
            existing_personal["location"] = cleaned_location
            city, state = _split_location(cleaned_location)
            applicant.location_city = city[:100]
            applicant.location_state = state[:100] if state else None
        normalized["personal"] = existing_personal

    if payload.skills is not None:
        edited_fields.append("skills")
        cleaned_skills: list[str] = []
        seen_skills = set()
        for entry in payload.skills:
            raw_name = entry.get("name", "") if isinstance(entry, dict) else entry
            cleaned_name = clean_profile_text(str(raw_name), max_length=120)
            if cleaned_name and cleaned_name.lower() not in seen_skills:
                seen_skills.add(cleaned_name.lower())
                cleaned_skills.append(cleaned_name)
        normalized["skills"] = cleaned_skills

    if payload.education is not None:
        edited_fields.append("education")
        normalized["education"] = _clean_profile_entries(
            payload.education,
            _existing_list(normalized, "education"),
            ("institution",),
            max_length=1000,
            missing_detail="Education institution must not be blank",
        )

    if payload.experience is not None:
        edited_fields.append("experience")
        normalized["experience"] = _clean_profile_entries(
            payload.experience,
            _existing_list(normalized, "experience"),
            ("title", "company"),
            max_length=2000,
            missing_detail="Experience title and company must not be blank",
        )

    if payload.projects is not None:
        edited_fields.append("projects")
        normalized["projects"] = [
            _clean_nested_dict(item, max_length=2000) for item in payload.projects
        ]

    if payload.certifications is not None:
        edited_fields.append("certifications")
        cleaned_certs: list[Any] = []
        for item in payload.certifications:
            if isinstance(item, dict):
                cleaned_certs.append(_clean_nested_dict(item, max_length=500))
            else:
                text = clean_profile_text(str(item), max_length=500)
                if text:
                    cleaned_certs.append(text)
        normalized["certifications"] = cleaned_certs

    if payload.summary is not None:
        edited_fields.append("summary")
        normalized["summary"] = clean_profile_text(payload.summary, max_length=3000)

    now = utcnow()
    existing_provenance = (
        dict(parsed.llm_provenance) if isinstance(parsed.llm_provenance, dict) else {}
    )
    existing_provenance.update(
        {
            "source": existing_provenance.get("source")
            or ("manual" if created_parsed else "resume"),
            "manual_edit": True,
            "manual_edited_at": now.isoformat(),
            "edited_fields": sorted(edited_fields),
        }
    )

    parsed.normalized = normalized
    parsed.llm_provenance = existing_provenance
    parsed.needs_review = False
    parsed.parse_status = PARSE_STATUS_ACCEPTED
    parsed.updated_at = now
    applicant.updated_at = now

    db.commit()
    db.refresh(applicant)
    db.refresh(parsed)

    # Synchronous embedding and recommendation refresh (never post-response BackgroundTasks).
    # The shared per-applicant lock also coordinates with the async recommendation refresh route.
    with _recommendation_lock(applicant.id):
        try:
            from ..recommendation.precompute import ensure_applicant_embeddings

            ensure_applicant_embeddings(applicant, db)
        except Exception as exc:
            logger.warning("Applicant embedding precompute failed after profile edit: %s", exc)

        try:
            from ..embedding_tasks import generate_recommendations_task
            from .recommendations import cooldown_state

            db.commit()
            _last_computed, in_cooldown, _expires_at = cooldown_state(applicant.id, db)
            if not in_cooldown:
                generate_recommendations_task(None, applicant.id)
        except Exception as exc:
            logger.warning("Recommendation refresh failed after profile edit: %s", exc)

    return _build_student_profile_response(applicant, parsed, user, db)


@router.get("/api/student/resume/scorecard")
def get_student_resume_scorecard(
    job_id: int | None = None,
    current_user=Depends(require_role("student")),
    db: Session = Depends(get_db),
):
    """Calculate and return the student's ATS Resume Score Card"""
    from ..resume.ats_scorer import score_resume

    # Fetch current student's applicant record
    applicant = latest_applicant_for_user(db, current_user.id)
    if not applicant:
        raise HTTPException(
            status_code=404, detail="Applicant profile not found. Please upload a resume first."
        )

    parsed = db.scalars(
        select(LLMParsedRecord).where(LLMParsedRecord.applicant_id == applicant.id)
    ).first()
    if not parsed:
        raise HTTPException(
            status_code=404, detail="No parsed resume data found. Please parse your resume first."
        )

    normalized = parsed.normalized or {}

    job_skills = None
    target_job_title = "General Market Demand"
    if job_id:
        # A scorecard must not leak the skill set of a hidden job. Use the one
        # sanctioned visibility predicate (approved **and** unexpired) rather
        # than a bare id lookup: a pending or expired job answers 404 exactly
        # like the job detail and apply routes do.
        job = db.scalars(
            select(Job).where(Job.id == job_id, *active_job_criteria(utcnow()))
        ).first()
        if job is None:
            raise HTTPException(status_code=404, detail="Job not found or not available")
        job_skills = job.required_skills or []
        target_job_title = job.title

    result = score_resume(parsed_data=normalized, job_skills=job_skills, db=db)
    result["target_job_title"] = target_job_title
    result["job_id"] = job_id

    return result


@router.get("/api/student/resumes", response_model=ResumeListResponse)
def list_student_resumes(
    current_user=Depends(require_role("student")),
    db: Session = Depends(get_db),
):
    """List all active resumes in the current student's document library."""
    applicant = latest_applicant_for_user(db, current_user.id)
    if not applicant:
        return ResumeListResponse(resumes=[], total=0, max_resumes=MAX_RESUMES_PER_APPLICANT)

    uploads_list = list(
        db.scalars(
            select(Upload)
            .where(
                Upload.applicant_id == applicant.id,
                Upload.file_type == "resume",
                Upload.archived_at.is_(None),
            )
            .order_by(Upload.is_primary.desc(), Upload.created_at.desc(), Upload.id.desc())
        ).all()
    )
    if not uploads_list:
        return ResumeListResponse(resumes=[], total=0, max_resumes=MAX_RESUMES_PER_APPLICANT)

    upload_ids = [row.id for row in uploads_list]
    counts = dict(
        db.execute(
            select(JobApplication.upload_id, func.count(JobApplication.id))
            .where(JobApplication.upload_id.in_(upload_ids))
            .group_by(JobApplication.upload_id)
        ).all()
    )
    items = [_serialize_resume_item(row, int(counts.get(row.id, 0))) for row in uploads_list]
    return ResumeListResponse(
        resumes=items,
        total=len(items),
        max_resumes=MAX_RESUMES_PER_APPLICANT,
    )


@router.patch("/api/student/resumes/{upload_id}", response_model=ResumeItemResponse)
def update_student_resume(
    upload_id: int,
    payload: ResumeUpdateRequest,
    current_user=Depends(require_role("student")),
    db: Session = Depends(get_db),
):
    """Rename a resume label and/or promote it to be the student's primary resume."""
    applicant = latest_applicant_for_user(db, current_user.id)
    target = db.scalars(
        select(Upload)
        .where(Upload.id == upload_id, Upload.file_type == "resume", Upload.archived_at.is_(None))
        .limit(1)
    ).first()
    if not target:
        raise HTTPException(status_code=404, detail="Resume not found")
    if not applicant or target.applicant_id != applicant.id:
        raise HTTPException(
            status_code=403,
            detail="Access denied. You can only manage your own resumes.",
        )

    if payload.label is not None:
        target.label = payload.label

    if payload.is_primary is True:
        db.execute(
            update(Upload)
            .where(
                Upload.applicant_id == applicant.id,
                Upload.file_type == "resume",
                Upload.archived_at.is_(None),
                Upload.id != target.id,
            )
            .values(is_primary=False)
            .execution_options(synchronize_session=False)
        )
        target.is_primary = True

    db.commit()
    db.refresh(target)
    app_count = (
        db.scalar(
            select(func.count(JobApplication.id)).where(JobApplication.upload_id == target.id)
        )
        or 0
    )
    return _serialize_resume_item(target, int(app_count))


def _retarget_resume_metadata_pointer(applicant: Applicant, replacement: Upload | None) -> None:
    """Best-effort: keep metadata.json's resume_file on the promoted primary."""
    if replacement is None:
        return
    try:
        from ..core.storage import get_storage_client

        storage_client = get_storage_client()
        metadata_key = f"resumes/{applicant.applicant_id}/{METADATA_FILE_NAME}"
        raw = storage_client.read_bytes(metadata_key)
        if not raw:
            return
        metadata = json.loads(raw)
        if not isinstance(metadata, dict):
            return
        metadata["resume_file"] = replacement.storage_path
        if replacement.file_hash:
            metadata["resume_hash"] = replacement.file_hash
        storage_client.upload_fileobj(
            io.BytesIO(json.dumps(metadata, indent=2).encode("utf-8")), metadata_key
        )
    except Exception as exc:  # noqa: BLE001
        logger.warning("Could not retarget resume metadata pointer: %s", exc)


@router.delete("/api/student/resumes/{upload_id}", response_model=ResumeDeleteResponse)
def delete_student_resume(
    upload_id: int,
    current_user=Depends(require_role("student")),
    db: Session = Depends(get_db),
):
    """Remove a resume from the active library.

    Soft-archives the row (keeping the stored file intact) when any historical
    ``JobApplication`` references it; hard-deletes the row and best-effort prunes
    the stored object otherwise. Promotes the newest remaining active resume to
    primary if the primary resume was removed.
    """
    applicant = latest_applicant_for_user(db, current_user.id)
    target = db.scalars(
        select(Upload)
        .where(Upload.id == upload_id, Upload.file_type == "resume", Upload.archived_at.is_(None))
        .limit(1)
    ).first()
    if not target:
        raise HTTPException(status_code=404, detail="Resume not found")
    if not applicant or target.applicant_id != applicant.id:
        raise HTTPException(
            status_code=403,
            detail="Access denied. You can only manage your own resumes.",
        )

    was_primary = bool(target.is_primary)
    storage_path = target.storage_path
    ref_count = (
        db.scalar(
            select(func.count(JobApplication.id)).where(JobApplication.upload_id == target.id)
        )
        or 0
    )

    if ref_count > 0:
        target.archived_at = utcnow()
        target.is_primary = False
        archived = True
    else:
        db.delete(target)
        archived = False

    new_primary_id: int | None = None
    replacement_upload: Upload | None = None
    if was_primary:
        replacement = db.scalars(
            select(Upload)
            .where(
                Upload.applicant_id == applicant.id,
                Upload.file_type == "resume",
                Upload.archived_at.is_(None),
                Upload.id != upload_id,
            )
            .order_by(Upload.created_at.desc(), Upload.id.desc())
            .limit(1)
        ).first()
        if replacement is not None:
            replacement.is_primary = True
            replacement_upload = replacement
            new_primary_id = replacement.id

    db.commit()

    if was_primary:
        _retarget_resume_metadata_pointer(applicant, replacement_upload)

    if not archived and storage_path:
        still_referenced = (
            db.scalars(
                select(Upload.id).where(Upload.storage_path == storage_path).limit(1)
            ).first()
            is not None
        )
        if not still_referenced:
            try:
                from ..core.storage import get_storage_client

                get_storage_client().delete_file(storage_path)
            except Exception as exc:  # noqa: BLE001
                logger.warning("Could not delete resume file %s: %s", storage_path, exc)

    return ResumeDeleteResponse(
        status="ok",
        deleted_id=upload_id,
        archived=archived,
        new_primary_id=new_primary_id,
    )


@router.post("/api/student/resume/preview-token")
def mint_resume_preview_token(
    upload_id: int | None = Query(None),
    current_user=Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Mint a short-lived (5-min) single-purpose token for resume preview embeds.

    ``<img>``/``<iframe>`` tags cannot send an Authorization header, so the SPA
    fetches this token with its normal Bearer auth and appends it as
    ``/api/student/resume/preview?token=<preview-token>``. Long-lived session
    JWTs are NOT accepted in the URL.
    """
    applicant = latest_applicant_for_user(db, current_user.id)
    if not applicant:
        if upload_id is not None:
            exists = db.scalars(
                select(Upload.id)
                .where(Upload.id == upload_id, Upload.file_type == "resume")
                .limit(1)
            ).first()
            if exists:
                raise HTTPException(
                    status_code=403,
                    detail="Access denied. You can only access your own resumes.",
                )
        raise HTTPException(status_code=404, detail="No resume uploaded yet")

    _resolve_owned_resume(db, applicant, upload_id, allow_archived=True)

    from ..auth import create_access_token as _create_token

    preview_token = _create_token(
        data={"sub": str(current_user.id), "purpose": "resume_preview"},
        expires_delta=dt.timedelta(minutes=5),
    )
    return {"preview_token": preview_token, "expires_in_seconds": 300}


@router.get("/api/student/resume/preview")
def preview_resume(
    request: Request,
    token: str | None = Query(None),
    download: bool = Query(False),
    upload_id: int | None = Query(None),
    current_user=Depends(get_current_user_allow_preview),
    db: Session = Depends(get_db),
):
    """Get a preview of the student's uploaded resume (GCS redirect or local file response)

    Authentication: Authorization Bearer header (preferred), or a short-lived
    purpose-bound preview token from POST /api/student/resume/preview-token
    via ``?token=``. Session JWTs in the query string are rejected — tokens in
    URLs leak into history, logs, and Referer headers.
    """
    from ..core.storage import get_storage_client

    # Authenticate: either via Bearer header or via a preview-scoped ?token=.
    # A download is a Bearer-only action: a purpose-bound preview token is for
    # embedding in an <iframe>, not for pulling a private resume from a URL.
    if download and token and not current_user:
        raise HTTPException(status_code=401, detail="Unauthorized")

    user = current_user
    if not user and token:
        try:
            from ..auth import _token_is_revoked

            payload = decode_access_token(token)
            if payload.get("purpose") != "resume_preview":
                raise HTTPException(
                    status_code=401,
                    detail="Session tokens are not accepted in the URL. "
                    "Use the Authorization header, or mint a preview token "
                    "via POST /api/student/resume/preview-token.",
                )
            user_id_raw = payload.get("sub")
            if user_id_raw:
                user_id = int(user_id_raw)
                candidate = db.scalars(select(User).where(User.id == user_id)).first()
                if (
                    candidate is not None
                    and getattr(candidate, "is_active", True)
                    and not _token_is_revoked(payload, candidate)
                ):
                    user = candidate
        except HTTPException:
            raise
        except Exception as exc:
            # A signed-but-malformed grant (e.g. a non-integer `sub`) is an
            # anonymous caller, not a server bug: log the reason and fall
            # through to the 401 below. The path comes from the injected
            # Request — the old bare `request` name raised NameError here and
            # turned a bad token into a 500.
            logger.debug("Preview token rejected on %s: %s", request.url.path, exc)

    if not user:
        raise HTTPException(status_code=401, detail="Unauthorized")

    applicant = latest_applicant_for_user(db, user.id)
    if not applicant:
        if upload_id is not None:
            exists = db.scalars(
                select(Upload.id)
                .where(Upload.id == upload_id, Upload.file_type == "resume")
                .limit(1)
            ).first()
            if exists:
                raise HTTPException(
                    status_code=403,
                    detail="Access denied. You can only access your own resumes.",
                )
        raise HTTPException(status_code=404, detail="Applicant profile not found")

    upload = _resolve_owned_resume(db, applicant, upload_id, allow_archived=True)

    # Check if the storage path is a local file path (from legacy database entries)
    is_local_path = (
        upload.storage_path.startswith("/")
        or "data/raw_files" in upload.storage_path
        or "data\\raw_files" in upload.storage_path
        or ":" in upload.storage_path
    )

    if settings.STORAGE_BACKEND == "gcs" and not is_local_path:
        storage_client = get_storage_client()
        signed_url = storage_client.get_file_url(upload.storage_path, expires_in=900)
        return RedirectResponse(url=signed_url)
    else:
        # Local path
        local_path = Path(upload.storage_path)
        if not local_path.exists():
            # Fallback to check if it's relative to base path
            local_path = Path(settings.FILE_STORAGE_PATH) / upload.storage_path

        if not local_path.exists():
            if settings.STORAGE_BACKEND == "gcs":
                try:
                    storage_client = get_storage_client()
                    signed_url = storage_client.get_file_url(upload.storage_path, expires_in=900)
                    return RedirectResponse(url=signed_url)
                except Exception as exc:
                    # The object may be missing in GCS; the local path already missed, so this
                    # is the last lookup. Log the reason rather than reporting a bare 404.
                    logger.warning("GCS signed URL failed for upload %s: %s", upload.id, exc)
            raise HTTPException(status_code=404, detail="Resume file not found on server")

        # Determine media type/content type (PDF, docx, etc.)
        suffix = local_path.suffix.lower()
        media_type = "application/pdf"
        if suffix == ".docx":
            media_type = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        elif suffix == ".doc":
            media_type = "application/msword"
        elif suffix in [".png", ".jpg", ".jpeg"]:
            media_type = f"image/{suffix[1:]}"
        elif suffix == ".txt":
            media_type = "text/plain"

        disposition = "attachment" if download else "inline"
        filename = upload.file_name or Path(upload.storage_path).name or "resume"
        header = f'{disposition}; filename="{filename}"' if download else disposition
        return FileResponse(
            path=str(local_path), media_type=media_type, headers={"Content-Disposition": header}
        )


# ============================================================
# STUDENT PROFILE ENDPOINT
# ============================================================


@router.get("/api/student/applicant")
def get_current_student_applicant(
    current_user=Depends(require_role("student")), db: Session = Depends(get_db)
):
    """Get the current student's applicant profile (DB id, applicant_id, etc)"""
    # Always resolve to the latest applicant row for this user so dashboard
    # recommendations use the most recent parsed resume/profile data.
    applicant = latest_applicant_for_user(db, current_user.id)
    if not applicant:
        raise HTTPException(
            status_code=404, detail="Applicant profile not found. Please upload your resume."
        )
    return {
        "id": getattr(applicant, "id"),
        "applicant_id": getattr(applicant, "applicant_id"),
        "display_name": getattr(applicant, "display_name"),
        "location_city": getattr(applicant, "location_city"),
        "location_state": getattr(applicant, "location_state"),
        "country": getattr(applicant, "country"),
        "created_at": (
            getattr(applicant, "created_at").isoformat()
            if getattr(applicant, "created_at", None) is not None
            else None
        ),
    }


def _serialize_student_application(app, job, employer, upload, external_source) -> dict:
    now = utcnow()
    active = bool(job.status == "approved" and (job.expires_at is None or job.expires_at > now))
    if getattr(job, "source_type", "internal") == "external":
        active = bool(
            active
            and external_source is not None
            and external_source.is_active
            and external_source.is_india_eligible
        )
    return {
        "id": app.id,
        "application_id": app.id,
        "job_id": job.id,
        "job_title": job.title,
        "company": employer.company_name if employer is not None else "Unknown",
        "company_id": job.employer_id,
        "source_type": getattr(job, "source_type", "internal") or "internal",
        "apply_url": external_source.apply_url if external_source is not None else None,
        "cover_letter": app.cover_letter,
        "notes": app.notes,
        "status": app.status,
        "clicked_at": app.clicked_at.isoformat() if app.clicked_at else None,
        "applied_at": app.applied_at.isoformat() if app.applied_at else None,
        "updated_at": app.updated_at.isoformat() if app.updated_at else None,
        "job_is_active": active,
        "is_active": active,
        "experience_tier": getattr(job, "experience_tier", "unknown"),
        "location_city": job.location_city,
        "location_state": job.location_state,
        "work_type": job.work_type,
        "upload_id": app.upload_id,
        "resume_label": (
            (upload.label or "").strip() or default_resume_label(upload.file_name)
            if upload is not None
            else None
        ),
        "resume_filename": upload.file_name if upload is not None else None,
    }


def _list_student_applications(db: Session, current_user, status_filter: str | None = None) -> dict:
    applicant = latest_applicant_for_user(db, current_user.id)
    owner_conditions = [JobApplication.user_id == current_user.id]
    if applicant is not None:
        owner_conditions.append(JobApplication.applicant_id == applicant.id)

    stmt = (
        select(JobApplication, Job, Employer, Upload, ExternalJobSource)
        .join(Job, JobApplication.job_id == Job.id)
        .outerjoin(Employer, Job.employer_id == Employer.id)
        .outerjoin(Upload, JobApplication.upload_id == Upload.id)
        .outerjoin(ExternalJobSource, ExternalJobSource.job_id == Job.id)
        .where(or_(*owner_conditions))
    )
    if status_filter:
        normalized = "in_progress" if status_filter == "clicked" else status_filter
        stmt = stmt.where(JobApplication.status == normalized)
    rows = db.execute(
        stmt.order_by(JobApplication.updated_at.desc(), JobApplication.id.desc())
    ).all()
    result = [
        _serialize_student_application(app, job, employer, upload, external_source)
        for app, job, employer, upload, external_source in rows
    ]
    return {"applications": result, "total": len(result)}


@router.get("/api/student/applications/jobs")
def get_student_job_applications(
    current_user=Depends(require_role("student")), db: Session = Depends(get_db)
):
    """Get all tracked applications (internal and external) for the current student."""
    return _list_student_applications(db, current_user)


@router.get("/api/me/applications")
def get_my_applications(
    status_filter: str | None = Query(default=None, alias="status"),
    current_user=Depends(require_role("student")),
    db: Session = Depends(get_db),
):
    """Unified application tracker feed, including closed listings and no-resume rows."""
    if status_filter is not None:
        status_filter = status_filter.strip().lower()
        if status_filter not in {
            "saved",
            "in_progress",
            "clicked",
            "applied",
            "under_review",
            "shortlisted",
            "interviewing",
            "offered",
            "accepted",
            "declined",
            "rejected",
            "withdrawn",
        }:
            raise HTTPException(status_code=400, detail="Invalid application status filter")
    return _list_student_applications(db, current_user, status_filter=status_filter)


@router.patch("/api/jobs/{job_id}/application")
def upsert_external_job_application(
    job_id: int,
    payload: dict[str, Any] = Body(...),
    db: Session = Depends(get_db),
    current_user=Depends(require_role("student")),
):
    """Manually update a tracked external application status and/or notes."""
    job = db.scalars(select(Job).where(Job.id == job_id)).first()
    if not job:
        raise HTTPException(status_code=404, detail="Job not found")
    if getattr(job, "source_type", "internal") != "external":
        raise HTTPException(
            status_code=400,
            detail="Use the student application status endpoint for internal jobs.",
        )

    valid_statuses = {
        "saved",
        "in_progress",
        "applied",
        "interviewing",
        "offered",
        "rejected",
        "withdrawn",
        "accepted",
        "declined",
    }
    raw_status = payload.get("status")
    new_status = str(raw_status).strip().lower() if raw_status is not None else None
    if new_status is not None and new_status not in valid_statuses:
        raise HTTPException(
            status_code=400,
            detail=("Invalid status. Must be one of: " + ", ".join(sorted(valid_statuses))),
        )
    if "notes" in payload:
        notes = payload.get("notes")
        if notes is not None:
            notes = str(notes).strip()
            if len(notes) > 4000:
                raise HTTPException(
                    status_code=400, detail="Notes must be 4000 characters or fewer"
                )
            notes = notes or None
    else:
        notes = None

    now = utcnow()
    application = db.scalars(
        select(JobApplication).where(
            JobApplication.user_id == current_user.id,
            JobApplication.job_id == job_id,
        )
    ).first()
    if application is None:
        if new_status is None:
            raise HTTPException(status_code=404, detail="Application not found")
        applicant = latest_applicant_for_user(db, current_user.id)
        application = JobApplication(
            user_id=current_user.id,
            applicant_id=applicant.id if applicant is not None else None,
            job_id=job_id,
            status=new_status,
            notes=notes,
            applied_at=now if new_status == "applied" else None,
        )
        db.add(application)
    else:
        if new_status is not None:
            application.status = new_status
            if new_status == "applied" and application.applied_at is None:
                application.applied_at = now
        if "notes" in payload:
            application.notes = notes
        application.updated_at = now
    try:
        db.commit()
    except Exception:
        db.rollback()
        raise
    db.refresh(application)
    return {
        "id": application.id,
        "application_id": application.id,
        "job_id": application.job_id,
        "status": application.status,
        "notes": application.notes,
        "clicked_at": application.clicked_at.isoformat() if application.clicked_at else None,
        "applied_at": application.applied_at.isoformat() if application.applied_at else None,
        "updated_at": application.updated_at.isoformat() if application.updated_at else None,
    }


@router.patch("/api/student/applications/{application_id}/status")
def update_student_job_application_status(
    application_id: int,
    status: str = Body(...),
    db: Session = Depends(get_db),
    current_user=Depends(require_role("student")),
):
    """Allows students to accept/decline offers or withdraw their applications"""
    applicant = latest_applicant_for_user(db, current_user.id)
    if not applicant:
        raise HTTPException(status_code=404, detail="Applicant profile not found")

    application = db.scalars(
        select(JobApplication).where(
            JobApplication.id == application_id,
            or_(
                JobApplication.applicant_id == applicant.id,
                JobApplication.user_id == current_user.id,
            ),
        )
    ).first()
    if not application:
        raise HTTPException(status_code=404, detail="Application not found")

    valid_statuses = ["accepted", "declined", "withdrawn"]
    if status not in valid_statuses:
        raise HTTPException(
            status_code=400,
            detail="Invalid status. Students can only update status to: accepted, declined, or withdrawn",
        )

    old_status = getattr(application, "status", "applied")

    # Simple validation: can only accept/decline if status was 'offered'
    # or withdraw at any non-terminal state
    if status in ("accepted", "declined") and old_status != "offered":
        # The request is well-formed but conflicts with the row's current state.
        raise HTTPException(
            status_code=409, detail="Can only accept or decline when an offer is active"
        )

    # An accepted/declined/rejected decision is terminal: it cannot be withdrawn.
    # Without this guard a student could undo a finalized offer or employer decision.
    # The conflict is about the row's state, so it is a 409.
    if status == "withdrawn" and old_status in ("accepted", "declined", "rejected"):
        raise HTTPException(
            status_code=409,
            detail="Cannot withdraw an application that is already accepted, declined, or rejected",
        )

    application.status = status  # type: ignore
    application.updated_at = utcnow()  # type: ignore
    db.commit()

    # Audit log
    try:
        audit = AuditLog(
            action="student_application_status_update",
            target_type="JobApplication",
            target_id=application_id,
            user_id=current_user.id,
            details={"old_status": old_status, "new_status": status, "applicant_id": applicant.id},
        )
        db.add(audit)
        db.commit()
    except Exception as e:
        logger.warning(f"Failed to create audit log: {e}")

    return {"status": "success", "message": f"Application status updated to {status}"}
