# pyright: reportGeneralTypeIssues=false, reportOptionalMemberAccess=false, reportAttributeAccessIssue=false
"""API routes split out of the former monolithic app module (paths/methods unchanged)."""

import copy
import datetime as dt
import io
import json
import logging
from pathlib import Path
from types import SimpleNamespace
from typing import Annotated, Any
from uuid import uuid4

from fastapi import APIRouter, Body, Depends, HTTPException, Query, Request, Response, status
from fastapi.responses import FileResponse, RedirectResponse
from sqlalchemy import func, or_, select, update
from sqlalchemy.orm import Session, load_only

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
from ..db.helpers import (
    active_job_criteria,
    active_resumes_for_applicant,
    latest_applicant_for_user,
    primary_active_resume_for_applicant,
)
from ..resume import profile_view
from ..resume.pdf_generator import generate_resume_pdf_with_meta
from ..resume.pointer import METADATA_FILE_NAME
from ..resume.uploads import UploadError, default_resume_label, store_generated_resume
from ..schemas import (
    STUDENT_APPLICATION_STATUSES,
    ResumeDeleteResponse,
    ResumeGenerateRequest,
    ResumeItemResponse,
    ResumeListResponse,
    ResumeUpdateRequest,
    StudentApplicationUpdate,
    StudentProfileResponse,
    StudentProfileUpdateRequest,
)
from .auth.session import clean_profile_text
from .deps import (
    DATA_ROOT,
    authorize_applicant_access,
    rate_limit,
    serialize_tracked_job_application,
)

logger = logging.getLogger(__name__)

router = APIRouter()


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


def _resolve_owned_resume(
    db: Session,
    applicant: Applicant | None,
    upload_id: int | None,
    *,
    allow_archived: bool = False,
    forbidden_detail: str = "Access denied. You can only access your own resumes.",
    missing_applicant_detail: str | None = None,
) -> Upload:
    """Resolve an owned resume by id, or fall back to the applicant's primary active resume."""
    if upload_id is None:
        if applicant is None:
            raise HTTPException(
                status_code=404,
                detail=missing_applicant_detail or "No resume uploaded yet",
            )
        upload = primary_active_resume_for_applicant(db, applicant.id)
        if not upload:
            raise HTTPException(status_code=404, detail="No resume uploaded yet")
        return upload

    upload = db.scalars(
        select(Upload).where(Upload.id == upload_id, Upload.file_type == "resume").limit(1)
    ).first()
    if not upload or (not allow_archived and upload.archived_at is not None):
        detail = (
            missing_applicant_detail
            if applicant is None and missing_applicant_detail is not None
            else "Resume not found"
        )
        raise HTTPException(status_code=404, detail=detail)
    if applicant is None or upload.applicant_id != applicant.id:
        raise HTTPException(status_code=403, detail=forbidden_detail)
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
    upload = primary_active_resume_for_applicant(db, applicant.id)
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
            "job_preferences": profile_view.job_preferences(applicant),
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
        auth_location = str(applicant.location_city).strip()
    if getattr(applicant, "location_state", None):
        state = str(applicant.location_state).strip()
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
        "job_preferences": profile_view.job_preferences(applicant),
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
def get_student_profile(
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(get_current_user)],
):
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
            "job_preferences": profile_view.default_job_preferences(),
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
    current_user: Annotated[User, Depends(require_role("student"))],
    db: Annotated[Session, Depends(get_db)],
):
    """Create or update the student's profile sections in ``LLMParsedRecord.normalized``.

    Supports manual onboarding without an uploaded resume by upserting the
    ``Applicant``, ``CreditAccount``, and ``LLMParsedRecord`` rows when absent.
    Leaves ``Applicant.candidate_profile`` untouched (owned by AI Guru).
    Reports ``recommendations_refresh_needed`` based on the 24-hour recommendation
    cooldown so the client can trigger a follow-up refresh request without holding
    this request's database session open.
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

    if payload.job_preferences is not None:
        edited_fields.append("job_preferences")
        prefs_input = payload.job_preferences
        supplied = prefs_input.model_fields_set
        merged_prefs = profile_view.job_preferences(applicant)
        if "target_roles" in supplied:
            cleaned_roles: list[str] = []
            seen_roles: set[str] = set()
            for raw_role in prefs_input.target_roles:
                role_text = clean_profile_text(str(raw_role), max_length=120)
                if role_text and role_text.lower() not in seen_roles:
                    seen_roles.add(role_text.lower())
                    cleaned_roles.append(role_text)
            merged_prefs["target_roles"] = cleaned_roles
        if "preferred_locations" in supplied:
            cleaned_locations: list[str] = []
            seen_locations: set[str] = set()
            for raw_loc in prefs_input.preferred_locations:
                loc_text = clean_profile_text(str(raw_loc), max_length=120)
                if loc_text and loc_text.lower() not in seen_locations:
                    seen_locations.add(loc_text.lower())
                    cleaned_locations.append(loc_text)
            merged_prefs["preferred_locations"] = cleaned_locations
            applicant.preferred_locations = list(cleaned_locations)
        if "work_types" in supplied:
            merged_prefs["work_types"] = list(prefs_input.work_types)
        if "experience_tiers" in supplied:
            merged_prefs["experience_tiers"] = list(prefs_input.experience_tiers)
        if "visa_sponsorship" in supplied:
            merged_prefs["visa_sponsorship"] = bool(prefs_input.visa_sponsorship)
        if "min_salary" in supplied:
            raw_salary = prefs_input.min_salary
            cleaned_salary = (
                clean_profile_text(raw_salary, max_length=100) if raw_salary is not None else ""
            )
            merged_prefs["min_salary"] = cleaned_salary or None
        applicant.job_preferences = merged_prefs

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

    recommendations_refresh_needed = False
    try:
        from .recommendations import cooldown_state

        _last_computed, in_cooldown, _expires_at = cooldown_state(applicant.id, db)
        recommendations_refresh_needed = not in_cooldown
    except Exception as exc:
        logger.warning("Cooldown state check failed after profile edit: %s", exc)

    response = _build_student_profile_response(applicant, parsed, user, db)
    response["recommendations_refresh_needed"] = recommendations_refresh_needed
    return response


@router.get("/api/student/resume/scorecard")
def get_student_resume_scorecard(
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
    job_id: int | None = None,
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
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
):
    """List all active resumes in the current student's document library."""
    applicant = latest_applicant_for_user(db, current_user.id)
    if not applicant:
        return ResumeListResponse(resumes=[], total=0, max_resumes=MAX_RESUMES_PER_APPLICANT)

    uploads_list = active_resumes_for_applicant(db, applicant.id)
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


