# pyright: reportAttributeAccessIssue=false
"""Embedding and index generation helpers.

Runs the offline MiniLM encoder over an applicant or job and stores the vector, plus the
parse-completion task that persists a parse result and chains the embedding and
recommendation steps. There is no Celery or external worker in this project: the task runs
in-process (a FastAPI BackgroundTask on the demo, or a Cloud Tasks callback in production).
"""

from __future__ import annotations

import hashlib
import logging
from pathlib import Path
from typing import Any, Dict, List, Optional, cast

from .config import settings
from .core.semantic_matching import SemanticMatcher
from .db import Applicant, Job, LLMParsedRecord, SessionLocal
from .resume import profile_view

logger = logging.getLogger(__name__)


def _mark_parse_failed(db, applicant_id: str, applicant: Optional[Applicant]) -> None:
    """Record a parse failure on the existing record, in a fresh transaction.

    ``parse_resume_task`` commits the ``processing`` state before it does any work, so a
    failure that *returns* instead of raising would leave that placeholder saying "still
    running" forever. Best effort by design: the caller's answer is already decided, so a
    failure to write the failed state is logged rather than raised.
    """
    from .config import PARSE_STATUS_FAILED

    applicant_db_id = getattr(applicant, "id", None)
    if applicant_db_id is None:
        # An unknown applicant has no row to mark: `llm_parsed_records.applicant_id` is a
        # foreign key to `applicants.id`.
        return
    try:
        db.rollback()
        record = (
            db.query(LLMParsedRecord)
            .filter(LLMParsedRecord.applicant_id == applicant_db_id)
            .first()
        )
        if record is None:
            return
        record.parse_status = PARSE_STATUS_FAILED
        record.needs_review = True
        db.commit()
    except Exception:
        logger.exception("Could not mark the parse as failed for %s", applicant_id)


