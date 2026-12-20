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

import asyncio
import hashlib
import io
import json
import logging
import threading
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from uuid import uuid4

from fastapi import BackgroundTasks, UploadFile
from sqlalchemy import inspect as sa_inspect
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ..config import (
    MAX_RESUMES_PER_APPLICANT,
    PARSE_STATUS_ACCEPTED,
    PARSE_STATUS_PENDING_REVIEW,
    PARSE_STATUS_PROCESSING,
    settings,
)
from ..core import storage
from ..core.credit_service import CreditService
from ..core.interfaces import FileStorage
from ..core.time import utcnow
from ..db import Applicant, HumanReview, LLMParsedRecord, Upload
from ..db.helpers import active_resumes_for_applicant, latest_applicant_for_user
from ..utils import sanitize_filename
from . import profile_view
from .pointer import METADATA_FILE_NAME

logger = logging.getLogger(__name__)

_UPLOAD_LOCKS: dict[int, threading.Lock] = {}
_UPLOAD_LOCKS_GUARD = threading.Lock()


def _user_upload_lock(user_id: int) -> threading.Lock:
    """Serialize the DB cap-check/upsert/commit per user (single-instance demo)."""
    with _UPLOAD_LOCKS_GUARD:
        return _UPLOAD_LOCKS.setdefault(user_id, threading.Lock())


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
    not dispatched (``ASYNC_PARSE_ENABLED`` off, duplicate, an oversized stored
    text resume, or dispatch failed).
    """

    applicant: Applicant
    upload: Upload | None
    resume_hash: str
    duplicate: bool
    parse_task_id: str | None = None
    profile_synced: bool = True


def default_resume_label(file_name: str | None) -> str:
    """Derive a clean display label from a resume filename when none was provided."""
    if not file_name:
        return "Resume"
    stem = Path(file_name).stem.strip()
    return (stem or file_name.strip() or "Resume")[:120]


def normalize_resume_label(label: str | None, file_name: str | None) -> str:
    """Clean a user-supplied label or fall back to the filename stem."""
    if label is not None:
        cleaned = " ".join(label.split()).strip()
        if cleaned:
            return cleaned[:120]
    return default_resume_label(file_name)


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


def _delete_objects(
    storage_client: FileStorage,
    paths: Iterable[str],
    *,
    keep: str | None = None,
) -> None:
    """Best-effort deletion of superseded/abandoned objects.

    A re-upload replaces the DB row and leaves the old object behind; a DB failure
    after the bytes landed leaves the new one behind. Neither may fail the request
    (the bytes are already durable and the row is the source of truth), but a
    silent leak is how the bucket grows without bound, so failures are logged.
    """
    for path in set(paths):
        if not path or path == keep:
            continue
        try:
            storage_client.delete_file(path)
        except Exception as exc:  # noqa: BLE001
            logger.warning("Could not delete superseded upload object %s: %s", path, exc)


def _snapshot_objects(
    storage_client: FileStorage,
    paths: Iterable[str],
) -> dict[str, bytes | None]:
    """Capture the current bytes at each path before an upload overwrites them.

    A same-filename re-upload writes the shared key ``resumes/{applicant}/<name>``
    (and ``metadata.json``) in place, *before* the DB commit. If a later stage
    fails, plain deletion would remove the object the previous DB row still
    references — the prior resume would be gone, not merely superseded. Holding
    the prior bytes (bounded by the upload size caps) lets compensation restore
    them instead. A client without ``read_bytes`` snapshots nothing and
    compensation falls back to deletion.
    """
    read_bytes = getattr(storage_client, "read_bytes", None)
    if read_bytes is None:
        return {}
    snapshot: dict[str, bytes | None] = {}
    for path in dict.fromkeys(p for p in paths if p):
        try:
            snapshot[path] = read_bytes(path)
        except Exception as exc:  # noqa: BLE001
            logger.warning("Could not snapshot prior upload object %s: %s", path, exc)
            snapshot[path] = None
    return snapshot


def _restore_objects(
    storage_client: FileStorage,
    snapshot: dict[str, bytes | None],
    fallback_paths: Iterable[str] = (),
) -> None:
    """Undo a failed upload's storage writes: restore prior bytes where an
    object existed before, delete where none did, and delete any fallback
    path the snapshot did not cover."""
    handled = set()
    for path, prior in snapshot.items():
        handled.add(path)
        try:
            if prior is None:
                storage_client.delete_file(path)
            else:
                storage_client.upload_fileobj(io.BytesIO(prior), path)
        except Exception as exc:  # noqa: BLE001
            logger.warning("Could not restore prior upload object %s: %s", path, exc)
    _delete_objects(
        storage_client,
        [p for p in fallback_paths if p not in handled],
    )


@dataclass(frozen=True)
class _StoredFiles:
    """Where one upload's files landed, plus the hash of the resume bytes."""

    file_name: str
    storage_path: str
    resume_hash: str
    # Marksheets written beside the resume; used for compensation if the DB write
    # fails after the bytes landed in object storage.
    extra_paths: tuple[str, ...] = ()
    # Prior bytes at the resume/metadata/marksheet paths, captured before this
    # upload overwrote them; compensation restores them so a failed re-upload
    # cannot strand the previous row pointing at a deleted object.
    prior_objects: dict[str, bytes | None] = field(default_factory=dict)