_TEMPLATE_LABELS = {
    "classic": "Classic ATS",
    "technical": "Technical",
    "clean_modern": "Clean Modern",
}


def _render_student_resume_pdf(
    db: Session,
    current_user: User,
    payload: ResumeGenerateRequest,
) -> tuple[Applicant, bytes, int]:
    """Validate ownership and render tailored PDF bytes + page count in memory."""
    applicant = latest_applicant_for_user(db, current_user.id, with_parsed=True)
    if applicant is None:
        raise HTTPException(
            status_code=404,
            detail="Applicant profile not found. Save your profile details before generating a PDF.",
        )

    authorize_applicant_access(db, current_user, applicant, employer_scoped=False)

    parsed = applicant.parsed_record
    has_structured_profile = parsed is not None and bool(parsed.normalized)
    if not has_structured_profile and payload.overrides is None:
        raise HTTPException(
            status_code=400,
            detail="Add profile details before generating a PDF resume.",
        )

    # Detach a plain-dict snapshot of the normalized profile before releasing
    # the transaction: PDF rendering runs with no DB connection held, so it must
    # never receive the ORM row or touch lazy attributes.
    normalized_snapshot = (
        copy.deepcopy(parsed.normalized)
        if parsed is not None and isinstance(parsed.normalized, dict)
        else {}
    )
    auth_location = ", ".join(
        part
        for part in (
            (getattr(applicant, "location_city", None) or "").strip(),
            (getattr(applicant, "location_state", None) or "").strip(),
        )
        if part
    )
    fallback_personal = {
        "name": (getattr(current_user, "name", None) or "").strip()
        or (applicant.display_name or "").strip(),
        "email": (getattr(current_user, "email", None) or "").strip(),
        "phone": (getattr(current_user, "phone", None) or "").strip(),
        "location": auth_location,
    }

    # Release the read transaction before CPU-bound PDF rendering so the DB
    # connection returns to the pool during ReportLab layout.
    db.rollback()

    try:
        pdf_bytes, page_count = generate_resume_pdf_with_meta(
            normalized_snapshot,
            template=payload.template,
            fallback_personal=fallback_personal,
            overrides=payload.overrides,
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    return applicant, pdf_bytes, page_count


@router.post("/api/student/resumes/preview")
def preview_student_resume_pdf(
    request: Request,
    payload: ResumeGenerateRequest,
    current_user: Annotated[User, Depends(require_role("student"))],
    db: Annotated[Session, Depends(get_db)],
):
    """Render a dry-run ATS PDF preview in memory without saving or consuming a library slot."""
    rate_limit(request, max_requests=30, window=300, key=f"resume_preview:user:{current_user.id}")

    _, pdf_bytes, page_count = _render_student_resume_pdf(db, current_user, payload)
    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={
            "X-Resume-Page-Count": str(page_count),
            "Content-Disposition": 'inline; filename="resume-preview.pdf"',
        },
    )


