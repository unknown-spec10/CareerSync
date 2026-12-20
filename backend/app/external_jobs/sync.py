"""External board sync: fetch concurrently, write each company independently."""

from __future__ import annotations

import asyncio
import logging
import random
import threading
from dataclasses import dataclass, field
from typing import Any

from sqlalchemy import select, update
from sqlalchemy.orm import Session, defer, joinedload, sessionmaker

from ..config import settings
from ..core.time import utcnow
from ..db import ExternalJobSource, Job, TrackedCompany
from .adapters import (
    NormalizedJob,
    canonical_work_type,
    fetch_board_safe,
    make_client,
)
from .classification import (
    INDIA_LOCATION_RE,
    classify_experience_tier,
    extract_min_experience_years,
    is_india_location,
)
from .enrichment import content_hash, extract_job_skills, skills_payload
from .sanitize import html_to_text

logger = logging.getLogger(__name__)

MAX_CONCURRENCY = 4
POLITE_DELAY_RANGE = (0.2, 0.4)
SYNC_RETRY_BACKOFF_SECONDS = 1.0
SYNC_MAX_RETRIES = 2
EMPTY_BOARD_GUARD_MIN_ACTIVE = 10
BULK_TOUCH_BATCH_SIZE = 500
_SUBMITTED_EXCLUDED = ("saved", "in_progress")

_sync_lock = threading.Lock()


class SyncInProgressError(RuntimeError):
    """Raised when a second sync starts while one is already running."""


@dataclass
class _CompanySnapshot:
    id: int
    name: str
    ats_type: str
    board_token: str
    region_hint: str | None


@dataclass
class SyncCompanyResult:
    company_id: int
    name: str
    ats_type: str
    board_token: str
    fetched: int = 0
    upserted: int = 0
    deactivated: int = 0
    errors: list[str] = field(default_factory=list)
    status: str = "ok"

    def to_dict(self) -> dict[str, Any]:
        return {
            "company_id": self.company_id,
            "name": self.name,
            "ats_type": self.ats_type,
            "board_token": self.board_token,
            "fetched": self.fetched,
            "upserted": self.upserted,
            "deactivated": self.deactivated,
            "errors": list(self.errors),
            "status": self.status,
        }


def _load_company_snapshots(db: Session, company_id: int | None = None) -> list[_CompanySnapshot]:
    stmt = select(TrackedCompany)
    if company_id is not None:
        stmt = stmt.where(TrackedCompany.id == company_id)
    else:
        stmt = stmt.where(TrackedCompany.is_active.is_(True))
    rows = db.scalars(stmt.order_by(TrackedCompany.id.asc())).all()
    return [
        _CompanySnapshot(
            id=row.id,
            name=row.name,
            ats_type=row.ats_type,
            board_token=row.board_token,
            region_hint=row.region_hint,
        )
        for row in rows
    ]


def _load_snapshots_in_session(
    session_factory: Any, company_id: int | None = None
) -> list[_CompanySnapshot]:
    with session_factory() as db:
        snapshots = _load_company_snapshots(db, company_id=company_id)
        db.rollback()
        return snapshots


def _record_sync_failure(session_factory: Any, company_id: int, error: str) -> None:
    with session_factory() as db:
        company = db.get(TrackedCompany, company_id)
        if company is None:
            return
        company.last_sync_status = "error"
        company.last_error = str(error)[:1000]
        company.consecutive_failures = int(company.consecutive_failures or 0) + 1
        company.updated_at = utcnow()
        db.commit()


def _primary_location(locations: list[str]) -> str | None:
    cleaned = [str(loc or "").strip() for loc in (locations or []) if str(loc or "").strip()]
    for loc in cleaned:
        if INDIA_LOCATION_RE.search(loc):
            return loc[:100]
    return cleaned[0][:100] if cleaned else None


