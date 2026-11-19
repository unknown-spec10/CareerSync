# pyright: reportAttributeAccessIssue=false
"""Resume upload lifecycle, storage layout and shared persistence for a completed parse.

The layout of an applicant's files lives here because "where does this applicant's
directory live" must have one answer: :func:`_applicant_dir` decides local-vs-GCS on
the write side and :func:`resolve_applicant_dir` applies that same decision plus the
legacy local fallback on the read side.

Two lifecycles live here because both are "what happens to a resume after the
request arrived", not routing concerns:

* :func:`store_upload` owns ``POST /api/upload/resume`` end to end — storage
  writes, hashing, the per-applicant duplicate policy, the applicant/upload
  upsert, the credit-account bootstrap and the parse dispatch. The route keeps
  only the checks that need the request's ``UploadFile`` objects (filename,
  extension, size) and maps this module's domain errors to responses. Nothing
  here raises ``HTTPException`` or builds an HTTP response.
* :func:`persist_parse_result` owns the write side of a parse. A parse can be
  started from two places: the background task
  (``embedding_tasks.parse_resume_task``, used by ``BackgroundTasks`` and by the
  deploy profile) and the synchronous ``POST /parse/{applicant_id}?sync=true``
  route. Historically each path had its own copy of the write logic and they
  disagreed — the route skipped the ``human_reviews`` row and the follow-up tasks —
  so the same upload produced different database state depending on how the parse
  was triggered. Both paths now call :func:`persist_parse_result`.

Only persistence lives here; parsing, the ``processing`` placeholder and the
embedding/recommendation chain stay in ``embedding_tasks.py``.
"""

from __future__ import annotations

import hashlib
import io
import json
import logging
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple
from uuid import uuid4

from fastapi import BackgroundTasks, UploadFile
from sqlalchemy.orm import Session

from ..config import (
    PARSE_STATUS_ACCEPTED,
    PARSE_STATUS_PENDING_REVIEW,
    settings,
)
from ..core import storage
from ..core.credit_service import CreditService
from ..core.interfaces import FileStorage
from ..db import Applicant, HumanReview, LLMParsedRecord, Upload
from ..db.helpers import latest_applicant_for_user
from ..utils import sanitize_filename
from . import profile_view

logger = logging.getLogger(__name__)


class UploadError(Exception):
    """A failed storage stage, carrying the response the route historically sent.

    The route maps this to ``HTTPException(status_code=..., detail=...)``; carrying the
    historical code and message on the exception (instead of raising ``HTTPException``
    here) keeps FastAPI out of this module's imports.
    """

    def __init__(self, status_code: int, detail: str) -> None:
        self.status_code = status_code
        self.detail = detail
        super().__init__(detail)


class ApplicantStorageMissing(Exception):
    """No stored files exist for an applicant the route already resolved.

    A domain error rather than an HTTP status: by the time the read side runs, the
    route has resolved and authorised the applicant row, so a missing *directory*
    is a storage inconsistency. ``routers/resume.py`` maps this to the 404
    (``applicant_id not found``) this helper used to raise directly.
    """

    def __init__(self, applicant_id: str) -> None:
        self.applicant_id = applicant_id
        super().__init__(f"No stored files for applicant {applicant_id}")


@dataclass(frozen=True)
class StoredUpload:
    """Everything the route needs to render its response, and nothing more.

    ``duplicate`` is set when this applicant already stored these exact bytes and
    their parse was accepted; ``upload`` is then the *prior* row, because no new
    ``uploads`` row is written. ``parse_task_id`` is ``None`` when the parse was
    not dispatched (``ASYNC_PARSE_ENABLED`` off, duplicate, or dispatch failed).
    """

    applicant: Applicant
    upload: Optional[Upload]
    resume_hash: str
    duplicate: bool
    parse_task_id: Optional[str] = None


def _applicant_dir(applicant_id: str, data_root: Path) -> str:
    """Storage location of one applicant's files, in the form the backend expects.

    The one owner of the local-vs-GCS path decision: GCS keys are POSIX under the
    bucket, local files live under ``FILE_STORAGE_PATH``. The parse dispatcher
    receives this same directory, so a stored file and the path handed to the
    parser can never disagree.
    """
    if settings.STORAGE_BACKEND == "gcs":
        return f"resumes/{applicant_id}"
    return str(data_root / "resumes" / applicant_id)