@router.post("/api/student/resumes/generate", response_model=ResumeItemResponse)
def generate_student_resume(
    request: Request,
    payload: ResumeGenerateRequest,
    current_user: Annotated[User, Depends(require_role("student"))],
    db: Annotated[Session, Depends(get_db)],
):
    """Render an ATS-friendly PDF resume from the student's profile and store it in the library."""
    rate_limit(request, max_requests=10, window=300, key=f"user:{current_user.id}")

    applicant, pdf_bytes, _ = _render_student_resume_pdf(db, current_user, payload)

    template_title = _TEMPLATE_LABELS.get(payload.template, "ATS")
    resolved_label = payload.label or f"{template_title} Resume"
    slug_base = (payload.file_name or resolved_label or "careersync_resume").strip()
    slug_clean = "_".join(slug_base.split())
    if not slug_clean.lower().endswith(".pdf"):
        slug_clean = f"{slug_clean}.pdf"

    try:
        upload = store_generated_resume(
            db=db,
            applicant=applicant,
            pdf_bytes=pdf_bytes,
            file_name=slug_clean,
            data_root=DATA_ROOT,
            label=resolved_label,
            set_as_primary=payload.set_as_primary,
        )
    except UploadError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc

    app_count = (
        db.scalar(
            select(func.count(JobApplication.id)).where(JobApplication.upload_id == upload.id)
        )
        or 0
    )
    return _serialize_resume_item(upload, int(app_count))


@router.patch("/api/student/resumes/{upload_id}", response_model=ResumeItemResponse)
def update_student_resume(
    upload_id: int,
    payload: ResumeUpdateRequest,
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
):
    """Rename a resume label and/or promote it to be the student's primary resume."""
    applicant = latest_applicant_for_user(db, current_user.id)
    target = _resolve_owned_resume(
        db,
        applicant,
        upload_id,
        allow_archived=False,
        forbidden_detail="Access denied. You can only manage your own resumes.",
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
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
):
    """Remove a resume from the active library.

    Soft-archives the row (keeping the stored file intact) when any historical
    ``JobApplication`` references it; hard-deletes the row and best-effort prunes
    the stored object otherwise. Promotes the newest remaining active resume to
    primary if the primary resume was removed.
    """
    applicant = latest_applicant_for_user(db, current_user.id)
    target = _resolve_owned_resume(
        db,
        applicant,
        upload_id,
        allow_archived=False,
        forbidden_detail="Access denied. You can only manage your own resumes.",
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
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(get_current_user)],
    upload_id: Annotated[int | None, Query()] = None,
):
    """Mint a short-lived (5-min) single-purpose token for resume preview embeds.

    ``<img>``/``<iframe>`` tags cannot send an Authorization header, so the SPA
    fetches this token with its normal Bearer auth and appends it as
    ``/api/student/resume/preview?token=<preview-token>``. Long-lived session
    JWTs are NOT accepted in the URL.
    """
    applicant = latest_applicant_for_user(db, current_user.id)
    _resolve_owned_resume(
        db,
        applicant,
        upload_id,
        allow_archived=True,
        missing_applicant_detail="No resume uploaded yet",
    )

    from ..auth import create_access_token as _create_token

    preview_token = _create_token(
        data={"sub": str(current_user.id), "purpose": "resume_preview"},
        expires_delta=dt.timedelta(minutes=5),
    )
    return {"preview_token": preview_token, "expires_in_seconds": 300}