async def store_upload(
    *,
    db: Session,
    user_id: int,
    resume: UploadFile,
    data_root: Path,
    marksheets: list[UploadFile] | None = None,
    jee_rank: int | None = None,
    location: str | None = None,
    preferences: str | None = None,
    label: str | None = None,
    sync_profile: bool | None = None,
    set_as_primary: bool | None = None,
    background_tasks: BackgroundTasks | None = None,
) -> StoredUpload:
    """Persist one resume upload into the student's library and optionally sync profile.

    Uploading never deletes prior resume files or overwrites ``LLMParsedRecord``
    when a master profile already exists unless ``sync_profile=True``.
    """
    storage_client = storage.get_storage_client()

    def _load_existing_context() -> tuple[Applicant | None, str | None, bool, dict[str, str]]:
        try:
            applicant = latest_applicant_for_user(db, user_id)
            if applicant is None:
                return None, None, False, {}
            applicant_public_id = applicant.applicant_id
            parsed_record = db.scalars(
                select(LLMParsedRecord).where(LLMParsedRecord.applicant_id == applicant.id).limit(1)
            ).first()
            # An empty/failed parse placeholder is not a protected master profile:
            # re-uploading to retry should sync by default until accepted data exists.
            has_parsed = parsed_record is not None and (
                parsed_record.parse_status == PARSE_STATUS_ACCEPTED
                or bool(parsed_record.normalized)
            )
            existing_paths = {
                path: file_hash or ""
                for path, file_hash in db.execute(
                    select(Upload.storage_path, Upload.file_hash).where(
                        Upload.applicant_id == applicant.id, Upload.file_type == "resume"
                    )
                ).all()
                if path
            }
            return applicant, applicant_public_id, has_parsed, existing_paths
        finally:
            # Release the read transaction before object storage I/O.
            db.rollback()

    (
        existing_applicant,
        existing_applicant_id,
        has_existing_profile,
        existing_paths,
    ) = await asyncio.to_thread(_load_existing_context)
    applicant_id = existing_applicant_id or f"app_{uuid4().hex}"
    should_sync = bool(sync_profile) if sync_profile is not None else (not has_existing_profile)

    def _check_duplicate(resume_hash: str) -> StoredUpload | None:
        result = _resolve_duplicate(
            db=db,
            applicant=existing_applicant,
            applicant_id=applicant_id,
            resume_hash=resume_hash,
            should_sync=should_sync,
        )
        if result is None:
            # Release the read transaction before marksheet/metadata storage I/O.
            db.rollback()
        return result

    files, duplicate = await _store_files(
        resume=resume,
        marksheets=marksheets,
        applicant_id=applicant_id,
        data_root=data_root,
        storage_client=storage_client,
        jee_rank=jee_rank,
        location=location,
        preferences=preferences,
        existing_paths=existing_paths,
        write_metadata=should_sync or not has_existing_profile,
        resolve_duplicate=_check_duplicate,
    )
    if duplicate is not None:
        # A retry with a new filename writes a second object before the duplicate
        # policy short-circuits; the prior row is the one the app references.
        prior_path = getattr(duplicate.upload, "storage_path", None)
        # _resolve_duplicate performed a read-only lookup. Release its transaction
        # before object-storage deletion so no pooled DB connection is held across
        # storage I/O.
        db.rollback()
        if prior_path and prior_path != files.storage_path:
            await asyncio.to_thread(_delete_objects, storage_client, [files.storage_path])
        return duplicate

    try:
        applicant, upload, superseded = await asyncio.to_thread(
            _upsert_applicant,
            db=db,
            user_id=user_id,
            applicant_id=applicant_id,
            existing_applicant=existing_applicant,
            files=files,
            location=location,
            preferences=preferences,
            label=label,
            should_sync=should_sync,
            set_as_primary=set_as_primary,
        )
    except UploadError:
        # The bytes landed before the row did. Restore whatever this upload
        # overwrote and delete only what did not exist before, so any prior
        # rows keep pointing at live objects.
        await asyncio.to_thread(
            _restore_objects,
            storage_client,
            files.prior_objects,
            fallback_paths=[files.storage_path, *files.extra_paths],
        )
        raise

    if superseded:
        await asyncio.to_thread(
            _delete_objects, storage_client, superseded, keep=files.storage_path
        )

    parse_task_id: str | None = None
    if should_sync:
        parse_task_id = await asyncio.to_thread(
            _dispatch_parse,
            applicant_id=applicant_id,
            data_root=data_root,
            background_tasks=background_tasks,
        )

    return StoredUpload(
        applicant=applicant,
        upload=upload,
        resume_hash=files.resume_hash,
        duplicate=False,
        parse_task_id=parse_task_id,
        profile_synced=should_sync,
    )