def resolve_applicant_dir(applicant_id: str, data_root: Path) -> str:
    """Locate an applicant's stored files, or raise :class:`ApplicantStorageMissing`.

    The read-side half of :func:`_applicant_dir`: the canonical layout first, then
    the legacy local layout (``<root>/<applicant_id>``, written before resumes moved
    under ``resumes/``). GCS has no legacy layout — the prefix listing is also the
    existence check. The route no longer re-derives either path, and the route (not
    this module) owns the HTTP answer for a missing directory.
    """
    if settings.STORAGE_BACKEND == "gcs":
        storage_client = storage.get_storage_client()
        if not storage_client.list_files(f"resumes/{applicant_id}/"):
            raise ApplicantStorageMissing(applicant_id)
        return _applicant_dir(applicant_id, data_root)

    new_path = Path(_applicant_dir(applicant_id, data_root))
    if new_path.exists():
        return str(new_path)
    legacy_path = data_root / applicant_id
    if legacy_path.exists():
        return str(legacy_path)
    raise ApplicantStorageMissing(applicant_id)


def _storage_path(applicant_id: str, file_name: str, data_root: Path) -> str:
    """Full storage location (key or absolute local path) of one applicant file."""
    directory = _applicant_dir(applicant_id, data_root)
    if settings.STORAGE_BACKEND == "gcs":
        return f"{directory}/{file_name}"
    return str(Path(directory) / file_name)


@dataclass(frozen=True)
class _StoredFiles:
    """Where one upload's resume landed, plus the hash of the bytes written."""

    file_name: str
    storage_path: str
    resume_hash: str


async def store_upload(
    *,
    db: Session,
    user_id: int,
    resume: UploadFile,
    data_root: Path,
    marksheets: Optional[List[UploadFile]] = None,
    jee_rank: Optional[int] = None,
    location: Optional[str] = None,
    preferences: Optional[str] = None,
    background_tasks: Optional[BackgroundTasks] = None,
) -> StoredUpload:
    """Persist one resume upload and dispatch its parse (orchestration only).

    The private steps keep their historical order: :func:`_store_files` writes the
    resume and — once :func:`_resolve_duplicate` has decided — the marksheets and
    metadata sidecar; :func:`_upsert_applicant` writes the rows and bootstraps credits;
    :func:`_dispatch_parse` queues the parse when ``ASYNC_PARSE_ENABLED``.
    """
    storage_client = storage.get_storage_client()
    existing_applicant = latest_applicant_for_user(db, user_id)
    applicant_id = (
        existing_applicant.applicant_id if existing_applicant else f"app_{uuid4().hex}"
    )

    files, duplicate = await _store_files(
        resume=resume, marksheets=marksheets, applicant_id=applicant_id,
        data_root=data_root, storage_client=storage_client,
        jee_rank=jee_rank, location=location, preferences=preferences,
        resolve_duplicate=lambda resume_hash: _resolve_duplicate(
            db=db, applicant=existing_applicant,
            applicant_id=applicant_id, resume_hash=resume_hash,
        ),
    )
    if duplicate is not None:
        return duplicate

    applicant, upload = _upsert_applicant(
        db=db, user_id=user_id, applicant_id=applicant_id,
        existing_applicant=existing_applicant, files=files,
        location=location, preferences=preferences,
    )
    return StoredUpload(
        applicant=applicant,
        upload=upload,
        resume_hash=files.resume_hash,
        duplicate=False,
        parse_task_id=_dispatch_parse(
            applicant_id=applicant_id, data_root=data_root,
            background_tasks=background_tasks,
        ),
    )


async def _store_files(
    *,
    resume: UploadFile,
    marksheets: Optional[List[UploadFile]],
    applicant_id: str,
    data_root: Path,
    jee_rank: Optional[int],
    location: Optional[str],
    preferences: Optional[str],
    storage_client: FileStorage,
    resolve_duplicate: Callable[[str], Optional[StoredUpload]],
) -> Tuple[_StoredFiles, Optional[StoredUpload]]:
    """Write the resume, then — unless it is a duplicate — the marksheets and metadata.

    ``resolve_duplicate`` is asked with the stored hash after the resume write and
    before any other write: a duplicate retry re-stores the resume but writes neither
    the marksheets nor the sidecar, which is the historical order of effects.
    """
    file_name = sanitize_filename(resume.filename or "resume_upload")
    storage_path = _storage_path(applicant_id, file_name, data_root)

    try:
        resume_content = await resume.read()
        resume_hash = hashlib.sha256(resume_content).hexdigest()
        # Hash the exact bytes that are stored: a BytesIO keeps the two from
        # drifting if the upload's file pointer has already been consumed.
        storage_client.upload_fileobj(
            io.BytesIO(resume_content), f"resumes/{applicant_id}/{file_name}"
        )
    except Exception as exc:
        logger.error("Failed to save resume file: %s", exc)
        raise UploadError(500, "Failed to save uploaded file") from exc

    stored = _StoredFiles(
        file_name=file_name, storage_path=storage_path, resume_hash=resume_hash
    )
    duplicate = resolve_duplicate(resume_hash)
    if duplicate is not None:
        return stored, duplicate

    marks_paths = await _store_marksheets(marksheets, applicant_id, data_root, storage_client)
    _store_metadata(
        applicant_id=applicant_id,
        resume_storage_path=storage_path,
        resume_hash=resume_hash,
        marks_paths=marks_paths,
        jee_rank=jee_rank,
        location=location,
        preferences=preferences,
        storage_client=storage_client,
    )
    return stored, None


