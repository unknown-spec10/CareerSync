"""Shared account deletion, storage cleanup, and personal data export helpers.

Both self-service account deletion (``DELETE /api/auth/account``) and admin
deletion (``DELETE /api/admin/users/{user_id}``) call the helpers here so
database cascades, non-ORM-cascaded tables (``ApplicantEmbedding``,
``UserFeedback``), employer job-ownership guards, and storage object cleanup
stay in one place.

All work finishes inside the HTTP request lifecycle: CareerSync runs on a
single Cloud Run instance with throttled post-response CPU and no external job
queue.
"""

from __future__ import annotations

import datetime as dt
import hashlib
import json
import logging
import secrets
import tempfile
import urllib.parse
import zipfile
from collections import deque
from collections.abc import Callable, Iterator
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from sqlalchemy import delete, func, or_, select
from sqlalchemy.orm import Session, joinedload, selectinload

from .auth import has_password
from .config import (
    EXPORT_SPOOL_THRESHOLD_BYTES,
    EXPORT_STORAGE_READ_WORKERS,
    MAX_EXPORT_ARCHIVE_BYTES,
    MAX_EXPORT_FILE_BYTES,
    resolve_storage_path,
    settings,
)
from .core.storage import StorageObjectTooLarge, get_storage_client
from .core.time import utcnow
from .db import (
    Applicant,
    ApplicantEmbedding,
    CreditAccount,
    CreditTransaction,
    CreditUsageStats,
    Employer,
    InterviewSession,
    Job,
    JobAlertNotification,
    JobApplication,
    JobRecommendation,
    LearningPath,
    LiveSession,
    LLMParsedRecord,
    SavedSearch,
    Upload,
    User,
    UserFeedback,
)
from .routers.media import avatar_object_key
from .utils import sanitize_filename

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class _ExportBinaryDescriptor:
    """Plain-data descriptor for a stored binary object snapshotted before DB release."""

    storage_path: str
    display_name: str
    arc_path: str


def count_employer_owned_jobs(db: Session, user: User) -> int:
    """Return how many Job listings belong to ``user``'s employer profile."""
    employer = getattr(user, "employer", None)
    if employer is None:
        return 0
    return (
        db.scalar(select(func.count()).select_from(Job).where(Job.employer_id == employer.id)) or 0
    )


def _normalize_storage_key(storage_path: str) -> str:
    """Convert a stored upload path into a key acceptable to ``FileStorage``.

    Legacy local rows may store an absolute path inside ``FILE_STORAGE_PATH``.
    Converting those to a relative key lets ``LocalFileStorage`` pass its path
    traversal check; relative keys and GCS keys pass through unchanged.
    """
    raw = (storage_path or "").strip()
    if not raw:
        return ""
    if (settings.STORAGE_BACKEND or "local").lower() != "gcs":
        candidate = Path(raw)
        if candidate.is_absolute():
            try:
                base_root = resolve_storage_path(settings.FILE_STORAGE_PATH)
                return str(candidate.resolve().relative_to(base_root)).replace("\\", "/")
            except ValueError:
                return raw
    return raw


def collect_user_storage_keys(db: Session, user: User) -> tuple[list[str], str]:
    """Collect all upload paths and the avatar object key owned by ``user``.

    Must be called *before* deleting the user's database rows so the object
    keys are available for post-commit storage cleanup.
    """
    applicant_ids = list(db.scalars(select(Applicant.id).where(Applicant.user_id == user.id)).all())
    upload_paths: list[str] = []
    if applicant_ids:
        raw_paths = db.scalars(
            select(Upload.storage_path).where(Upload.applicant_id.in_(applicant_ids))
        ).all()
        seen: set[str] = set()
        for path in raw_paths:
            cleaned = (path or "").strip()
            if cleaned and cleaned not in seen:
                seen.add(cleaned)
                upload_paths.append(cleaned)

    avatar_key = (
        avatar_object_key(user.profile_picture_url, user.id) if user.profile_picture_url else ""
    )
    return upload_paths, avatar_key