def store_generated_resume(
    *,
    db: Session,
    applicant: Applicant,
    pdf_bytes: bytes,
    file_name: str,
    data_root: Path,
    label: str | None = None,
    set_as_primary: bool | None = None,
) -> Upload:
    """Persist a server-generated PDF into the student's resume library.

    Reuses the same storage layout, filename disambiguation, object snapshot/restore,
    per-user lock, and 10-resume active cap as uploaded resumes without touching
    ``LLMParsedRecord`` or dispatching a background parse.
    """
    if not pdf_bytes or not pdf_bytes.startswith(b"%PDF-"):
        raise UploadError(500, "Generated resume is not a valid PDF document")

    storage_client = storage.get_storage_client()
    safe_name = sanitize_filename(file_name or "generated_resume.pdf")
    if not safe_name.lower().endswith(".pdf"):
        safe_name = f"{Path(safe_name).stem or 'generated_resume'}.pdf"

    resume_hash = hashlib.sha256(pdf_bytes).hexdigest()

    applicant_db_id = applicant.id
    applicant_public_id = applicant.applicant_id
    applicant_user_id = applicant.user_id

    existing_paths = {
        path: file_hash or ""
        for path, file_hash in db.execute(
            select(Upload.storage_path, Upload.file_hash).where(
                Upload.applicant_id == applicant_db_id, Upload.file_type == "resume"
            )
        ).all()
        if path
    }
    # Release the read transaction before object storage snapshot and upload I/O.
    db.rollback()

    stored_name, storage_path = _disambiguate_file_name(
        safe_name, resume_hash, applicant_public_id, data_root, existing_paths
    )
    prior_objects = _snapshot_objects(storage_client, [storage_path])

    try:
        storage_client.upload_fileobj(
            io.BytesIO(pdf_bytes),
            f"resumes/{applicant_public_id}/{stored_name}",
        )
    except Exception as exc:
        logger.error("Failed to save generated resume PDF: %s", exc)
        raise UploadError(500, "Failed to save generated resume PDF") from exc

    files = _StoredFiles(
        file_name=safe_name,
        storage_path=storage_path,
        resume_hash=resume_hash,
        prior_objects=prior_objects,
    )

    try:
        with _user_upload_lock(applicant_user_id):
            live_applicant = db.get(Applicant, applicant_db_id)
            if live_applicant is None:
                raise UploadError(404, "Applicant profile not found")
            upload, superseded = _upsert_upload_row(
                db=db,
                applicant=live_applicant,
                files=files,
                label=label,
                set_as_primary=set_as_primary,
            )
            CreditService(db).get_or_create_account(live_applicant.id)
            db.commit()
            db.refresh(upload)
    except UploadError:
        db.rollback()
        _restore_objects(storage_client, prior_objects, fallback_paths=[storage_path])
        raise
    except Exception as exc:
        db.rollback()
        _restore_objects(storage_client, prior_objects, fallback_paths=[storage_path])
        logger.error(
            "Failed to persist generated resume for %s: %s",
            applicant_public_id,
            exc,
            exc_info=True,
        )
        raise UploadError(500, "Could not save generated resume. Please try again.") from exc

    if superseded:
        _delete_objects(storage_client, superseded, keep=storage_path)

    return upload