def _existing_listing_needs_update(
    source: ExternalJobSource,
    job_row: Job,
    company: TrackedCompany,
    item: NormalizedJob,
    info: dict[str, Any],
) -> bool:
    """Return True when an existing listing requires ORM column updates."""
    if source.content_hash != info["content_hash"]:
        return True
    if not source.is_active or job_row.status != "approved":
        return True
    if job_row.expires_at is not None or job_row.source_type != "external":
        return True
    return (
        source.apply_url != item.apply_url
        or source.department != item.department
        or source.compensation_text != item.compensation_text
        or (item.posted_at is not None and source.posted_at != item.posted_at)
        or source.company_id != company.id
        or job_row.employer_id != company.employer_id
        or source.ats_type != company.ats_type
        or source.board_token != company.board_token
    )


def _apply_sync_success(
    db: Session,
    company: TrackedCompany,
    raw_jobs: list[NormalizedJob],
    sync_started_at: Any,
) -> tuple[int, int, int]:
    """Apply one company's successful fetch. Returns ``(fetched, upserted, deactivated)``."""
    fetched = len(raw_jobs or [])
    all_sources = list(
        db.scalars(
            select(ExternalJobSource)
            .where(ExternalJobSource.company_id == company.id)
            .options(
                joinedload(ExternalJobSource.job),
                defer(ExternalJobSource.description_html),
            )
        ).all()
    )
    active_sources = [source for source in all_sources if source.is_active]

    # Empty-board guard: first valid empty response for a populated board is
    # recorded as a warning and skips deactivation; the second consecutive one
    # is allowed to close the stale listings.
    skip_deactivation = False
    if fetched == 0 and len(active_sources) >= EMPTY_BOARD_GUARD_MIN_ACTIVE:
        streak = int(company.consecutive_empty_syncs or 0)
        if streak < 1:
            company.consecutive_empty_syncs = streak + 1
            skip_deactivation = True
            logger.warning(
                "External sync empty-board guard: %s (%s/%s) returned 0 jobs with %d active; "
                "skipping deactivation for this run",
                company.name,
                company.ats_type,
                company.board_token,
                len(active_sources),
            )
        else:
            company.consecutive_empty_syncs = 0
    else:
        company.consecutive_empty_syncs = 0

    by_external_id = {source.external_job_id: source for source in all_sources}

    # Enrich each qualifying posting once. This is deterministic/offline; no
    # embeddings are computed during sync.
    qualifying: list[tuple[NormalizedJob, dict[str, Any]]] = []
    for item in raw_jobs or []:
        description_text = item.description_text or html_to_text(item.description_html)
        tier = classify_experience_tier(item.title, description_text)
        india = is_india_location(item.locations, description_text)
        if not settings.STORE_NON_INDIA_JOBS and not india:
            continue
        min_years = extract_min_experience_years(description_text, tier)
        digest = content_hash(
            item.title,
            description_text,
            item.locations,
            item.workplace_type,
            description_html=item.description_html,
        )
        qualifying.append(
            (
                item,
                {
                    "description_text": description_text,
                    "tier": tier,
                    "india": india,
                    "min_years": min_years,
                    "content_hash": digest,
                },
            )
        )

    upserted = 0
    seen_ids: set[str] = set()
    pending_new: list[tuple[Job, NormalizedJob, dict[str, Any]]] = []
    unchanged_job_ids: list[int] = []

    for item, info in qualifying:
        if item.external_job_id in seen_ids:
            continue
        seen_ids.add(item.external_job_id)
        source = by_external_id.get(item.external_job_id)

        if source is None:
            required, optional = extract_job_skills(info["description_text"])
            created_at = item.posted_at or sync_started_at
            job_row = Job(
                employer_id=company.employer_id,
                title=item.title,
                description=info["description_text"] or "",
                location_city=_primary_location(item.locations),
                location_state=None,
                work_type=canonical_work_type(item.workplace_type),
                min_experience_years=info["min_years"],
                min_cgpa=None,
                required_skills=skills_payload(required, level="required"),
                optional_skills=skills_payload(optional, level="optional"),
                status="approved",
                source_type="external",
                experience_tier=info["tier"],
                expires_at=None,
                created_at=created_at,
                updated_at=sync_started_at,
            )
            pending_new.append((job_row, item, info))
            upserted += 1
            continue

        job_row = source.job
        if job_row is None:
            continue

        if not _existing_listing_needs_update(source, job_row, company, item, info):
            unchanged_job_ids.append(source.job_id)
            upserted += 1
            continue

        content_changed = source.content_hash != info["content_hash"]
        if content_changed:
            required, optional = extract_job_skills(info["description_text"])
        else:
            required, optional = [], []

        job_row.employer_id = company.employer_id
        job_row.title = item.title
        job_row.description = info["description_text"] or ""
        job_row.location_city = _primary_location(item.locations)
        job_row.work_type = canonical_work_type(item.workplace_type)
        job_row.min_experience_years = info["min_years"]
        job_row.status = "approved"  # reactivates a previously expired posting
        job_row.source_type = "external"
        job_row.experience_tier = info["tier"]
        job_row.expires_at = None
        job_row.updated_at = sync_started_at
        if content_changed:
            job_row.required_skills = skills_payload(required, level="required")
            job_row.optional_skills = skills_payload(optional, level="optional")
        source.company_id = company.id
        source.ats_type = company.ats_type
        source.board_token = company.board_token
        source.apply_url = item.apply_url
        source.department = item.department
        source.locations = item.locations
        source.workplace_type = item.workplace_type
        source.description_html = item.description_html
        source.compensation_text = item.compensation_text
        source.is_india_eligible = bool(info["india"])
        source.experience_tier = info["tier"]
        if item.posted_at is not None:
            source.posted_at = item.posted_at
        source.last_seen_at = sync_started_at
        source.content_hash = info["content_hash"]
        source.is_active = True
        source.updated_at = sync_started_at
        upserted += 1

    if pending_new:
        db.add_all([job_row for job_row, _, _ in pending_new])
        db.flush()
        new_sources = [
            ExternalJobSource(
                job_id=job_row.id,
                company_id=company.id,
                ats_type=company.ats_type,
                board_token=company.board_token,
                external_job_id=item.external_job_id,
                apply_url=item.apply_url,
                department=item.department,
                locations=item.locations,
                workplace_type=item.workplace_type,
                description_html=item.description_html,
                compensation_text=item.compensation_text,
                is_india_eligible=bool(info["india"]),
                experience_tier=info["tier"],
                posted_at=item.posted_at,
                first_seen_at=sync_started_at,
                last_seen_at=sync_started_at,
                content_hash=info["content_hash"],
                is_active=True,
            )
            for job_row, item, info in pending_new
        ]
        db.add_all(new_sources)

    if unchanged_job_ids:
        for start in range(0, len(unchanged_job_ids), BULK_TOUCH_BATCH_SIZE):
            batch = unchanged_job_ids[start : start + BULK_TOUCH_BATCH_SIZE]
            db.execute(
                update(ExternalJobSource)
                .where(ExternalJobSource.job_id.in_(batch))
                .values(last_seen_at=sync_started_at)
                .execution_options(synchronize_session=False)
            )

    deactivated = 0
    if not skip_deactivation:
        for source in active_sources:
            if source.external_job_id in seen_ids:
                continue
            source.is_active = False
            source.updated_at = sync_started_at
            job_row = source.job
            if job_row is not None and job_row.source_type == "external":
                job_row.status = "expired"
                job_row.updated_at = sync_started_at
            deactivated += 1

    company.last_sync_status = "ok"
    company.last_error = None
    company.consecutive_failures = 0
    company.last_synced_at = sync_started_at
    company.updated_at = sync_started_at
    return fetched, upserted, deactivated