@router.get("/api/student/resume/preview")
def preview_resume(
    request: Request,
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User | None, Depends(get_current_user_allow_preview)],
    token: Annotated[str | None, Query()] = None,
    download: Annotated[bool, Query()] = False,
    upload_id: Annotated[int | None, Query()] = None,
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
    upload = _resolve_owned_resume(
        db,
        applicant,
        upload_id,
        allow_archived=True,
        missing_applicant_detail="Applicant profile not found",
    )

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
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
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
        "id": applicant.id,
        "applicant_id": applicant.applicant_id,
        "display_name": applicant.display_name,
        "location_city": applicant.location_city,
        "location_state": applicant.location_state,
        "country": applicant.country,
        "created_at": (
            applicant.created_at.isoformat()
            if getattr(applicant, "created_at", None) is not None
            else None
        ),
    }


_JOB_APPLICATION_SERIALIZED_ATTRS = (
    "id",
    "job_id",
    "upload_id",
    "external_title",
    "external_company",
    "external_url",
    "salary_range",
    "interview_date",
    "student_notes",
    "cover_letter",
    "status",
    "notes",
    "clicked_at",
    "applied_at",
    "updated_at",
)
_JOB_SERIALIZED_ATTRS = (
    "employer_id",
    "title",
    "location_city",
    "location_state",
    "work_type",
    "status",
    "source_type",
    "experience_tier",
    "expires_at",
)
_EMPLOYER_SERIALIZED_ATTRS = ("company_name",)
_UPLOAD_SERIALIZED_ATTRS = ("label", "file_name")
_EXTERNAL_SOURCE_SERIALIZED_ATTRS = ("apply_url", "is_active", "is_india_eligible")

_STUDENT_APPLICATION_LOAD_OPTIONS = (
    load_only(
        JobApplication.id,
        JobApplication.job_id,
        JobApplication.upload_id,
        JobApplication.external_title,
        JobApplication.external_company,
        JobApplication.external_url,
        JobApplication.salary_range,
        JobApplication.interview_date,
        JobApplication.student_notes,
        JobApplication.cover_letter,
        JobApplication.status,
        JobApplication.notes,
        JobApplication.clicked_at,
        JobApplication.applied_at,
        JobApplication.updated_at,
        raiseload=True,
    ),
    load_only(
        Job.id,
        Job.employer_id,
        Job.title,
        Job.location_city,
        Job.location_state,
        Job.work_type,
        Job.status,
        Job.source_type,
        Job.experience_tier,
        Job.expires_at,
        raiseload=True,
    ),
    load_only(Employer.id, Employer.company_name, raiseload=True),
    load_only(Upload.id, Upload.label, Upload.file_name, raiseload=True),
    load_only(
        ExternalJobSource.job_id,
        ExternalJobSource.apply_url,
        ExternalJobSource.is_active,
        ExternalJobSource.is_india_eligible,
        raiseload=True,
    ),
)


def _student_application_base_select():
    return (
        select(JobApplication, Job, Employer, Upload, ExternalJobSource)
        .options(*_STUDENT_APPLICATION_LOAD_OPTIONS)
        .outerjoin(Job, JobApplication.job_id == Job.id)
        .outerjoin(Employer, Job.employer_id == Employer.id)
        .outerjoin(Upload, JobApplication.upload_id == Upload.id)
        .outerjoin(ExternalJobSource, ExternalJobSource.job_id == Job.id)
    )


def _snapshot_entity(entity: Any, attrs: tuple[str, ...]) -> SimpleNamespace | None:
    if entity is None:
        return None
    return SimpleNamespace(**{attr: getattr(entity, attr) for attr in attrs})