def _disambiguate_file_name(
    file_name: str,
    resume_hash: str,
    applicant_id: str,
    data_root: Path,
    existing_paths: dict[str, str],
) -> tuple[str, str]:
    """Return ``(stored_name, storage_path)``, adding a hash suffix only on collision."""
    candidate_path = _storage_path(applicant_id, file_name, data_root)
    existing_hash = existing_paths.get(candidate_path)
    if existing_hash is None or existing_hash == resume_hash:
        return file_name, candidate_path
    stem = Path(file_name).stem or "resume"
    suffix = Path(file_name).suffix
    stored_name = f"{stem}_{resume_hash[:8]}{suffix}"
    return stored_name, _storage_path(applicant_id, stored_name, data_root)


async def _store_files(
    *,
    resume: UploadFile,
    marksheets: list[UploadFile] | None,
    applicant_id: str,
    data_root: Path,
    jee_rank: int | None,
    location: str | None,
    preferences: str | None,
    storage_client: FileStorage,
    resolve_duplicate: Callable[[str], StoredUpload | None],
    existing_paths: dict[str, str] | None = None,
    write_metadata: bool = True,
) -> tuple[_StoredFiles, StoredUpload | None]:
    """Write the resume, then — unless it is a duplicate — the marksheets and metadata.

    ``resolve_duplicate`` is asked with the stored hash after the resume write and
    before any other write: a duplicate retry re-stores the resume but writes neither
    the marksheets nor the sidecar, which is the historical order of effects.

    The hash, resume write, and duplicate lookup are blocking (bytes, storage I/O, and
    SQLAlchemy queries), so they run in worker threads via ``asyncio.to_thread`` to keep
    the event loop responsive.
    """
    file_name = sanitize_filename(resume.filename or "resume_upload")
    metadata_path = _storage_path(applicant_id, METADATA_FILE_NAME, data_root)
    known_paths = existing_paths or {}

    try:
        resume_content = await resume.read()
        resume_hash = await asyncio.to_thread(
            lambda data: hashlib.sha256(data).hexdigest(),
            resume_content,
        )
    except Exception as exc:
        logger.error("Failed to read resume file: %s", exc)
        raise UploadError(500, "Failed to save uploaded file") from exc

    stored_name, storage_path = _disambiguate_file_name(
        file_name, resume_hash, applicant_id, data_root, known_paths
    )

    # Capture prior bytes at every path this upload is about to overwrite, so a
    # failure below can restore them instead of deleting the live resume.
    snapshot_targets = [storage_path]
    if write_metadata:
        snapshot_targets.append(metadata_path)
        snapshot_targets.extend(
            _storage_path(
                applicant_id,
                sanitize_filename(ms.filename or "marksheet_upload"),
                data_root,
            )
            for ms in (marksheets or [])
        )
    prior_objects = await asyncio.to_thread(
        _snapshot_objects,
        storage_client,
        snapshot_targets,
    )

    try:
        await asyncio.to_thread(
            storage_client.upload_fileobj,
            io.BytesIO(resume_content),
            f"resumes/{applicant_id}/{stored_name}",
        )
    except Exception as exc:
        logger.error("Failed to save resume file: %s", exc)
        raise UploadError(500, "Failed to save uploaded file") from exc

    stored = _StoredFiles(file_name=file_name, storage_path=storage_path, resume_hash=resume_hash)
    duplicate = await asyncio.to_thread(resolve_duplicate, resume_hash)
    if duplicate is not None:
        return stored, duplicate

    marks_paths: list[str] = []
    try:
        # Library-only uploads (write_metadata=False) must not touch the master
        # profile's sidecar or its marksheets.
        if write_metadata:
            marks_paths = await _store_marksheets(
                marksheets, applicant_id, data_root, storage_client
            )
        if write_metadata:
            await asyncio.to_thread(
                _store_metadata,
                applicant_id=applicant_id,
                resume_storage_path=storage_path,
                resume_hash=resume_hash,
                marks_paths=marks_paths,
                jee_rank=jee_rank,
                location=location,
                preferences=preferences,
                storage_client=storage_client,
            )
    except Exception:
        # A partial upload is not a usable resume. Restore the prior objects
        # this attempt overwrote and remove only what did not exist before it,
        # rather than deleting any live resume.
        fallback = [storage_path, *marks_paths]
        if write_metadata:
            fallback.append(metadata_path)
        await asyncio.to_thread(
            _restore_objects,
            storage_client,
            prior_objects,
            fallback_paths=fallback,
        )
        raise

    extra_paths = tuple(marks_paths) + ((metadata_path,) if write_metadata else ())
    stored = _StoredFiles(
        file_name=file_name,
        storage_path=storage_path,
        resume_hash=resume_hash,
        extra_paths=extra_paths,
        prior_objects=prior_objects,
    )
    return stored, None