def _resolve_duplicate(
    *,
    db: Session,
    applicant: Optional[Applicant],
    applicant_id: str,
    resume_hash: str,
) -> Optional[StoredUpload]:
    """Apply this applicant's duplicate policy to a freshly written hash.

    Duplicate detection is scoped to the applicant: another account uploading identical
    bytes is not a duplicate of this one (a global-hash lookup handed back the first
    owner's applicant). Re-uploading the same bytes is allowed when the previous parse
    failed or is still pending, so a transient failure can be retried. Returns the
    duplicate :class:`StoredUpload` only when the prior parse was accepted.
    """
    prior_upload, parsed_record = _prior_upload(db, applicant, resume_hash)
    if prior_upload is None or applicant is None:
        return None

    parse_status = getattr(parsed_record, "parse_status", None)
    if parsed_record is not None and parse_status == PARSE_STATUS_ACCEPTED:
        logger.info(
            "Duplicate resume detected with accepted status. "
            "Returning existing applicant %s",
            applicant_id,
        )
        return StoredUpload(
            applicant=applicant,
            upload=prior_upload,
            resume_hash=resume_hash,
            duplicate=True,
        )
    logger.info(
        "Duplicate resume detected for applicant %s, but parse was not accepted "
        "(status=%s). Proceeding to re-parse.",
        applicant_id,
        parse_status if parsed_record else "None",
    )
    return None


def _location_fields(location: Any) -> Tuple[Optional[str], Optional[str]]:
    """Split ``"City, State"`` into its two parts, touching no database.

    Only the first two comma-separated parts are kept — the upload form asks for a
    city and a state, and a third part was always ignored. An omitted or empty
    location has always been stored as ``("", None)``; that is preserved here so this
    stays a pure refactor. A non-string (unreachable from the route, which types the
    field as ``Optional[str]``) is logged and treated as not supplied rather than
    raising halfway through a write.
    """
    if location is None:
        return "", None
    if not isinstance(location, str):
        logger.warning("Ignoring non-string upload location %r", location)
        return None, None

    parts = [part.strip() for part in location.split(",")]
    state = parts[1] if len(parts) > 1 else None
    return parts[0], state


def _preferred_locations(preferences: Any) -> Any:
    """Parse ``preferences``: a JSON value first, else a comma-separated string.

    The form accepts both shapes (the frontend has sent each), so ``'["Pune"]'``
    and ``"Pune, Mumbai"`` must both work. Falsy input means "not supplied".
    """
    if not preferences:
        return None
    if not isinstance(preferences, str):
        logger.warning("Ignoring non-string upload preferences %r", preferences)
        return None
    try:
        return json.loads(preferences)
    except (json.JSONDecodeError, TypeError):
        return [loc.strip() for loc in preferences.split(",") if loc.strip()]


def _contact_fields(
    location: Optional[str] = None, preferences: Optional[str] = None
) -> Dict[str, Any]:
    """The applicant contact columns one upload can set, parsed but not written."""
    city, state = _location_fields(location)
    return {
        "location_city": city,
        "location_state": state,
        "preferred_locations": _preferred_locations(preferences),
    }


def _write_applicant(
    *,
    db: Session,
    user_id: int,
    applicant_id: str,
    existing_applicant: Optional[Applicant],
    contact: Dict[str, Any],
) -> Applicant:
    """Apply the contact columns to the applicant row (creating it) and flush for its id."""
    if existing_applicant is not None:
        applicant = existing_applicant
        applicant.location_city = contact["location_city"]
        applicant.location_state = contact["location_state"]
        applicant.preferred_locations = contact["preferred_locations"]
    else:
        applicant = Applicant(
            user_id=user_id,
            applicant_id=applicant_id,
            display_name=f"Applicant {applicant_id[:8]}",
            location_city=contact["location_city"],
            location_state=contact["location_state"],
            preferred_locations=contact["preferred_locations"],
        )
    db.add(applicant)
    db.flush()  # Get the ID
    return applicant