def _serialize_student_application(
    app: JobApplication,
    job: Job | SimpleNamespace | None = None,
    employer: Employer | SimpleNamespace | None = None,
    upload: Upload | SimpleNamespace | None = None,
    external_source: ExternalJobSource | SimpleNamespace | None = None,
) -> dict[str, Any]:
    now = utcnow()
    is_manual_external = app.job_id is None
    if job is not None:
        source_type = getattr(job, "source_type", "internal") or "internal"
        active = bool(job.status == "approved" and (job.expires_at is None or job.expires_at > now))
        if source_type == "external":
            active = bool(
                active
                and external_source is not None
                and external_source.is_active
                and external_source.is_india_eligible
            )
        job_title = job.title
        company = employer.company_name if employer is not None else "Unknown"
        company_id = job.employer_id
        apply_url = (
            external_source.apply_url
            if source_type == "external" and external_source is not None
            else None
        )
        experience_tier: str | None = getattr(job, "experience_tier", None) or "unknown"
        location_city = job.location_city
        location_state = job.location_state
        work_type = job.work_type
        job_is_active: bool | None = active
    else:
        source_type = "external"
        job_title = app.external_title
        company = app.external_company
        company_id = None
        apply_url = app.external_url
        experience_tier = None
        location_city = None
        location_state = None
        work_type = None
        job_is_active = None
    return {
        "id": app.id,
        "application_id": app.id,
        "job_id": app.job_id,
        "is_external": is_manual_external,
        "source_type": source_type,
        "job_title": job_title,
        "company": company,
        "company_id": company_id,
        "apply_url": apply_url,
        "cover_letter": app.cover_letter,
        "notes": app.notes,
        "status": app.status,
        "clicked_at": app.clicked_at.isoformat() if app.clicked_at else None,
        "applied_at": app.applied_at.isoformat() if app.applied_at else None,
        "updated_at": app.updated_at.isoformat() if app.updated_at else None,
        "job_is_active": job_is_active,
        "is_active": job_is_active,
        "experience_tier": experience_tier,
        "location_city": location_city,
        "location_state": location_state,
        "work_type": work_type,
        "external_url": app.external_url,
        "salary_range": app.salary_range,
        "interview_date": app.interview_date.isoformat() if app.interview_date else None,
        "student_notes": app.student_notes,
        "upload_id": app.upload_id,
        "resume_label": (
            (upload.label or "").strip() or default_resume_label(upload.file_name)
            if upload is not None
            else None
        ),
        "resume_filename": upload.file_name if upload is not None else None,
    }


def _list_student_applications(
    db: Session, current_user, status_filter: str | None = None
) -> dict[str, Any]:
    applicant = latest_applicant_for_user(db, current_user.id)
    owner_conditions = [JobApplication.user_id == current_user.id]
    if applicant is not None:
        owner_conditions.append(JobApplication.applicant_id == applicant.id)

    stmt = _student_application_base_select().where(or_(*owner_conditions))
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


def _validate_student_status_transition(old_status: str, new_status: str) -> None:
    if new_status not in STUDENT_APPLICATION_STATUSES:
        allowed = ", ".join(STUDENT_APPLICATION_STATUSES)
        raise HTTPException(
            status_code=400,
            detail=f"Invalid status. Allowed values: {allowed}",
        )

    if new_status in ("accepted", "declined") and old_status != "offered":
        raise HTTPException(
            status_code=409,
            detail="Can only accept or decline when an offer is active",
        )

    if new_status == "withdrawn" and old_status in ("accepted", "declined", "rejected"):
        raise HTTPException(
            status_code=409,
            detail="Cannot withdraw an application that is already accepted, declined, or rejected",
        )


@router.get("/api/student/applications/jobs")
def get_student_job_applications(
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
):
    """Get all tracked applications (internal and external) for the current student."""
    return _list_student_applications(db, current_user)