def _resolve_duplicate(
    *,
    db: Session,
    applicant: Applicant | None,
    applicant_id: str,
    resume_hash: str,
    should_sync: bool = True,
) -> StoredUpload | None:
    """Apply this applicant's duplicate policy to a freshly written hash.

    Duplicate detection is scoped to the applicant's active (non-archived) resumes:
    another account uploading identical bytes is not a duplicate of this one, and
    re-uploading an archived resume restores it rather than treating it as a
    duplicate. When ``should_sync`` is False, an already-active identical file is
    always a duplicate; when ``should_sync`` is True, re-uploading is allowed when
    the previous parse failed or is still pending.
    """
    prior_upload, parsed_record = _prior_upload(db, applicant, resume_hash)
    if prior_upload is None or applicant is None:
        return None

    # Soft-archived resumes are not active duplicates; let the upsert restore them.
    if getattr(prior_upload, "archived_at", None) is not None:
        return None

    parse_status = getattr(parsed_record, "parse_status", None)
    if not should_sync or (parsed_record is not None and parse_status == PARSE_STATUS_ACCEPTED):
        logger.info(
            "Duplicate resume detected for applicant %s. Returning existing upload %s",
            applicant_id,
            prior_upload.id,
        )
        return StoredUpload(
            applicant=applicant,
            upload=prior_upload,
            resume_hash=resume_hash,
            duplicate=True,
            profile_synced=False,
        )
    logger.info(
        "Duplicate resume detected for applicant %s, but parse was not accepted "
        "(status=%s). Proceeding to re-parse.",
        applicant_id,
        parse_status if parsed_record else "None",
    )
    return None


def _location_fields(location: Any) -> tuple[str | None, str | None]:
    """Split ``"City, State"`` into its two parts, touching no database.

    Only the first two comma-separated parts are kept — the upload form asks for a
    city and a state, and a third part was always ignored. An omitted or empty
    location has always been stored as ``("", None)``; that is preserved here so
    new applicants keep their historical defaults, while :func:`_apply_contact_fields`
    skips blank values on re-upload. A non-string (unreachable from the route, which
    types the field as ``Optional[str]``) is logged and treated as not supplied rather
    than raising halfway through a write.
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
    and ``"Pune, Mumbai"`` must both work. Falsy or blank input means "not supplied".
    """
    if not preferences:
        return None
    if not isinstance(preferences, str):
        logger.warning("Ignoring non-string upload preferences %r", preferences)
        return None
    stripped = preferences.strip()
    if not stripped:
        return None
    try:
        parsed = json.loads(stripped)
        return parsed if parsed else None
    except (json.JSONDecodeError, TypeError):
        values = [loc.strip() for loc in stripped.split(",") if loc.strip()]
        return values or None


def _contact_fields(location: str | None = None, preferences: str | None = None) -> dict[str, Any]:
    """The applicant contact columns one upload can set, parsed but not written."""
    city, state = _location_fields(location)
    return {
        "location_city": city,
        "location_state": state,
        "preferred_locations": _preferred_locations(preferences),
    }


def _apply_contact_fields(applicant: Applicant, contact: dict[str, Any]) -> None:
    """Update only non-empty contact fields so omitted upload inputs never clear saved values."""
    city = (contact["location_city"] or "").strip()
    state = (contact["location_state"] or "").strip()
    if city or state:
        applicant.location_city = city
        applicant.location_state = state or None
    if contact["preferred_locations"]:
        applicant.preferred_locations = contact["preferred_locations"]
        if isinstance(applicant.job_preferences, dict) and isinstance(
            contact["preferred_locations"], list
        ):
            updated_prefs = dict(applicant.job_preferences)
            updated_prefs["preferred_locations"] = list(contact["preferred_locations"])
            applicant.job_preferences = updated_prefs


def _write_applicant(
    *,
    db: Session,
    user_id: int,
    applicant_id: str,
    existing_applicant: Applicant | None,
    contact: dict[str, Any],
) -> Applicant:
    """Apply the contact columns to the applicant row (creating it) and flush for its id."""
    if existing_applicant is not None:
        applicant = existing_applicant
        _apply_contact_fields(applicant, contact)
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