def delete_user_rows_and_commit(
    db: Session,
    user: User,
    *,
    before_commit: Callable[[], None] | None = None,
) -> tuple[list[str], str]:
    """Delete ``user`` and all dependent DB rows in a single transaction.

    Explicitly deletes ``ApplicantEmbedding`` and ``UserFeedback`` rows that
    lack ORM cascades on ``Applicant`` so deletion is complete even when the
    database does not enforce foreign-key cascades (e.g. SQLite test stubs).

    Returns ``(upload_paths, avatar_key)`` collected prior to deletion so the
    caller can invoke :func:`cleanup_user_storage_objects` after the commit.
    """
    upload_paths, avatar_key = collect_user_storage_keys(db, user)
    applicant_ids = list(db.scalars(select(Applicant.id).where(Applicant.user_id == user.id)).all())

    if applicant_ids:
        for model in (ApplicantEmbedding, UserFeedback):
            db.execute(
                delete(model)
                .where(model.applicant_id.in_(applicant_ids))
                .execution_options(synchronize_session=False)
            )

    app_filters = [JobApplication.user_id == user.id]
    if applicant_ids:
        app_filters.append(JobApplication.applicant_id.in_(applicant_ids))
    db.execute(
        delete(JobApplication).where(or_(*app_filters)).execution_options(synchronize_session=False)
    )

    for model in (JobAlertNotification, SavedSearch):
        db.execute(
            delete(model)
            .where(model.user_id == user.id)
            .execution_options(synchronize_session=False)
        )

    db.delete(user)
    if before_commit is not None:
        before_commit()
    db.commit()
    return upload_paths, avatar_key


def cleanup_user_storage_objects(
    db: Session,
    upload_paths: list[str],
    avatar_key: str,
) -> None:
    """Remove a deleted user's resume and avatar objects from storage.

    Intended to run *after* the database deletion transaction has committed.
    Storage errors are logged as warnings and never raised so an already
    committed account deletion does not fail.
    """
    if not upload_paths and not avatar_key:
        return

    try:
        storage_client = get_storage_client()
    except Exception as exc:  # noqa: BLE001
        logger.warning("Could not initialize storage client for cleanup: %s", type(exc).__name__)
        return

    for raw_path in upload_paths:
        still_referenced = (
            db.scalars(select(Upload.id).where(Upload.storage_path == raw_path).limit(1)).first()
            is not None
        )
        if still_referenced:
            continue
        key = _normalize_storage_key(raw_path)
        if not key:
            continue
        try:
            storage_client.delete_file(key)
        except Exception as exc:  # noqa: BLE001
            logger.warning("Failed to delete upload object %s from storage: %s", key, exc)

    if avatar_key:
        try:
            storage_client.delete_file(avatar_key)
        except Exception as exc:  # noqa: BLE001
            logger.warning("Failed to delete avatar object %s from storage: %s", avatar_key, exc)


def _hash_deletion_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def build_account_deletion_cancel_url(token: str) -> str:
    """Frontend cancellation link included in the scheduled-deletion email."""
    base = (settings.FRONTEND_URL or "").rstrip("/")
    query = urllib.parse.urlencode({"token": token})
    return f"{base}/cancel-account-deletion?{query}"


def schedule_account_deletion(db: Session, user: User) -> tuple[str, dt.datetime]:
    """Deactivate ``user`` now and schedule permanent purge after the grace window.

    Returns ``(raw_cancel_token, scheduled_for)``. Only the token hash is stored;
    the raw token is emailed to the account address so the link can cancel the
    deletion without an active session.
    """
    grace_days = max(1, int(settings.ACCOUNT_DELETION_GRACE_DAYS or 7))
    now = utcnow()
    scheduled_for = now + dt.timedelta(days=grace_days)
    raw_token = secrets.token_urlsafe(32)
    user.is_active = False
    user.deletion_requested_at = now
    user.deletion_scheduled_for = scheduled_for
    user.deletion_cancel_token_hash = _hash_deletion_token(raw_token)
    db.commit()
    return raw_token, scheduled_for


def cancel_scheduled_deletion(db: Session, token: str) -> User | None:
    """Cancel a pending deletion by its emailed token and reactivate the account."""
    cleaned = (token or "").strip()
    if not cleaned:
        return None
    user = db.scalars(
        select(User).where(User.deletion_cancel_token_hash == _hash_deletion_token(cleaned))
    ).first()
    if user is None or user.deletion_scheduled_for is None:
        return None
    if user.deletion_scheduled_for <= utcnow():
        return None
    user.is_active = True
    user.deletion_requested_at = None
    user.deletion_scheduled_for = None
    user.deletion_cancel_token_hash = None
    db.commit()
    return user