@router.get("/api/me/applications")
def get_my_applications(
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
    status_filter: Annotated[str | None, Query(alias="status")] = None,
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
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
    payload: Annotated[dict[str, Any], Body()],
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
        "under_review",
        "shortlisted",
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
    return serialize_tracked_job_application(application)


@router.patch("/api/student/applications/{application_id}/status")
def update_student_job_application_status(
    application_id: int,
    status: Annotated[str, Body()],
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
):
    """Allows students to update pipeline stage, accept/decline offers, or withdraw."""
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

    old_status = getattr(application, "status", "applied") or "applied"
    _validate_student_status_transition(old_status, status)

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


@router.patch("/api/student/applications/{application_id}")
def update_student_job_application(
    application_id: int,
    payload: StudentApplicationUpdate,
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
):
    """Update student tracking fields (interview date, salary, notes, stage) and external metadata."""
    applicant = latest_applicant_for_user(db, current_user.id)
    if not applicant:
        raise HTTPException(status_code=404, detail="Applicant profile not found")

    row = db.execute(
        _student_application_base_select().where(
            JobApplication.id == application_id,
            or_(
                JobApplication.applicant_id == applicant.id,
                JobApplication.user_id == current_user.id,
            ),
        )
    ).first()
    if not row:
        raise HTTPException(status_code=404, detail="Application not found")

    application, job, employer, upload, external_source = row
    fields_set = payload.model_fields_set
    is_external = application.job_id is None

    external_only_fields = {"external_title", "external_company", "external_url"}
    if not is_external and (fields_set & external_only_fields):
        raise HTTPException(
            status_code=400,
            detail="External job metadata can only be edited on external applications",
        )
    if "cover_letter" in fields_set:
        application.cover_letter = payload.cover_letter

    old_status = getattr(application, "status", "applied") or "applied"
    status_changed = False
    if "status" in fields_set and payload.status is not None and payload.status != old_status:
        _validate_student_status_transition(old_status, payload.status)
        application.status = payload.status  # type: ignore
        status_changed = True

    if "interview_date" in fields_set:
        application.interview_date = payload.interview_date
    if "salary_range" in fields_set:
        application.salary_range = payload.salary_range
    if "student_notes" in fields_set:
        application.student_notes = payload.student_notes

    if is_external:
        if "external_title" in fields_set:
            if payload.external_title is None:
                raise HTTPException(status_code=400, detail="Job title must not be blank")
            application.external_title = payload.external_title
        if "external_company" in fields_set:
            if payload.external_company is None:
                raise HTTPException(status_code=400, detail="Company name must not be blank")
            application.external_company = payload.external_company
        if "external_url" in fields_set:
            application.external_url = payload.external_url
    application.updated_at = utcnow()  # type: ignore

    if status_changed:
        db.add(
            AuditLog(
                action="student_application_status_update",
                target_type="JobApplication",
                target_id=application_id,
                user_id=current_user.id,
                details={
                    "old_status": old_status,
                    "new_status": application.status,
                    "applicant_id": applicant.id,
                },
            )
        )

    # Snapshot read-only joined entities before commit() expires them so
    # serialization does not trigger lazy reloads of deferred columns.
    job_snapshot = _snapshot_entity(job, _JOB_SERIALIZED_ATTRS)
    employer_snapshot = _snapshot_entity(employer, _EMPLOYER_SERIALIZED_ATTRS)
    upload_snapshot = _snapshot_entity(upload, _UPLOAD_SERIALIZED_ATTRS)
    external_source_snapshot = _snapshot_entity(external_source, _EXTERNAL_SOURCE_SERIALIZED_ATTRS)

    db.commit()
    db.refresh(application, attribute_names=_JOB_APPLICATION_SERIALIZED_ATTRS)

    return _serialize_student_application(
        application,
        job_snapshot,
        employer_snapshot,
        upload_snapshot,
        external_source_snapshot,
    )


@router.delete("/api/student/applications/{application_id}")
def delete_external_job_application(
    application_id: int,
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(require_role("student"))],
):
    """Delete an external job application owned by the current student."""
    applicant = latest_applicant_for_user(db, current_user.id)
    if not applicant:
        raise HTTPException(status_code=404, detail="Applicant profile not found")

    application = db.scalars(
        select(JobApplication).where(
            JobApplication.id == application_id, JobApplication.applicant_id == applicant.id
        )
    ).first()
    if not application:
        raise HTTPException(status_code=404, detail="Application not found")

    if application.job_id is not None:
        raise HTTPException(
            status_code=409,
            detail="Only external applications can be deleted; withdraw internal applications instead",
        )

    db.add(
        AuditLog(
            action="student_external_application_delete",
            target_type="JobApplication",
            target_id=application.id,
            user_id=current_user.id,
            details={
                "applicant_id": applicant.id,
                "external_title": application.external_title,
                "external_company": application.external_company,
            },
        )
    )
    db.delete(application)
    db.commit()

    return {"status": "success", "deleted_id": application_id}