def _upsert_upload_row(
    *,
    db: Session,
    applicant: Applicant,
    files: _StoredFiles,
    replace_existing: bool,
) -> Upload:
    """Write the resume row, deleting this applicant's previous resume row first."""
    if replace_existing:
        # The per-applicant unique index is on (applicant_id, file_hash), so a
        # re-upload with different bytes would otherwise accumulate rows that the
        # profile view has to disambiguate.
        db.query(Upload).filter(
            Upload.applicant_id == applicant.id,
            Upload.file_type == "resume",
        ).delete()

    upload = Upload(
        applicant_id=applicant.id,
        file_name=files.file_name,
        file_type="resume",
        storage_path=str(files.storage_path),
        file_hash=files.resume_hash,
    )
    db.add(upload)
    logger.info(
        "✓ Saved applicant %s to database (ID: %s)",
        applicant.applicant_id, applicant.id,
    )
    return upload


def _upsert_applicant(
    *,
    db: Session,
    user_id: int,
    applicant_id: str,
    existing_applicant: Optional[Applicant],
    files: _StoredFiles,
    location: Optional[str],
    preferences: Optional[str],
) -> Tuple[Applicant, Upload]:
    """Write the applicant and resume rows in order, bootstrap credits, then commit.

    One transaction: a failure rolls it all back and reports the historical 500 —
    with no applicant row, a 200 would hand back an ``applicant_id`` that resolves
    to nothing.
    """
    contact = _contact_fields(location, preferences)
    try:
        applicant = _write_applicant(
            db=db, user_id=user_id, applicant_id=applicant_id,
            existing_applicant=existing_applicant, contact=contact,
        )
        upload = _upsert_upload_row(
            db=db, applicant=applicant, files=files,
            replace_existing=existing_applicant is not None,
        )
        # The service uses the configured weekly allowance and refill window, and
        # creates the CreditUsageStats row an inline version omitted.
        CreditService(db).get_or_create_account(applicant.id)
        db.commit()
        return applicant, upload
    except Exception as exc:
        db.rollback()
        logger.error("Failed to persist upload for %s: %s", applicant_id, exc, exc_info=True)
        raise UploadError(500, "Upload could not be saved. Please try again.") from exc


def _dispatch_parse(
    *,
    applicant_id: str,
    data_root: Path,
    background_tasks: Optional[BackgroundTasks],
) -> Optional[str]:
    """Queue the parse when async parsing is enabled; a dispatch failure is not fatal."""
    if not settings.ASYNC_PARSE_ENABLED:
        return None
    try:
        from ..tasks.dispatch import dispatch_parse_task

        return dispatch_parse_task(
            applicant_id, _applicant_dir(applicant_id, data_root), background_tasks
        )
    except Exception as exc:
        logger.warning("Could not auto-queue parse task for %s: %s", applicant_id, exc)
        return None


def _prior_upload(
    db: Session,
    applicant: Optional[Applicant],
    resume_hash: str,
) -> Tuple[Optional[Upload], Optional[LLMParsedRecord]]:
    """This applicant's own prior upload of these bytes, plus their parsed record.

    The one detection query: scoped to the applicant, never global. The caller
    decides whether it is a no-op duplicate (parse accepted) or a retry.
    """
    if applicant is None:
        return None, None

    prior = (
        db.query(Upload)
        .filter(
            Upload.applicant_id == applicant.id,
            Upload.file_hash == resume_hash,
        )
        .first()
    )
    if prior is None:
        return None, None

    parsed_record = (
        db.query(LLMParsedRecord)
        .filter(LLMParsedRecord.applicant_id == applicant.id)
        .first()
    )
    return prior, parsed_record


async def _store_marksheets(
    marksheets: Optional[List[UploadFile]],
    applicant_id: str,
    data_root: Path,
    storage_client: FileStorage,
) -> List[str]:
    """Write every marksheet and return their storage paths."""
    marks_paths: List[str] = []
    if not marksheets:
        return marks_paths

    try:
        for ms in marksheets:
            ms_name = sanitize_filename(ms.filename or "marksheet_upload")
            await ms.seek(0)
            storage_client.upload_fileobj(ms.file, f"resumes/{applicant_id}/{ms_name}")
            marks_paths.append(_storage_path(applicant_id, ms_name, data_root))
    except Exception as exc:
        logger.error("Failed to save marksheet file: %s", exc)
        raise UploadError(500, "Failed to save uploaded file") from exc

    return marks_paths