def parse_resume_task(applicant_id: str, applicant_dir: str) -> Dict[str, Any]:
    """Parse resume, persist normalized output, and chain embedding→recommendation tasks.
    
    Uses the redesigned async pipeline (run_parse_async) with a DB session for
    two-pass skill normalization. Only triggers recommendations for AUTO_ACCEPT parses.
    """
    import asyncio
    from .resume.parse_service import ResumeParserService
    from .config import (
        PARSE_STATUS_ACCEPTED,
        PARSE_STATUS_PROCESSING,
    )

    from .core.storage import get_local_directory
    # Lazy, like the imports above: importing the upload module at module scope closed a
    # cycle (embedding_tasks → resume.uploads → tasks.dispatch → embedding_tasks). The
    # package import keeps the dependency a call-time lookup, which also means tests can
    # patch `app.resume.uploads.persist_parse_result` and be seen.
    from .resume import uploads

    db = SessionLocal()
    applicant = None
    try:
        applicant = db.query(Applicant).filter(Applicant.applicant_id == applicant_id).first()
        if not applicant:
            # Reported, not raised; there is no record to mark failed because an unknown
            # applicant never had a `processing` placeholder written for it.
            return {"ok": False, "reason": "applicant_not_found", "applicant_id": applicant_id}

        # Mark parse as in-progress — ensure frontend polling returns 'processing' not 'not_started'
        llm_record_existing = db.query(LLMParsedRecord).filter(
            LLMParsedRecord.applicant_id == applicant.id
        ).first()
        if llm_record_existing:
            llm_record_existing.parse_status = PARSE_STATUS_PROCESSING
            db.commit()
        else:
            # Create a minimal placeholder so polling endpoint shows 'processing'
            # rather than 'not_started' for brand-new uploads
            placeholder = LLMParsedRecord(
                applicant_id=applicant.id,
                raw_llm_output={},
                normalized={},
                parse_status=PARSE_STATUS_PROCESSING,
                needs_review=False,
            )
            db.add(placeholder)
            db.commit()
            llm_record_existing = placeholder

        parser = ResumeParserService()

        with get_local_directory(applicant_id) as local_dir:
            p = Path(local_dir)
            if not p.exists():
                # The `processing` row was committed above. Returning without marking it
                # failed used to bypass the exception handler below and leave the record
                # saying "still running" forever.
                _mark_parse_failed(db, applicant_id, applicant)
                return {"ok": False, "reason": "applicant_dir_not_found", "applicant_id": applicant_id}

            # Run the new async pipeline in a fresh event loop (we're in a sync background thread)
            parsed_result = asyncio.run(
                parser.run_parse_async(str(p), applicant_id, db_session=db)
            )

        # Unrecognised skills are appended to the curation queue by the parser. They are
        # deliberately NOT expanded into the taxonomy here: that requires outbound Google
        # Search calls, and Cloud Run throttles CPU to ~0 once this response is sent, so a
        # fire-and-forget thread would be frozen mid-flight. Run the offline job instead:
        # ``python scripts/expand_unrecognized_skills.py``.

        # Persist the outcome through the same helper the synchronous parse route uses, so
        # the two entry points cannot drift apart again (the sync path used to skip the
        # human_reviews row and the chain below).
        uploads.persist_parse_result(applicant, parsed_result, db)

        parse_status = parsed_result.get("parse_status", PARSE_STATUS_ACCEPTED)

        # Only chain embedding + recommendations for AUTO_ACCEPT quality data
        if parse_status == PARSE_STATUS_ACCEPTED:
            logger.info(
                "AUTO_ACCEPT: generating embedding+recommendations for applicant (db_id=%s)",
                applicant.id,
            )
            # Embed-once: persist applicant vectors at parse time so the
            # recommendation request path reads stored vectors (cache hits).
            # `generate_resume_embedding_task` is NOT called as well: it delegates to
            # `ensure_applicant_embeddings` (see its docstring), so calling both wrote
            # the same two variants twice.
            try:
                from .recommendation.precompute import ensure_applicant_embeddings
                ensure_applicant_embeddings(applicant, db)
            except Exception as e:
                logger.warning(f"Applicant embedding precompute failed: {e}")
            try:
                generate_recommendations_task(None, applicant.id)
            except Exception as e:
                # The parse is committed as accepted and the index chain is optional:
                # `persist_recommendations` re-raises a rejected write, and letting that
                # reach the handler below rewrote a successful parse as failed.
                logger.warning(
                    "Post-parse chain failed for applicant (db_id=%s); keeping the "
                    "accepted parse: %s",
                    applicant.id,
                    e,
                )
        else:
            logger.info(
                "parse_status=%s for applicant (db_id=%s) — skipping recommendations",
                parse_status,
                applicant.id,
            )

        logger.info(
            "Parsed applicant %s (db_id=%s) — status=%s, confidence=%.3f",
            applicant_id,
            applicant.id,
            parse_status,
            parsed_result.get("overall_confidence", 0.0),
        )

        return {
            "ok": True,
            "applicant_id": applicant_id,
            "db_applicant_id": applicant.id,
            "status": parse_status,
            "overall_confidence": parsed_result.get("overall_confidence", 0.0),
        }
    except Exception:
        # Without this the "processing" row committed above stays there forever: the
        # frontend polls indefinitely and there is no recovery path. Record the failure in
        # a fresh transaction, then re-raise so the traceback reaches the logs.
        logger.exception("Parse task failed for applicant %s", applicant_id)
        _mark_parse_failed(db, applicant_id, applicant)
        raise
    finally:
        db.close()


def generate_recommendations_task(
    embedding_result: Optional[Dict[str, Any]],
    applicant_db_id: int,
) -> Dict[str, Any]:
    """Generate and persist recommendations after embedding step."""
    from .recommendation.service import get_recommendations as facade_get_recommendations

    db = SessionLocal()
    try:
        rec_result = facade_get_recommendations(applicant_db_id, db, purpose="jobs")
        job_recs = rec_result.get("job_recommendations", [])
        return {
            "ok": True,
            "applicant_id": applicant_db_id,
            "status": "recommendations_generated",
            "job_recommendations": len(job_recs),
            "embedding_result": embedding_result,
        }
    finally:
        db.close()


def _hash_payload(payload: str) -> str:
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def _normalize_skill_names(skills: List[Any]) -> List[str]:
    names: List[str] = []
    for item in skills or []:
        if isinstance(item, dict):
            raw = str(item.get("name", "")).strip()
        else:
            raw = str(item).strip()
        if raw:
            names.append(raw)
    # Keep order deterministic while deduplicating.
    return list(dict.fromkeys(names))


def _build_job_payload(job: Job) -> str:
    raw_required = cast(List[Any], job.required_skills or [])
    required = _normalize_skill_names(raw_required)
    city = (job.location_city or "").strip()
    state = (job.location_state or "").strip()
    location = f"{city}, {state}".strip(", ")
    return " | ".join(
        [
            f"title: {job.title or 'unknown'}",
            f"required_skills: {', '.join(required)}",
            f"min_experience_years: {job.min_experience_years if job.min_experience_years is not None else 0}",
            f"work_type: {job.work_type or 'unknown'}",
            f"location: {location if location else 'unknown'}",
        ]
    )