def _commit_company_sync(
    session_factory: Any,
    company_id: int,
    jobs: list[NormalizedJob],
    sync_started_at: Any,
) -> tuple[int, int, int]:
    with session_factory() as db:
        company = db.get(TrackedCompany, company_id)
        if company is None:
            raise RuntimeError("Tracked company no longer exists")
        fetched, upserted, deactivated = _apply_sync_success(db, company, jobs, sync_started_at)
        db.commit()
        return fetched, upserted, deactivated


async def _fetch_all(
    snapshots: list[_CompanySnapshot],
    client: Any,
    semaphore: asyncio.Semaphore,
    polite_delay: tuple[float, float],
) -> list[tuple[list[NormalizedJob] | None, str | None]]:
    async def one(snapshot: _CompanySnapshot):
        async with semaphore:
            low, high = polite_delay
            if high > 0:
                await asyncio.sleep(random.uniform(low, high))
            return await fetch_board_safe(
                client,
                snapshot.ats_type,
                snapshot.board_token,
                snapshot.region_hint,
                max_retries=SYNC_MAX_RETRIES,
                backoff_base=SYNC_RETRY_BACKOFF_SECONDS,
            )

    return list(await asyncio.gather(*(one(s) for s in snapshots)))


async def _await_in_thread(func: Any, *args: Any) -> Any:
    """Await a worker-thread call, waiting out the worker if the task is cancelled.

    The sync lock is released in ``finally``; if cancellation returned while the
    worker still held a DB transaction, another sync could overlap it. Shielding
    the future and awaiting it on cancellation keeps the lock honest.
    """
    loop = asyncio.get_running_loop()
    future = loop.run_in_executor(None, func, *args)
    try:
        return await asyncio.shield(future)
    except asyncio.CancelledError:
        try:
            await future
        except Exception:  # noqa: BLE001 - cancellation wins; surface it to caller
            pass
        raise