def _store_metadata(
    *,
    applicant_id: str,
    resume_storage_path: str,
    resume_hash: str,
    marks_paths: List[str],
    jee_rank: Optional[int],
    location: Optional[str],
    preferences: Optional[str],
    storage_client: FileStorage,
) -> None:
    """Store the minimal metadata JSON next to the files."""
    meta = {
        "applicant_id": applicant_id,
        "resume_file": resume_storage_path,
        "resume_hash": resume_hash,
        "marksheets": marks_paths,
        "jee_rank": jee_rank,
        "jee_rank_user_provided": jee_rank is not None,  # Flag to prioritize user input
        "location": location,
        "preferences": preferences,
    }
    try:
        storage_client.upload_fileobj(
            io.BytesIO(json.dumps(meta, indent=2).encode("utf-8")),
            f"resumes/{applicant_id}/metadata.json",
        )
    except Exception as exc:
        logger.error("Failed to save upload metadata: %s", exc)
        raise UploadError(500, "Failed to save uploaded file") from exc


def persist_parse_result(
    applicant: Applicant,
    parsed_result: Dict[str, Any],
    db: Session,
) -> None:
    """Persist one completed parse: contact fields, the parsed record, the review flag.

    Mirrors what ``parse_resume_task`` did inline after ``run_parse_async`` returned:

    * copy name/location from the parsed contact section onto the applicant row;
    * upsert the ``llm_parsed_records`` row (including the ``processing`` placeholder,
      which this call moves to its final status);
    * insert a ``human_reviews`` row when the parse needs review.

    Commits are performed here so both callers leave the same committed state.
    """
    normalized = parsed_result.get("normalized", {})
    parse_status = parsed_result.get("parse_status", PARSE_STATUS_ACCEPTED)
    per_section_confidence = parsed_result.get("per_section_confidence", {})

    # Update applicant profile fields from the contact section.
    personal = profile_view.personal(normalized)
    if personal.get("name"):
        applicant.display_name = personal["name"]
    if personal.get("location"):
        location_parts = str(personal["location"]).split(",")
        applicant.location_city = location_parts[0].strip() if location_parts else None
        applicant.location_state = location_parts[1].strip() if len(location_parts) > 1 else None

    record = (
        db.query(LLMParsedRecord)
        .filter(LLMParsedRecord.applicant_id == applicant.id)
        .first()
    )
    if record is not None:
        record.raw_llm_output = parsed_result
        record.normalized = normalized
        record.llm_provenance = parsed_result.get("llm_provenance", {})
        record.needs_review = parsed_result.get("needs_review", False)
        record.parse_status = parse_status
        record.unrecognized_skills = parsed_result.get("unrecognized_skills", [])
        record.per_section_confidence = per_section_confidence
    else:
        db.add(
            LLMParsedRecord(
                applicant_id=applicant.id,
                raw_llm_output=parsed_result,
                normalized=normalized,
                llm_provenance=parsed_result.get("llm_provenance", {}),
                needs_review=parsed_result.get("needs_review", False),
                parse_status=parse_status,
                unrecognized_skills=parsed_result.get("unrecognized_skills", []),
                per_section_confidence=per_section_confidence,
            )
        )

    db.commit()

    # Create human review entry for NEEDS_REVIEW parses
    if parse_status == PARSE_STATUS_PENDING_REVIEW:
        _create_human_review_entry(db, applicant.id, per_section_confidence or {})


def _create_human_review_entry(db: Session, applicant_db_id: int, section_scores: dict) -> None:
    """Create a ``human_reviews`` row flagging which sections had low confidence.

    Used by the NEEDS_REVIEW state machine output.
    """
    low_sections = {
        section: score
        for section, score in section_scores.items()
        if section != "overall" and isinstance(score, float) and score < 0.70
    }

    if not low_sections:
        return

    try:
        review = HumanReview(
            applicant_id=applicant_db_id,
            field="parse_confidence",
            original_value=json.dumps({"low_confidence_sections": low_sections}),
            corrected_value=None,
            reason=(
                f"Auto-flagged by parse pipeline v2: "
                f"low confidence sections: {', '.join(low_sections.keys())}"
            ),
        )
        db.add(review)
        db.commit()
        logger.info(
            "Created human review entry for applicant %s — low sections: %s",
            applicant_db_id,
            low_sections,
        )
    except Exception as e:
        logger.error(f"Failed to create human review entry: {e}")
        db.rollback()