def purge_due_scheduled_deletions(
    db: Session,
    *,
    now: dt.datetime | None = None,
    limit: int = 100,
) -> list[dict[str, Any]]:
    """Permanently delete accounts whose grace period has elapsed.

    Runs inside the request or script that calls it (Cloud Run throttles
    post-response CPU, so there is no background task). Admin accounts and
    employers that still own job listings are skipped and logged.
    """
    cutoff = now or utcnow()
    due = db.scalars(
        select(User)
        .where(
            User.deletion_scheduled_for.is_not(None),
            User.deletion_scheduled_for <= cutoff,
        )
        .order_by(User.deletion_scheduled_for.asc(), User.id.asc())
        .limit(max(1, limit))
    ).all()
    purged: list[dict[str, Any]] = []
    for user in due:
        if (user.role or "").lower() == "admin":
            logger.warning("Skipping scheduled purge of admin account %s", user.id)
            continue
        if count_employer_owned_jobs(db, user):
            logger.warning(
                "Skipping scheduled purge of user %s: employer still owns job listings", user.id
            )
            continue
        user_id = user.id
        email = user.email
        try:
            upload_paths, avatar_key = delete_user_rows_and_commit(db, user)
        except Exception as exc:  # noqa: BLE001
            db.rollback()
            logger.error("Failed to purge scheduled account %s: %s", user_id, type(exc).__name__)
            continue
        cleanup_user_storage_objects(db, upload_paths, avatar_key)
        logger.info("Permanently purged scheduled account %s (%s)", user_id, email)
        purged.append({"user_id": user_id, "email": email})
    return purged


def _iso(value: dt.datetime | None) -> str | None:
    return value.isoformat() if value is not None else None


def _json_bytes(payload: Any) -> bytes:
    return json.dumps(payload, indent=2, default=str, ensure_ascii=False).encode("utf-8")


def _read_storage_file_bytes(
    storage_client: Any,
    raw_path: str,
    *,
    max_bytes: int | None = None,
) -> tuple[bytes | None, str | None]:
    """Read a stored object without loading oversized files into memory.

    Returns ``(content, skip_reason)``. Uses ``read_bytes_limited`` when the
    client provides it (both shipped storage backends do), falling back to a
    post-read length check for simple test doubles.
    """
    if max_bytes is None:
        max_bytes = MAX_EXPORT_FILE_BYTES
    key = _normalize_storage_key(raw_path)
    if not key:
        return None, "not_found"
    limited_reader = getattr(type(storage_client), "read_bytes_limited", None)
    if limited_reader is not None:
        try:
            content = limited_reader(storage_client, key, max_bytes)
        except StorageObjectTooLarge:
            return None, "file_too_large"
        except Exception as exc:  # noqa: BLE001
            logger.warning("Could not read storage object %s for data export: %s", key, exc)
            return None, "read_error"
        if content is None:
            return None, "not_found"
        if len(content) > max_bytes:
            return None, "file_too_large"
        return content, None
    try:
        content = storage_client.read_bytes(key)
    except Exception as exc:  # noqa: BLE001
        logger.warning("Could not read storage object %s for data export: %s", key, exc)
        return None, "read_error"
    if content is None:
        return None, "not_found"
    if len(content) > max_bytes:
        return None, "file_too_large"
    return content, None


def _iter_storage_reads_bounded(
    storage_client: Any,
    descriptors: list[_ExportBinaryDescriptor],
    max_workers: int,
) -> Iterator[tuple[_ExportBinaryDescriptor, bytes | None, str | None]]:
    """Fetch binary export objects with bounded concurrency in deterministic order.

    At most ``max_workers`` storage reads are in flight simultaneously so peak
    instance memory stays bounded even when an account owns many large files.
    Worker threads only touch ``storage_client`` and plain string keys—never
    SQLAlchemy sessions or ORM models. ``get_storage_client()`` returns the
    process-wide singleton, so backends must be safe for concurrent reads;
    LocalFileStorage does stat/read per call, GCSFileStorage's client is
    thread-safe and its signed-URL cache is guarded by ``_cache_lock``.
    """
    if not descriptors:
        return

    worker_count = max(1, min(max_workers, len(descriptors)))
    if worker_count == 1:
        for desc in descriptors:
            content, skip_reason = _read_storage_file_bytes(storage_client, desc.storage_path)
            yield desc, content, skip_reason
        return

    with ThreadPoolExecutor(max_workers=worker_count) as executor:
        in_flight: deque[
            tuple[_ExportBinaryDescriptor, Future[tuple[bytes | None, str | None]]]
        ] = deque()
        next_idx = 0

        def _fill_window() -> None:
            nonlocal next_idx
            while next_idx < len(descriptors) and len(in_flight) < worker_count:
                desc = descriptors[next_idx]
                future = executor.submit(
                    _read_storage_file_bytes, storage_client, desc.storage_path
                )
                in_flight.append((desc, future))
                next_idx += 1

        _fill_window()
        while in_flight:
            desc, future = in_flight.popleft()
            try:
                content, skip_reason = future.result()
            except Exception as exc:  # noqa: BLE001
                logger.warning(
                    "Could not read storage object %s for data export: %s",
                    desc.storage_path,
                    exc,
                )
                content, skip_reason = None, "read_error"
            _fill_window()
            yield desc, content, skip_reason