async def sync_all_companies(
    session_factory: Any = None,
    *,
    company_id: int | None = None,
    client: Any = None,
    concurrency: int = MAX_CONCURRENCY,
    polite_delay: tuple[float, float] = POLITE_DELAY_RANGE,
) -> list[SyncCompanyResult]:
    """Sync all active boards (or one company), returning per-company summaries.

    HTTP fetches happen outside any database transaction. Each company's upsert
    and deactivation then commits in its own fresh session, so a broken board
    cannot roll back another company or hold a connection during network I/O.
    """
    if session_factory is None:
        from ..db import SessionLocal

        session_factory = SessionLocal

    if not _sync_lock.acquire(blocking=False):
        raise SyncInProgressError("An external job sync is already in progress")
    try:
        snapshots = await _await_in_thread(_load_snapshots_in_session, session_factory, company_id)
        if not snapshots:
            return []

        own_client = client is None
        http_client = client if client is not None else make_client()
        semaphore = asyncio.Semaphore(max(1, int(concurrency)))
        try:
            fetch_results = await _fetch_all(snapshots, http_client, semaphore, polite_delay)
        finally:
            if own_client:
                await http_client.aclose()

        results: list[SyncCompanyResult] = []
        for snapshot, (jobs, error) in zip(snapshots, fetch_results):
            result = SyncCompanyResult(
                company_id=snapshot.id,
                name=snapshot.name,
                ats_type=snapshot.ats_type,
                board_token=snapshot.board_token,
            )
            if error is not None or jobs is None:
                result.status = "error"
                result.errors.append(error or "fetch failed")
                try:
                    await _await_in_thread(
                        _record_sync_failure,
                        session_factory,
                        snapshot.id,
                        error or "fetch failed",
                    )
                except Exception:  # noqa: BLE001 - never abort the remaining companies
                    logger.exception("Failed to record sync error for company %s", snapshot.id)
                results.append(result)
                continue

            sync_started_at = utcnow()
            try:
                fetched, upserted, deactivated = await _await_in_thread(
                    _commit_company_sync,
                    session_factory,
                    snapshot.id,
                    jobs,
                    sync_started_at,
                )
                result.fetched = fetched
                result.upserted = upserted
                result.deactivated = deactivated
                result.status = "ok"
            except Exception as exc:  # noqa: BLE001 - one company's commit must not stop others
                logger.exception("External sync failed for company %s", snapshot.id)
                result.status = "error"
                result.errors.append(f"database error: {type(exc).__name__}")
                try:
                    await _await_in_thread(
                        _record_sync_failure,
                        session_factory,
                        snapshot.id,
                        f"database error: {type(exc).__name__}",
                    )
                except Exception:  # noqa: BLE001
                    logger.exception("Failed to record sync error for company %s", snapshot.id)
            results.append(result)
        return results
    finally:
        _sync_lock.release()


def make_session_factory(bind: Any) -> Any:
    """Create a short-lived session factory bound to an existing engine/connection."""
    return sessionmaker(bind=bind, autoflush=False, expire_on_commit=False)