def _build_applicant_payload(applicant: Applicant, normalized: Dict[str, Any]) -> str:
    skills = profile_view.skills(normalized)[:30]

    roles: List[str] = []
    for item in profile_view.experience(normalized)[:3]:
        if item.get("title"):
            roles.append(str(item.get("title")))

    degrees: List[str] = []
    for item in profile_view.education(normalized)[:2]:
        degree = item.get("degree")
        field = item.get("field")
        if degree and field:
            degrees.append(f"{degree} in {field}")
        elif degree:
            degrees.append(str(degree))

    return " | ".join(
        [
            f"skills: {', '.join(skills)}",
            f"experience: {', '.join(roles) if roles else 'not_provided'}",
            f"education: {', '.join(degrees) if degrees else 'not_provided'}",
            f"location: {getattr(applicant, 'location_city', None) or 'unknown'}",
        ]
    )


def generate_job_embedding_task(job_id: int) -> Dict[str, Any]:
    """Generate and persist a job embedding asynchronously."""
    from .db import JobEmbedding

    db = SessionLocal()
    try:
        job = db.query(Job).filter(Job.id == job_id).first()
        if not job:
            return {"ok": False, "reason": "job_not_found", "job_id": job_id}

        payload = _build_job_payload(job)
        payload_hash = _hash_payload(payload)

        existing: Optional[JobEmbedding] = db.query(JobEmbedding).filter(JobEmbedding.job_id == job_id).first()
        if existing is not None and cast(str, existing.source_hash) == payload_hash:
            return {"ok": True, "status": "skipped", "job_id": job_id}

        matcher = SemanticMatcher()
        vector, provider = matcher.embed_text(payload)
        if vector is None:
            raise RuntimeError("embedding_unavailable")

        values = vector.tolist()
        if existing is not None:
            existing.embedding_vector = values
            existing.embedding_provider = provider
            existing.embedding_model = settings.EMBEDDING_MODEL
            existing.source_hash = payload_hash
        else:
            db.add(
                JobEmbedding(
                    job_id=job_id,
                    embedding_vector=values,
                    embedding_provider=provider,
                    embedding_model=settings.EMBEDDING_MODEL,
                    source_hash=payload_hash,
                )
            )

        db.commit()
        # Embed-once: warm the recommendation Embedder cache (pgvector path)
        # at posting time so ranking reads stored vectors per request.
        try:
            from .recommendation.precompute import ensure_job_embeddings
            ensure_job_embeddings(job, db)
        except Exception as e:
            logger.warning(f"Job embedding precompute failed (job_id={job_id}): {e}")
        return {"ok": True, "status": "updated", "job_id": job_id, "provider": provider}
    finally:
        db.close()


def generate_resume_embedding_task(applicant_db_id: int) -> Dict[str, Any]:
    """Generate and persist an applicant resume embedding asynchronously."""
    from .db import ApplicantEmbedding

    db = SessionLocal()
    try:
        applicant = db.query(Applicant).filter(Applicant.id == applicant_db_id).first()
        if not applicant:
            return {"ok": False, "reason": "applicant_not_found", "applicant_id": applicant_db_id}

        parsed = applicant.parsed_record
        if not parsed or not parsed.normalized:
            return {"ok": False, "reason": "parsed_record_not_found", "applicant_id": applicant_db_id}

        payload = _build_applicant_payload(applicant, parsed.normalized)
        payload_hash = _hash_payload(payload)

        existing: Optional[ApplicantEmbedding] = db.query(ApplicantEmbedding).filter(ApplicantEmbedding.applicant_id == applicant_db_id).first()
        if existing is not None and cast(str, existing.source_hash) == payload_hash:
            return {"ok": True, "status": "skipped", "applicant_id": applicant_db_id}

        matcher = SemanticMatcher()
        vector, provider = matcher.embed_text(payload)
        if vector is None:
            raise RuntimeError("embedding_unavailable")

        values = vector.tolist()
        if existing is not None:
            existing.embedding_vector = values
            existing.embedding_provider = provider
            existing.embedding_model = settings.EMBEDDING_MODEL
            existing.source_hash = payload_hash
        else:
            db.add(
                ApplicantEmbedding(
                    applicant_id=applicant_db_id,
                    embedding_vector=values,
                    embedding_provider=provider,
                    embedding_model=settings.EMBEDDING_MODEL,
                    source_hash=payload_hash,
                )
            )

        db.commit()
        return {
            "ok": True,
            "status": "updated",
            "applicant_id": applicant_db_id,
            "provider": provider,
        }
    finally:
        db.close()