def _mark_parse_processing(db: Session, applicant: Applicant) -> None:
    """Mark the applicant's parse record as ``processing`` before the upload response returns.

    Existing normalized resume sections remain intact so the UI can keep displaying
    prior profile data while the new parse runs. For brand-new uploads without a
    record, a placeholder row is created when async parsing is enabled so immediate
    polls observe ``processing`` rather than ``None``.
    """
    now = utcnow()
    record = db.scalars(
        select(LLMParsedRecord).where(LLMParsedRecord.applicant_id == applicant.id)
    ).first()
    if record is not None:
        record.parse_status = PARSE_STATUS_PROCESSING
        record.updated_at = now
        return

    if settings.ASYNC_PARSE_ENABLED:
        db.add(
            LLMParsedRecord(
                applicant_id=applicant.id,
                raw_llm_output={},
                normalized={},
                parse_status=PARSE_STATUS_PROCESSING,
                needs_review=False,
                updated_at=now,
            )
        )


def _upsert_upload_row(
    *,
    db: Session,
    applicant: Applicant,
    files: _StoredFiles,
    label: str | None = None,
    set_as_primary: bool | None = None,
) -> tuple[Upload, list[str]]:
    """Append (or update an active same-hash) resume row without deleting prior resumes."""
    resolved_label = normalize_resume_label(label, files.file_name)

    active_resumes = active_resumes_for_applicant(db, applicant.id)
    existing_same_hash = next(
        (row for row in active_resumes if row.file_hash == files.resume_hash), None
    )

    if existing_same_hash is None and len(active_resumes) >= MAX_RESUMES_PER_APPLICANT:
        raise UploadError(
            400,
            f"You can store up to {MAX_RESUMES_PER_APPLICANT} active resumes. "
            "Delete an older resume before uploading a new one.",
        )

    superseded: list[str] = []
    has_primary = any(bool(row.is_primary) for row in active_resumes)
    make_primary = bool(set_as_primary) or (not has_primary)
    if make_primary and has_primary:
        for row in active_resumes:
            if existing_same_hash is None or row.id != existing_same_hash.id:
                row.is_primary = False

    if existing_same_hash is not None:
        old_path = existing_same_hash.storage_path
        existing_same_hash.file_name = files.file_name
        existing_same_hash.storage_path = str(files.storage_path)
        existing_same_hash.label = resolved_label
        if make_primary:
            existing_same_hash.is_primary = True
        existing_same_hash.created_at = utcnow()
        upload = existing_same_hash
        if old_path and old_path != str(files.storage_path):
            still_referenced = db.scalars(
                select(Upload.id)
                .where(Upload.storage_path == old_path, Upload.id != upload.id)
                .limit(1)
            ).first()
            if still_referenced is None:
                superseded.append(old_path)
    else:
        # Archived rows stay immutable so historical application links keep their
        # original label/date/file; the partial unique index allows a new active copy.
        upload = Upload(
            applicant_id=applicant.id,
            file_name=files.file_name,
            file_type="resume",
            storage_path=str(files.storage_path),
            file_hash=files.resume_hash,
            label=resolved_label,
            is_primary=make_primary,
        )
        db.add(upload)

    db.flush()
    logger.info(
        "Saved resume upload %s for applicant %s (ID: %s, primary=%s)",
        upload.id,
        applicant.applicant_id,
        applicant.id,
        upload.is_primary,
    )
    return upload, superseded


def _upsert_applicant(
    *,
    db: Session,
    user_id: int,
    applicant_id: str,
    existing_applicant: Applicant | None,
    files: _StoredFiles,
    location: str | None,
    preferences: str | None,
    label: str | None = None,
    should_sync: bool = True,
    set_as_primary: bool | None = None,
) -> tuple[Applicant, Upload, list[str]]:
    """Write the applicant and resume rows in order, bootstrap credits, then commit.

    One transaction: a failure rolls it all back and reports the historical 500 -
    with no applicant row, a 200 would hand back an ``applicant_id`` that resolves
    to nothing.
    """
    with _user_upload_lock(user_id):
        return _upsert_applicant_locked(
            db=db,
            user_id=user_id,
            applicant_id=applicant_id,
            existing_applicant=existing_applicant,
            files=files,
            location=location,
            preferences=preferences,
            label=label,
            should_sync=should_sync,
            set_as_primary=set_as_primary,
        )