def build_user_data_export_archive(
    db: Session,
    user: User,
) -> tuple[tempfile.SpooledTemporaryFile[bytes], str]:
    """Build a bounded ZIP archive containing ``user``'s JSON records and files.

    Returns ``(spooled_file, download_filename)`` positioned at offset 0.
    The caller is responsible for closing ``spooled_file`` after streaming it.
    """
    exported_at = utcnow()
    date_stamp = exported_at.strftime("%Y%m%d")
    user_id = user.id
    user_email = user.email
    profile_picture_url = user.profile_picture_url
    download_name = f"careersync-data-export-{user_id}-{date_stamp}.zip"

    employer = db.scalars(select(Employer).where(Employer.user_id == user_id)).first()
    applicant = db.scalars(
        select(Applicant).where(Applicant.user_id == user_id).order_by(Applicant.id.desc())
    ).first()

    # 1. Account profile (explicit allowlist — never export password hashes or tokens)
    account_data: dict[str, Any] = {
        "id": user_id,
        "email": user_email,
        "name": user.name,
        "phone": user.phone,
        "role": user.role,
        "is_active": bool(getattr(user, "is_active", True)),
        "is_verified": bool(getattr(user, "is_verified", False)),
        "login_method": getattr(user, "login_method", "password"),
        "has_password": has_password(user),
        "created_at": _iso(user.created_at),
        "updated_at": _iso(user.updated_at),
    }
    if employer is not None:
        account_data["employer_profile"] = {
            "id": employer.id,
            "company_name": employer.company_name,
            "website": employer.website,
            "location_city": employer.location_city,
            "location_state": employer.location_state,
            "description": employer.description,
            "is_verified": bool(employer.is_verified),
            "created_at": _iso(employer.created_at),
            "updated_at": _iso(employer.updated_at),
        }

    # 2. Applicant-owned datasets
    applicant_data: dict[str, Any] | None = None
    parsed_resume_data: dict[str, Any] | None = None
    uploads_rows: list[Upload] = []
    applications_data: list[dict[str, Any]] = []
    recommendations_data: list[dict[str, Any]] = []
    interviews_data: list[dict[str, Any]] = []
    live_interviews_data: list[dict[str, Any]] = []
    learning_paths_data: list[dict[str, Any]] = []
    feedback_data: list[dict[str, Any]] = []
    credits_data: dict[str, Any] | None = None

    if applicant is not None:
        applicant_data = {
            "id": applicant.id,
            "applicant_id": applicant.applicant_id,
            "display_name": applicant.display_name,
            "location_city": applicant.location_city,
            "location_state": applicant.location_state,
            "country": applicant.country,
            "preferred_locations": applicant.preferred_locations,
            "candidate_profile": applicant.candidate_profile,
            "created_at": _iso(applicant.created_at),
            "updated_at": _iso(applicant.updated_at),
        }

        parsed = db.scalars(
            select(LLMParsedRecord).where(LLMParsedRecord.applicant_id == applicant.id)
        ).first()
        if parsed is not None:
            parsed_resume_data = {
                "applicant_id": parsed.applicant_id,
                "normalized": parsed.normalized,
                "raw_llm_output": parsed.raw_llm_output,
                "per_section_confidence": parsed.per_section_confidence,
                "parse_status": parsed.parse_status,
                "needs_review": parsed.needs_review,
                "unrecognized_skills": parsed.unrecognized_skills,
                "created_at": _iso(parsed.created_at),
                "updated_at": _iso(parsed.updated_at),
            }

        uploads_rows = list(
            db.scalars(
                select(Upload)
                .where(Upload.applicant_id == applicant.id)
                .order_by(Upload.created_at.desc(), Upload.id.desc())
            ).all()
        )

        applications = db.scalars(
            select(JobApplication)
            .options(joinedload(JobApplication.job))
            .where(JobApplication.applicant_id == applicant.id)
            .order_by(JobApplication.applied_at.desc(), JobApplication.id.desc())
        ).all()
        for app_row in applications:
            job = getattr(app_row, "job", None)
            applications_data.append(
                {
                    "id": app_row.id,
                    "job_id": app_row.job_id,
                    "job_title": job.title if job else None,
                    "upload_id": app_row.upload_id,
                    "cover_letter": app_row.cover_letter,
                    "status": app_row.status,
                    "applied_at": _iso(app_row.applied_at),
                    "updated_at": _iso(app_row.updated_at),
                }
            )

        recommendations = db.scalars(
            select(JobRecommendation)
            .options(joinedload(JobRecommendation.job))
            .where(JobRecommendation.applicant_id == applicant.id)
            .order_by(JobRecommendation.created_at.desc(), JobRecommendation.id.desc())
        ).all()
        for rec in recommendations:
            job = getattr(rec, "job", None)
            recommendations_data.append(
                {
                    "id": rec.id,
                    "job_id": rec.job_id,
                    "job_title": job.title if job else None,
                    "score": rec.score,
                    "status": rec.status,
                    "is_saved": rec.is_saved,
                    "explanation": rec.explanation,
                    "explain": rec.explain,
                    "score_breakdown": rec.score_breakdown,
                    "computed_at": _iso(rec.computed_at),
                    "created_at": _iso(rec.created_at),
                }
            )

        sessions = db.scalars(
            select(InterviewSession)
            .options(
                selectinload(InterviewSession.questions),
                selectinload(InterviewSession.answers),
            )
            .where(InterviewSession.applicant_id == applicant.id)
            .order_by(InterviewSession.created_at.desc())
        ).all()
        for sess in sessions:
            interviews_data.append(
                {
                    "id": sess.id,
                    "interview_type": sess.interview_type,
                    "difficulty": sess.difficulty,
                    "total_questions": sess.total_questions,
                    "voice_mode": sess.voice_mode,
                    "topic_focus": sess.topic_focus,
                    "interviewer_persona": sess.interviewer_persona,
                    "status": sess.status,
                    "overall_score": sess.overall_score,
                    "study_plan": sess.study_plan,
                    "created_at": _iso(sess.created_at),
                    "completed_at": _iso(sess.completed_at),
                    "questions": [
                        {
                            "id": q.id,
                            "order_index": q.order_index,
                            "question_text": q.question_text,
                            "skill_tag": q.skill_tag,
                            "difficulty_level": q.difficulty_level,
                            "question_type": q.question_type,
                            "created_at": _iso(q.created_at),
                        }
                        for q in sorted(sess.questions, key=lambda item: item.order_index)
                    ],
                    "answers": [
                        {
                            "id": a.id,
                            "question_id": a.question_id,
                            "answer_text": a.answer_text,
                            "score": a.score,
                            "feedback": a.feedback,
                            "strength": a.strength,
                            "missing_concepts": a.missing_concepts,
                            "status": a.status,
                            "created_at": _iso(a.created_at),
                            "evaluated_at": _iso(a.evaluated_at),
                        }
                        for a in sess.answers
                    ],
                }
            )

        live_sessions = db.scalars(
            select(LiveSession)
            .options(
                selectinload(LiveSession.turns),
                selectinload(LiveSession.events),
                selectinload(LiveSession.debrief),
            )
            .where(LiveSession.applicant_id == applicant.id)
            .order_by(LiveSession.created_at.desc())
        ).all()
        for live in live_sessions:
            live_interviews_data.append(
                {
                    "id": live.id,
                    "problem_id": live.problem_id,
                    "status": live.status,
                    "mode": live.mode,
                    "duration_sec": live.duration_sec,
                    "job_id": live.job_id,
                    "role_source": live.role_source,
                    "role_title": live.role_title,
                    "role_context": live.role_context,
                    "notepad": live.notepad,
                    "overall_score": live.overall_score,
                    "started_at": _iso(live.started_at),
                    "ended_at": _iso(live.ended_at),
                    "completed_at": _iso(live.completed_at),
                    "created_at": _iso(live.created_at),
                    "turns": [
                        {
                            "id": t.id,
                            "role": t.role,
                            "text": t.text,
                            "ts": _iso(t.ts),
                        }
                        for t in sorted(live.turns, key=lambda item: item.id)
                    ],
                    "events": [
                        {
                            "id": ev.id,
                            "type": ev.type,
                            "payload": ev.payload,
                            "created_at": _iso(ev.created_at),
                        }
                        for ev in sorted(live.events, key=lambda item: item.id)
                    ],
                    "debrief": (
                        {
                            "payload": live.debrief.payload,
                            "created_at": _iso(live.debrief.created_at),
                        }
                        if live.debrief is not None
                        else None
                    ),
                }
            )

        learning_paths = db.scalars(
            select(LearningPath)
            .where(LearningPath.applicant_id == applicant.id)
            .order_by(LearningPath.created_at.desc(), LearningPath.id.desc())
        ).all()
        for lp in learning_paths:
            learning_paths_data.append(
                {
                    "id": lp.id,
                    "job_id": lp.job_id,
                    "title": lp.title,
                    "generated_from": lp.generated_from,
                    "source_session_id": lp.source_session_id,
                    "generation_source": lp.generation_source,
                    "skill_gaps": lp.skill_gaps,
                    "priority_skills": lp.priority_skills,
                    "recommended_courses": lp.recommended_courses,
                    "recommended_projects": lp.recommended_projects,
                    "practice_problems": lp.practice_problems,
                    "topics_outline": lp.topics_outline,
                    "status": lp.status,
                    "progress_percentage": lp.progress_percentage,
                    "completed_items": lp.completed_items,
                    "is_deleted": lp.is_deleted,
                    "created_at": _iso(lp.created_at),
                    "updated_at": _iso(lp.updated_at),
                }
            )

        feedback_rows = db.scalars(
            select(UserFeedback)
            .where(UserFeedback.applicant_id == applicant.id)
            .order_by(UserFeedback.timestamp.desc(), UserFeedback.id.desc())
        ).all()
        for fb in feedback_rows:
            feedback_data.append(
                {
                    "id": fb.id,
                    "job_id": fb.job_id,
                    "action_type": fb.action_type,
                    "timestamp": _iso(fb.timestamp),
                }
            )

        credit_account = db.scalars(
            select(CreditAccount).where(CreditAccount.applicant_id == applicant.id)
        ).first()
        if credit_account is not None:
            tx_rows = db.scalars(
                select(CreditTransaction)
                .where(CreditTransaction.account_id == credit_account.id)
                .order_by(CreditTransaction.created_at.desc(), CreditTransaction.id.desc())
            ).all()
            usage = db.scalars(
                select(CreditUsageStats).where(CreditUsageStats.account_id == credit_account.id)
            ).first()
            credits_data = {
                "account": {
                    "id": credit_account.id,
                    "current_credits": credit_account.current_credits,
                    "total_earned": credit_account.total_earned,
                    "total_spent": credit_account.total_spent,
                    "weekly_credit_limit": credit_account.weekly_credit_limit,
                    "is_premium": bool(credit_account.is_premium),
                    "premium_expires_at": _iso(credit_account.premium_expires_at),
                    "last_refill_at": _iso(credit_account.last_refill_at),
                    "next_refill_at": _iso(credit_account.next_refill_at),
                    "created_at": _iso(credit_account.created_at),
                },
                "transactions": [
                    {
                        "id": tx.id,
                        "transaction_type": tx.transaction_type,
                        "amount": tx.amount,
                        "balance_after": tx.balance_after,
                        "activity_type": tx.activity_type,
                        "reference_id": tx.reference_id,
                        "reference_type": tx.reference_type,
                        "description": tx.description,
                        "metadata": tx.transaction_metadata,
                        "created_at": _iso(tx.created_at),
                    }
                    for tx in tx_rows
                ],
                "usage_stats": (
                    {
                        "credits_used_today": usage.credits_used_today,
                        "credits_used_this_week": usage.credits_used_this_week,
                        "micro_sessions_today": usage.micro_sessions_today,
                        "coding_questions_today": usage.coding_questions_today,
                        "full_interviews_this_week": usage.full_interviews_this_week,
                        "project_ideas_this_week": usage.project_ideas_this_week,
                        "updated_at": _iso(usage.updated_at),
                    }
                    if usage is not None
                    else None
                ),
            }

    uploads_metadata = [
        {
            "id": up.id,
            "file_name": up.file_name,
            "file_type": up.file_type,
            "label": up.label,
            "is_primary": bool(up.is_primary),
            "ocr_used": bool(up.ocr_used),
            "archived_at": _iso(up.archived_at),
            "created_at": _iso(up.created_at),
        }
        for up in uploads_rows
    ]

    binary_descriptors: list[_ExportBinaryDescriptor] = []
    for up in uploads_rows:
        if not up.storage_path:
            continue
        safe_name = sanitize_filename(
            up.file_name or Path(up.storage_path).name or f"resume_{up.id}.pdf"
        )
        binary_descriptors.append(
            _ExportBinaryDescriptor(
                storage_path=up.storage_path,
                display_name=up.file_name or f"upload_{up.id}",
                arc_path=f"files/resumes/{up.id}_{safe_name}",
            )
        )

    if profile_picture_url:
        avatar_key = avatar_object_key(profile_picture_url, user_id)
        if avatar_key:
            safe_avatar = sanitize_filename(Path(avatar_key).name or "avatar.png")
            binary_descriptors.append(
                _ExportBinaryDescriptor(
                    storage_path=avatar_key,
                    display_name=Path(avatar_key).name,
                    arc_path=f"files/avatar/{safe_avatar}",
                )
            )

    # Release the read transaction before remote storage reads and ZIP deflation so
    # this request does not pin a pooled database connection during slow I/O.
    if callable(getattr(db, "in_transaction", None)) and db.in_transaction():
        db.rollback()

    # 3. Assemble bounded ZIP archive (spooled to disk above 5 MiB)
    spooled: tempfile.SpooledTemporaryFile[bytes] = tempfile.SpooledTemporaryFile(
        max_size=EXPORT_SPOOL_THRESHOLD_BYTES, mode="w+b"
    )
    included_files: list[str] = []
    skipped_files: list[dict[str, str]] = []
    total_binary_bytes = 0

    try:
        storage_client = get_storage_client()
    except Exception as exc:  # noqa: BLE001
        logger.warning("Storage client unavailable during data export: %s", type(exc).__name__)
        storage_client = None

    with zipfile.ZipFile(spooled, mode="w", compression=zipfile.ZIP_DEFLATED) as zf:
        json_entries: list[tuple[str, Any]] = [
            ("account.json", account_data),
            ("applicant_profile.json", applicant_data),
            ("parsed_resume.json", parsed_resume_data),
            ("uploads.json", uploads_metadata),
            ("job_applications.json", applications_data),
            ("job_recommendations.json", recommendations_data),
            ("interview_sessions.json", interviews_data),
            ("live_interview_sessions.json", live_interviews_data),
            ("learning_paths.json", learning_paths_data),
            ("user_feedback.json", feedback_data),
            ("credits.json", credits_data),
        ]
        for entry_name, payload in json_entries:
            zf.writestr(entry_name, _json_bytes(payload))
            included_files.append(entry_name)

        if storage_client is not None:
            for desc, content, skip_reason in _iter_storage_reads_bounded(
                storage_client,
                binary_descriptors,
                EXPORT_STORAGE_READ_WORKERS,
            ):
                if content is None:
                    skipped_files.append(
                        {
                            "file": desc.display_name,
                            "reason": skip_reason or "not_found",
                        }
                    )
                    continue
                size = len(content)
                if total_binary_bytes + size > MAX_EXPORT_ARCHIVE_BYTES:
                    skipped_files.append({"file": desc.display_name, "reason": "archive_limit"})
                    continue
                zf.writestr(desc.arc_path, content)
                included_files.append(desc.arc_path)
                total_binary_bytes += size

        manifest = {
            "exported_at": _iso(exported_at),
            "user_id": user_id,
            "email": user_email,
            "included_files": included_files,
            "skipped_files": skipped_files,
            "total_binary_bytes": total_binary_bytes,
        }
        zf.writestr("manifest.json", _json_bytes(manifest))

    spooled.seek(0)
    return spooled, download_name