def _upsert_applicant_locked(
    *,
    db: Session,
    user_id: int,
    applicant_id: str,
    existing_applicant: Applicant | None,
    files: _StoredFiles,
    location: str | None,
    preferences: str | None,
    label: str | None = None,
    should_sync: bool = True,
    set_as_primary: bool | None = None,
) -> tuple[Applicant, Upload, list[str]]:
    contact = _contact_fields(location, preferences)
    try:
        live_existing = existing_applicant
        if live_existing is not None:
            identity = sa_inspect(live_existing).identity
            if identity:
                live_existing = db.get(Applicant, identity[0])
        applicant = _write_applicant(
            db=db,
            user_id=user_id,
            applicant_id=applicant_id,
            existing_applicant=live_existing,
            contact=contact,
        )
        upload, superseded = _upsert_upload_row(
            db=db,
            applicant=applicant,
            files=files,
            label=label,
            set_as_primary=set_as_primary,
        )
        # The service uses the configured weekly allowance and refill window, and
        # creates the CreditUsageStats row an inline version omitted.
        CreditService(db).get_or_create_account(applicant.id)
        if should_sync:
            _mark_parse_processing(db, applicant)
        db.commit()
        return applicant, upload, superseded
    except UploadError:
        db.rollback()
        raise
    except IntegrityError as exc:
        # Two first uploads for one user can both see no applicant, generate
        # different ids, and race on the unique (user_id) index. The loser used
        # to surface an unhandled IntegrityError as a 500. Roll back, resolve
        # the winner's row, and attach this upload to it.
        db.rollback()
        winner = latest_applicant_for_user(db, user_id)
        if winner is None:
            logger.error("Failed to persist upload for %s: %s", applicant_id, exc, exc_info=True)
            raise UploadError(500, "Upload could not be saved. Please try again.") from exc
        logger.info(
            "Lost first-upload race for user %s; reusing applicant %s",
            user_id,
            winner.applicant_id,
        )
        try:
            _apply_contact_fields(winner, contact)
            upload, superseded = _upsert_upload_row(
                db=db,
                applicant=winner,
                files=files,
                label=label,
                set_as_primary=set_as_primary,
            )
            CreditService(db).get_or_create_account(winner.id)
            if should_sync:
                _mark_parse_processing(db, winner)
            db.commit()
            return winner, upload, superseded
        except UploadError:
            db.rollback()
            raise
        except Exception as recovery_exc:
            db.rollback()
            logger.error(
                "Failed to recover upload for %s: %s",
                applicant_id,
                recovery_exc,
                exc_info=True,
            )
            raise UploadError(500, "Upload could not be saved. Please try again.") from recovery_exc
    except Exception as exc:
        db.rollback()
        logger.error("Failed to persist upload for %s: %s", applicant_id, exc, exc_info=True)
        raise UploadError(500, "Upload could not be saved. Please try again.") from exc


def _dispatch_parse(
    *,
    applicant_id: str,
    data_root: Path,
    background_tasks: BackgroundTasks | None,
) -> str | None:
    """Queue the parse when async parsing is enabled; a dispatch failure is not fatal."""
    if not settings.ASYNC_PARSE_ENABLED:
        return None
    try:
        from ..tasks.dispatch import ParseInputTooLarge, dispatch_parse_task

        return dispatch_parse_task(
            applicant_id, _applicant_dir(applicant_id, data_root), background_tasks
        )
    except ParseInputTooLarge as exc:
        # The bytes are already committed and remain downloadable; only the
        # parse is skipped, so no CPU-bound work reaches the worker.
        logger.warning("Skipping parse dispatch for %s: %s", applicant_id, exc)
        return None
    except Exception as exc:
        logger.warning("Could not auto-queue parse task for %s: %s", applicant_id, exc)
        return None


def _prior_upload(
    db: Session,
    applicant: Applicant | None,
    resume_hash: str,
) -> tuple[Upload | None, LLMParsedRecord | None]:
    """This applicant's own prior upload of these bytes, plus their parsed record.

    The one detection query: scoped to the applicant, never global. The caller
    decides whether it is a no-op duplicate (parse accepted) or a retry.
    """
    if applicant is None:
        return None, None

    prior = db.scalars(
        select(Upload)
        .where(
            Upload.applicant_id == applicant.id,
            Upload.file_hash == resume_hash,
            Upload.archived_at.is_(None),
        )
        .limit(1)
    ).first()
    if prior is None:
        return None, None

    parsed_record = db.scalars(
        select(LLMParsedRecord).where(LLMParsedRecord.applicant_id == applicant.id).limit(1)
    ).first()
    return prior, parsed_record


async def _store_marksheets(
    marksheets: list[UploadFile] | None,
    applicant_id: str,
    data_root: Path,
    storage_client: FileStorage,
) -> list[str]:
    """Write every marksheet and return their storage paths."""
    marks_paths: list[str] = []
    if not marksheets:
        return marks_paths

    snapshots: dict[str, bytes | None] = {}
    try:
        for ms in marksheets:
            ms_name = sanitize_filename(ms.filename or "marksheet_upload")
            # Snapshot before overwriting: a same-name marksheet from the prior
            # upload must survive a failure here, not be deleted with the rest.
            snapshots.update(
                await asyncio.to_thread(
                    _snapshot_objects,
                    storage_client,
                    [_storage_path(applicant_id, ms_name, data_root)],
                )
            )
            await ms.seek(0)
            # A storage write is blocking I/O, so it runs in a worker thread like the
            # resume write in ``_store_files``. No session or ORM object crosses.
            await asyncio.to_thread(
                storage_client.upload_fileobj,
                ms.file,
                f"resumes/{applicant_id}/{ms_name}",
            )
            marks_paths.append(_storage_path(applicant_id, ms_name, data_root))
    except Exception as exc:
        # Earlier marksheets in this loop already landed; restore the prior
        # bytes they overwrote and remove the rest, leaving no partial set.
        await asyncio.to_thread(
            _restore_objects, storage_client, snapshots, fallback_paths=marks_paths
        )
        logger.error("Failed to save marksheet file: %s", exc)
        raise UploadError(500, "Failed to save uploaded file") from exc

    return marks_paths


def _store_metadata(
    *,
    applicant_id: str,
    resume_storage_path: str,
    resume_hash: str,
    marks_paths: list[str],
    jee_rank: int | None,
    location: str | None,
    preferences: str | None,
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
            f"resumes/{applicant_id}/{METADATA_FILE_NAME}",
        )
    except Exception as exc:
        logger.error("Failed to save upload metadata: %s", exc)
        raise UploadError(500, "Failed to save uploaded file") from exc


def persist_parse_result(
    applicant: Applicant,
    parsed_result: dict[str, Any],
    db: Session,
) -> None:
    """Persist one completed parse: contact fields, the parsed record, the review flag.

    Mirrors what ``parse_resume_task`` did inline after ``run_parse_async`` returned:

    * copy name/location from the parsed contact section onto the applicant row;
    * upsert the ``llm_parsed_records`` row (including the ``processing`` placeholder,
      which this call moves to its final status);
    * record unrecognized skills in the durable curation queue (best effort, in a
      savepoint — the queue is not part of the parse verdict);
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
    parsed_city, parsed_state = _location_fields(personal.get("location"))
    cleaned_city = (parsed_city or "").strip()
    cleaned_state = (parsed_state or "").strip()
    if cleaned_city or cleaned_state:
        applicant.location_city = cleaned_city
        applicant.location_state = cleaned_state or None

    now = utcnow()
    record = db.scalars(
        select(LLMParsedRecord).where(LLMParsedRecord.applicant_id == applicant.id)
    ).first()
    if record is not None:
        record.raw_llm_output = parsed_result
        record.normalized = normalized
        record.llm_provenance = parsed_result.get("llm_provenance", {})
        record.needs_review = parsed_result.get("needs_review", False)
        record.parse_status = parse_status
        record.unrecognized_skills = parsed_result.get("unrecognized_skills", [])
        record.per_section_confidence = per_section_confidence
        record.updated_at = now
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
                updated_at=now,
            )
        )

    from .review_queue import record_unrecognized

    record_unrecognized(db, applicant.applicant_id, parsed_result.get("unrecognized_skills", []))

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
        # A re-parse goes through this same path. Inserting a fresh row each
        # time accumulated stale flags for the same applicant, so the review
        # queue grew on every retry and the newest result was buried. There is
        # one parse-confidence review per applicant: refresh it in place.
        review = db.scalars(
            select(HumanReview).where(
                HumanReview.applicant_id == applicant_db_id,
                HumanReview.field == "parse_confidence",
            )
        ).first()
        if review is None:
            review = HumanReview(applicant_id=applicant_db_id, field="parse_confidence")
            db.add(review)
        review.original_value = json.dumps({"low_confidence_sections": low_sections})
        review.corrected_value = None
        review.reason = (
            f"Auto-flagged by parse pipeline v2: "
            f"low confidence sections: {', '.join(low_sections.keys())}"
        )
        db.commit()
        logger.info(
            "Created human review entry for applicant %s — low sections: %s",
            applicant_db_id,
            low_sections,
        )
    except Exception as e:
        logger.error(f"Failed to create human review entry: {e}")
        db.rollback()
