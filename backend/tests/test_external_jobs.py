"""Offline tests for external ATS adapters, classification, sync, and APIs."""

from __future__ import annotations

import asyncio
import datetime
import sys
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event, func, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.auth import get_current_user  # noqa: E402
from app.core.time import utcnow  # noqa: E402
from app.db import (  # noqa: E402
    Applicant,
    Base,
    Employer,
    ExternalJobSource,
    Job,
    JobApplication,
    TrackedCompany,
    User,
)
from app.external_jobs.adapters import (  # noqa: E402
    AdapterError,
    NormalizedJob,
    build_board_url,
    fetch_board,
    parse_ashby,
    parse_greenhouse,
    parse_lever,
)
from app.external_jobs.classification import (  # noqa: E402
    classify_experience_tier,
    extract_min_experience_years,
    is_india_location,
)
from app.external_jobs.enrichment import extract_job_skills  # noqa: E402
from app.external_jobs.sanitize import (  # noqa: E402
    is_valid_apply_url,
    sanitize_description,
    sanitize_description_html,
)
from app.external_jobs.sync import (  # noqa: E402
    SyncInProgressError,
    _sync_lock,
    sync_all_companies,
)
from app.main import app, get_current_user_optional, get_db  # noqa: E402
from app.recommendation.ranking import fetch_application_counts  # noqa: E402

# --------------------------------------------------------------------------- adapters


def test_greenhouse_adapter_parses_unescapes_and_dedupes_locations():
    payload = {
        "jobs": [
            {
                "id": 101,
                "title": "Software Engineer",
                "absolute_url": "https://boards.greenhouse.io/acme/jobs/101",
                "content": "&lt;p&gt;Build &lt;strong&gt;APIs&lt;/strong&gt;&lt;/p&gt;"
                "&lt;script&gt;alert(1)&lt;/script&gt;",
                "location": {"name": "Bengaluru, India"},
                "offices": [{"name": "Bengaluru, India"}, {"name": "Hyderabad"}],
                "departments": [{"name": "Engineering"}],
                "updated_at": "2026-12-01T10:00:00Z",
            },
            {
                "id": 102,
                "title": "Bad URL",
                "absolute_url": "javascript:alert(1)",
                "location": {"name": "Remote"},
            },
        ]
    }
    jobs = parse_greenhouse(payload)
    assert len(jobs) == 1
    job = jobs[0]
    assert job.external_job_id == "101"
    assert job.apply_url == "https://boards.greenhouse.io/acme/jobs/101"
    assert job.locations == ["Bengaluru, India", "Hyderabad"]
    assert job.department == "Engineering"
    assert "script" not in (job.description_html or "")
    assert "Build APIs" in (job.description_text or "")
    assert job.posted_at == datetime.datetime(2026, 12, 1, 10, 0, 0)


def test_lever_adapter_handles_bare_list_fallbacks_and_lists():
    payload = [
        {
            "id": "lever-1",
            "text": "Backend Engineer",
            "hostedUrl": "https://jobs.lever.co/acme/lever-1",
            "description": "<p>Core role</p>",
            "descriptionPlain": "Core role",
            "lists": [
                {"text": "Requirements", "content": "<ul><li>Python</li></ul>"},
                {"text": "Benefits", "content": "<p>Insurance</p>"},
            ],
            "additional": "<p>Additional details</p>",
            "additionalPlain": "Additional details",
            "categories": {
                "location": "Pune",
                "allLocations": ["Pune", "Mumbai"],
                "team": "Platform",
            },
            "workplaceType": "hybrid",
            "createdAt": 1764583200000,
        }
    ]
    jobs = parse_lever(payload)
    assert len(jobs) == 1
    job = jobs[0]
    assert job.external_job_id == "lever-1"
    assert job.apply_url == "https://jobs.lever.co/acme/lever-1"
    assert job.workplace_type == "hybrid"
    assert job.locations == ["Pune", "Mumbai"]
    assert job.department == "Platform"
    assert "Requirements" in (job.description_text or "")
    assert "Python" in (job.description_text or "")
    assert "Additional details" in (job.description_text or "")
    assert job.posted_at == datetime.datetime(2025, 12, 1, 10, 0, 0)


def test_lever_eu_fallback_on_404_and_url_building():
    requested: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requested.append(str(request.url))
        if "api.eu.lever.co" in str(request.url):
            return httpx.Response(
                200, json=[{"id": "eu-1", "text": "Role", "hostedUrl": "https://example.com/eu"}]
            )
        return httpx.Response(404, json={"error": "not found"})

    transport = httpx.MockTransport(handler)

    async def run():
        async with httpx.AsyncClient(transport=transport) as client:
            return await fetch_board(client, "lever", "eu-board", "us")

    jobs = asyncio.run(run())
    assert len(jobs) == 1
    assert any("api.lever.co" in url for url in requested)
    assert any("api.eu.lever.co" in url for url in requested)
    assert build_board_url("lever", "x", "eu").startswith("https://api.eu.lever.co/")


def test_ashby_adapter_skips_unlisted_and_respects_workplace_type():
    payload = {
        "jobs": [
            {
                "id": "ash-1",
                "title": "AI Engineer",
                "isListed": False,
                "applyUrl": "https://jobs.ashbyhq.com/acme/ash-1",
                "location": "Bengaluru",
                "workplaceType": "Remote",
            },
            {
                "id": "ash-2",
                "title": "ML Engineer",
                "isListed": True,
                "jobUrl": "https://jobs.ashbyhq.com/acme/ash-2",
                "location": "London",
                "secondaryLocations": [{"location": "Hyderabad, India"}],
                "workplaceType": "Hybrid",
                "isRemote": True,
                "descriptionHtml": "<p>Work on <b>models</b><iframe src='x'></iframe></p>",
                "descriptionPlain": "Work on models",
                "publishedAt": "2026-11-20T08:30:00Z",
                "department": {"name": "Research"},
                "compensation": {"compensationTierSummary": "₹20L – ₹30L"},
            },
        ]
    }
    jobs = parse_ashby(payload)
    assert len(jobs) == 1
    job = jobs[0]
    assert job.external_job_id == "ash-2"
    assert job.apply_url == "https://jobs.ashbyhq.com/acme/ash-2"
    assert job.locations == ["London", "Hyderabad, India"]
    assert job.workplace_type == "hybrid"  # not fooled by isRemote=True
    assert job.department == "Research"
    assert job.compensation_text == "₹20L – ₹30L"
    assert "iframe" not in (job.description_html or "")
    assert job.posted_at == datetime.datetime(2026, 11, 20, 8, 30, 0)


def test_http_retry_only_on_transient_status():
    calls = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        if calls["n"] < 3:
            return httpx.Response(503)
        return httpx.Response(200, json={"jobs": []})

    transport = httpx.MockTransport(handler)

    async def run():
        async with httpx.AsyncClient(transport=transport) as client:
            return await fetch_board(client, "greenhouse", "acme", max_retries=2, backoff_base=0)

    assert asyncio.run(run()) == []
    assert calls["n"] == 3

    calls["n"] = 0

    def forbidden_handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        return httpx.Response(403)

    transport2 = httpx.MockTransport(forbidden_handler)

    async def run2():
        async with httpx.AsyncClient(transport=transport2) as client:
            return await fetch_board(client, "greenhouse", "acme", max_retries=2, backoff_base=0)

    with pytest.raises(AdapterError):
        asyncio.run(run2())
    assert calls["n"] == 1


# --------------------------------------------------------------------------- security/classification


def test_sanitization_and_url_validation():
    dirty = (
        "<p onclick='evil()'>Hello <a href='javascript:alert(1)'>bad</a> "
        "<a href='https://example.com'>ok</a></p>"
        "<script>alert(2)</script><style>p{}</style><iframe src='x'></iframe>"
    )
    safe = sanitize_description_html(dirty)
    assert "<script" not in safe
    assert "<style" not in safe
    assert "<iframe" not in safe
    assert "onclick" not in safe
    assert "javascript:" not in safe
    assert "https://example.com" in safe
    assert "<p>" in safe
    _, text = sanitize_description(dirty)
    assert "Hello" in text and "ok" in text
    assert is_valid_apply_url("https://example.com/job")
    assert is_valid_apply_url("http://example.com/job")
    assert not is_valid_apply_url("javascript:alert(1)")
    assert not is_valid_apply_url("data:text/html,hi")
    assert not is_valid_apply_url("/relative")


def test_sanitization_preserves_headings_and_tables_with_attribute_filtering():
    raw = (
        "<h1>Role Summary</h1><h2>Team</h2><h3>Responsibilities</h3>"
        "<h4>Requirements</h4><h5>Nice to Have</h5><h6>Footnote</h6>"
        "<table>"
        "<caption>Compensation Bands</caption>"
        "<thead><tr>"
        "<th scope='COL' colspan='2' onclick='evil()'>Band</th>"
        "<th scope='invalid-scope' rowspan='2'>Notes</th>"
        "</tr></thead>"
        "<tbody><tr>"
        "<th scope='row'>L4</th>"
        "<td colspan='1' rowspan='1' style='color:red'>$160k - $190k</td>"
        "<td><a href='https://example.com/benefits' title='Benefits'>Details</a> "
        "<a href='javascript:alert(1)'>Bad</a></td>"
        "</tr></tbody>"
        "<tfoot><tr><td colspan='3'>Equity included</td></tr></tfoot>"
        "</table>"
        "<script>alert(1)</script><style>table{}</style><iframe src='https://evil.test'></iframe>"
    )
    safe = sanitize_description_html(raw)
    for tag in ("<h1>", "<h2>", "<h3>", "<h4>", "<h5>", "<h6>"):
        assert tag in safe
    for tag in ("<table>", "<caption>", "<thead>", "<tbody>", "<tfoot>", "<tr>", "<th", "<td"):
        assert tag in safe
    assert 'scope="col"' in safe
    assert 'scope="row"' in safe
    assert 'colspan="2"' in safe
    assert 'rowspan="2"' in safe
    assert 'colspan="3"' in safe
    assert "invalid-scope" not in safe
    assert "onclick" not in safe
    assert "style=" not in safe
    assert "<script" not in safe
    assert "<style" not in safe
    assert "<iframe" not in safe
    assert "javascript:" not in safe
    assert 'href="https://example.com/benefits"' in safe
    assert 'rel="noopener noreferrer"' in safe

    _, plain = sanitize_description(raw)
    assert "Compensation Bands" in plain
    assert "Band | Notes" in plain
    assert "L4 | $160k - $190k | Details Bad" in plain
    assert "Equity included" in plain


def test_india_location_rules():
    assert is_india_location(["Bengaluru"], "")
    assert is_india_location(["Remote - India"], "")
    assert is_india_location(["Hyderabad, Telangana"], "")
    assert not is_india_location(["Indiana, USA"], "")
    assert not is_india_location(["Indianapolis"], "")
    assert not is_india_location(["Remote - US"], "")
    assert not is_india_location(["Remote - US"], "We hire in India too")
    assert not is_india_location(["Remote"], "No country mentioned")
    assert is_india_location(["Remote"], "Open to candidates in India")
    assert is_india_location(["Remote - Global"], "IST overlap required")
    assert is_india_location(["APAC"], "India based")


def test_experience_tier_classification():
    assert classify_experience_tier("Software Engineer Intern", "") == "intern"
    assert classify_experience_tier("Associate Software Engineer", "") == "fresher"
    assert classify_experience_tier("Associate Director", "") == "experienced"
    assert classify_experience_tier("Senior Backend Engineer", "") == "experienced"
    assert classify_experience_tier("SDE 1", "") == "fresher"
    assert classify_experience_tier("Backend Engineer", "4+ years of Python") == "experienced"
    assert classify_experience_tier("Backend Engineer", "1-3 years of Python") == "early_career"
    assert classify_experience_tier("", "") == "unknown"


def test_min_experience_and_skill_split():
    assert extract_min_experience_years("1-3 years experience", "early_career") == 1.0
    assert extract_min_experience_years("3+ years of Python", "early_career") == 3.0
    assert extract_min_experience_years("2+ years of Docker", "experienced") == 4.0
    assert extract_min_experience_years("No number", "early_career") == 1.0
    assert extract_min_experience_years("No number", "unknown") == 0.0
    required, optional = extract_job_skills(
        "Requirements:\nPython, FastAPI, SQL\nNice to have:\nDocker, Python"
    )
    assert "python" in required and "fastapi" in required and "sql" in required
    assert optional == ["docker"]


# --------------------------------------------------------------------------- sync engine


@pytest.fixture()
def db_factory(tmp_path):
    engine = create_engine(f"sqlite:///{tmp_path / 'external.db'}")
    Base.metadata.create_all(bind=engine)
    factory = sessionmaker(autoflush=False, bind=engine)
    yield factory
    Base.metadata.drop_all(bind=engine)
    engine.dispose()


def _seed_tracked(factory, *, name="Acme", ats_type="greenhouse", token="acme") -> int:
    with factory() as db:
        employer = Employer(user_id=None, company_name=name)
        db.add(employer)
        db.flush()
        company = TrackedCompany(
            name=name,
            ats_type=ats_type,
            board_token=token,
            employer_id=employer.id,
            is_active=True,
        )
        db.add(company)
        db.commit()
        return company.id


def _greenhouse_payload(jobs):
    return {"jobs": jobs}


def _gh_job(
    job_id, title="Software Engineer", url="https://example.com/apply", loc="Bengaluru, India"
):
    return {
        "id": job_id,
        "title": title,
        "absolute_url": url,
        "content": "<p>Requirements: Python, FastAPI, SQL</p>",
        "location": {"name": loc},
        "offices": [],
        "departments": [{"name": "Engineering"}],
        "updated_at": "2026-12-01T10:00:00Z",
    }


def _sync_with_payload(factory, payload, *, status=200):
    def handler(request: httpx.Request) -> httpx.Response:
        if status != 200:
            return httpx.Response(status)
        return httpx.Response(200, json=payload)

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await sync_all_companies(factory, client=client, polite_delay=(0, 0))

    return asyncio.run(run())


def test_sync_creates_canonical_job_and_board_diffing_reactivates(db_factory):
    company_id = _seed_tracked(db_factory)
    first = _sync_with_payload(
        db_factory,
        _greenhouse_payload([_gh_job(1), _gh_job(2, title="Data Analyst")]),
    )
    assert first[0].status == "ok"
    assert first[0].fetched == 2 and first[0].upserted == 2

    with db_factory() as db:
        jobs = db.scalars(select(Job).order_by(Job.id.asc())).all()
        assert len(jobs) == 2
        job = jobs[0]
        assert job.source_type == "external"
        assert job.status == "approved"
        assert job.experience_tier in ("fresher", "early_career")
        assert job.required_skills and job.min_cgpa is None
        source = db.scalars(
            select(ExternalJobSource).where(ExternalJobSource.job_id == job.id)
        ).one()
        assert source.is_active and source.is_india_eligible
        assert source.company_id == company_id
        first_seen = source.first_seen_at
        job2_id = jobs[1].id

    # job 2 disappears from the board -> canonical job expires, row preserved.
    second = _sync_with_payload(db_factory, _greenhouse_payload([_gh_job(1)]))
    assert second[0].deactivated == 1
    with db_factory() as db:
        job2 = db.get(Job, job2_id)
        assert job2.status == "expired"
        src2 = db.scalars(
            select(ExternalJobSource).where(ExternalJobSource.job_id == job2_id)
        ).one()
        assert src2.is_active is False
        src1 = db.scalars(
            select(ExternalJobSource)
            .join(Job, Job.id == ExternalJobSource.job_id)
            .where(Job.title == "Software Engineer")
        ).first()
        assert src1.first_seen_at == first_seen

    # Feed returns job 2 again -> canonical row reactivates, same job id.
    third = _sync_with_payload(
        db_factory,
        _greenhouse_payload([_gh_job(1), _gh_job(2, title="Data Analyst")]),
    )
    assert third[0].status == "ok"
    with db_factory() as db:
        job2 = db.get(Job, job2_id)
        assert job2.status == "approved"
        src2 = db.scalars(
            select(ExternalJobSource).where(ExternalJobSource.job_id == job2_id)
        ).one()
        assert src2.is_active is True


def test_sync_http_error_never_deactivates_and_records_failure(db_factory):
    _seed_tracked(db_factory)
    _sync_with_payload(db_factory, _greenhouse_payload([_gh_job(1), _gh_job(2)]))
    with db_factory() as db:
        before = db.scalar(select(func.count()).select_from(Job).where(Job.status == "approved"))
    failed = _sync_with_payload(db_factory, {}, status=500)
    assert failed[0].status == "error"
    with db_factory() as db:
        after = db.scalar(select(func.count()).select_from(Job).where(Job.status == "approved"))
        assert after == before == 2
        company = db.scalars(select(TrackedCompany)).one()
        assert company.last_sync_status == "error"
        assert company.consecutive_failures == 1
        assert company.last_error


def test_sync_one_broken_company_does_not_rollback_another(db_factory):
    good_id = _seed_tracked(db_factory, name="Good", token="good")
    bad_id = _seed_tracked(db_factory, name="Bad", ats_type="ashby", token="bad")

    def handler(request: httpx.Request) -> httpx.Response:
        if "good" in str(request.url):
            return httpx.Response(200, json=_greenhouse_payload([_gh_job(1)]))
        return httpx.Response(503)

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await sync_all_companies(db_factory, client=client, polite_delay=(0, 0))

    results = asyncio.run(run())
    assert {r.company_id: r.status for r in results} == {good_id: "ok", bad_id: "error"}
    with db_factory() as db:
        assert db.scalar(select(func.count()).select_from(Job).where(Job.status == "approved")) == 1
        bad = db.get(TrackedCompany, bad_id)
        assert bad.last_sync_status == "error" and bad.consecutive_failures >= 1


def test_sync_empty_board_guard_requires_two_valid_empty_responses(db_factory):
    _seed_tracked(db_factory)
    with db_factory() as db:
        employer = db.scalars(select(Employer)).one()
        company = db.scalars(select(TrackedCompany)).one()
        for i in range(10):
            job = Job(
                employer_id=employer.id,
                title=f"Role {i}",
                description="Python",
                status="approved",
                source_type="external",
                experience_tier="fresher",
                required_skills=["Python"],
            )
            db.add(job)
            db.flush()
            db.add(
                ExternalJobSource(
                    job_id=job.id,
                    company_id=company.id,
                    ats_type="greenhouse",
                    board_token="acme",
                    external_job_id=str(i),
                    apply_url="https://example.com/apply",
                    is_india_eligible=True,
                    first_seen_at=utcnow(),
                    last_seen_at=utcnow(),
                    content_hash="x" * 64,
                    is_active=True,
                )
            )
        db.commit()

    first = _sync_with_payload(db_factory, _greenhouse_payload([]))
    assert first[0].status == "ok" and first[0].deactivated == 0
    with db_factory() as db:
        assert (
            db.scalar(select(func.count()).select_from(Job).where(Job.status == "approved")) == 10
        )
        assert db.scalars(select(TrackedCompany)).one().consecutive_empty_syncs == 1

    second = _sync_with_payload(db_factory, _greenhouse_payload([]))
    assert second[0].status == "ok" and second[0].deactivated == 10
    with db_factory() as db:
        assert db.scalar(select(func.count()).select_from(Job).where(Job.status == "approved")) == 0
        assert db.scalar(select(func.count()).select_from(Job).where(Job.status == "expired")) == 10


def test_sync_lock_blocks_overlapping_run(db_factory):
    _seed_tracked(db_factory)
    assert _sync_lock.acquire(blocking=False)
    try:
        with pytest.raises(SyncInProgressError):
            asyncio.run(sync_all_companies(db_factory, polite_delay=(0, 0)))
    finally:
        _sync_lock.release()


def _record_sql(engine):
    """Context helper returning a list of executed SQL statements via before_cursor_execute."""
    statements: list[str] = []

    def _listener(conn, cursor, statement, parameters, context, executemany):
        statements.append(statement)

    event.listen(engine, "before_cursor_execute", _listener)
    return statements, lambda: event.remove(engine, "before_cursor_execute", _listener)


def test_sync_steady_state_is_constant_queries_and_never_updates_jobs(db_factory, monkeypatch):
    import app.external_jobs.sync as sync_module

    engine = db_factory.kw["bind"]
    t1 = datetime.datetime(2026, 12, 1, 10, 0, 0)
    t2 = datetime.datetime(2026, 12, 2, 10, 0, 0)

    def _run_steady_state_count(
        job_count: int,
    ) -> tuple[list[str], list[Job], list[ExternalJobSource]]:
        Base.metadata.drop_all(bind=engine)
        Base.metadata.create_all(bind=engine)
        _seed_tracked(db_factory)
        payload = _greenhouse_payload(
            [_gh_job(i, title=f"Software Engineer {i}") for i in range(1, job_count + 1)]
        )

        monkeypatch.setattr(sync_module, "utcnow", lambda: t1)
        initial = _sync_with_payload(db_factory, payload)
        assert initial[0].status == "ok"
        assert initial[0].fetched == job_count and initial[0].upserted == job_count

        monkeypatch.setattr(sync_module, "utcnow", lambda: t2)
        statements, detach = _record_sql(engine)
        try:
            steady = _sync_with_payload(db_factory, payload)
        finally:
            detach()

        assert steady[0].status == "ok"
        assert steady[0].fetched == job_count
        assert steady[0].upserted == job_count
        assert steady[0].deactivated == 0

        with db_factory() as db:
            jobs = list(db.scalars(select(Job).order_by(Job.id.asc())).all())
            sources = list(
                db.scalars(select(ExternalJobSource).order_by(ExternalJobSource.job_id.asc())).all()
            )
        return statements, jobs, sources

    stmts_small, _, _ = _run_steady_state_count(10)
    stmts_large, jobs_60, sources_60 = _run_steady_state_count(60)

    # Steady-state SQL count must be O(1) (identical for 10 vs 60 jobs) and <= 5 total statements
    # (1 snapshot load + 4 per-company statements: load company, joinedload sources, bulk touch,
    # update tracked_companies).
    assert len(stmts_large) == len(stmts_small)
    assert len(stmts_large) <= 5

    # Zero UPDATE jobs statements on steady-state unchanged boards.
    job_updates = [s for s in stmts_large if s.lstrip().upper().startswith("UPDATE JOBS")]
    assert job_updates == []

    # description_html must be deferred on the initial ExternalJobSource SELECT.
    source_selects = [
        s
        for s in stmts_large
        if "FROM external_job_sources" in s and s.lstrip().upper().startswith("SELECT")
    ]
    assert len(source_selects) == 1
    assert "description_html" not in source_selects[0]

    # Unchanged active rows have last_seen_at bumped to t2 while jobs.updated_at stays at t1.
    assert len(jobs_60) == 60 and len(sources_60) == 60
    assert all(j.updated_at == t1 for j in jobs_60)
    assert all(s.last_seen_at == t2 for s in sources_60)
    assert all(s.first_seen_at == t1 for s in sources_60)


def test_sync_initial_insert_batches_jobs_into_single_flush(db_factory, monkeypatch):
    from sqlalchemy.orm import Session as OrmSession

    _seed_tracked(db_factory)
    job_count = 55
    payload = _greenhouse_payload(
        [_gh_job(i, title=f"Backend Engineer {i}") for i in range(1, job_count + 1)]
    )

    flush_calls = {"count": 0}
    orig_flush = OrmSession.flush

    def counting_flush(self, objects=None):
        flush_calls["count"] += 1
        return orig_flush(self, objects=objects)

    monkeypatch.setattr(OrmSession, "flush", counting_flush)
    res = _sync_with_payload(db_factory, payload)

    assert res[0].status == "ok"
    assert res[0].fetched == job_count and res[0].upserted == job_count and res[0].deactivated == 0
    # 1 explicit db.flush() for the batch of 55 new Job rows + 1 commit flush for ExternalJobSource
    # & TrackedCompany (never N=55 per-row flushes).
    assert flush_calls["count"] == 2

    with db_factory() as db:
        assert db.scalar(select(func.count()).select_from(Job)) == job_count
        assert db.scalar(select(func.count()).select_from(ExternalJobSource)) == job_count


def test_sync_metadata_updates_reactivation_and_eager_deactivation(db_factory, monkeypatch):
    import app.external_jobs.sync as sync_module

    engine = db_factory.kw["bind"]
    company_id = _seed_tracked(db_factory)
    t1 = datetime.datetime(2026, 12, 1, 10, 0, 0)
    t2 = datetime.datetime(2026, 12, 2, 10, 0, 0)
    t3 = datetime.datetime(2026, 12, 3, 10, 0, 0)
    t4 = datetime.datetime(2026, 12, 4, 10, 0, 0)

    def _make_norm(
        ext_id: str,
        *,
        title: str = "Software Engineer",
        apply_url: str = "https://example.com/apply/1",
        department: str | None = "Engineering",
        compensation_text: str | None = "₹20L",
        posted_at: datetime.datetime | None = datetime.datetime(2026, 11, 1, 9, 0, 0),
    ) -> NormalizedJob:
        return NormalizedJob(
            external_job_id=ext_id,
            title=title,
            apply_url=apply_url,
            description_html="<p>Requirements: Python, SQL</p>",
            description_text="Requirements: Python, SQL",
            locations=["Bengaluru, India"],
            workplace_type="hybrid",
            department=department,
            compensation_text=compensation_text,
            posted_at=posted_at,
        )

    # Initial insert of 5 jobs via _apply_sync_success directly so we can control all NormalizedJob fields.
    with db_factory() as db:
        company = db.get(TrackedCompany, company_id)
        sync_module._apply_sync_success(
            db,
            company,
            [
                _make_norm("j-url"),
                _make_norm("j-dept"),
                _make_norm("j-comp"),
                _make_norm("j-posted"),
                _make_norm("j-null-posted"),
            ],
            t1,
        )
        db.commit()

    # Metadata-only updates (same content_hash): apply_url, department, compensation_text, posted_at.
    # Also verify posted_at=None on j-null-posted does NOT trigger an update or wipe existing posted_at.
    with db_factory() as db:
        company = db.get(TrackedCompany, company_id)
        fetched, upserted, deactivated = sync_module._apply_sync_success(
            db,
            company,
            [
                _make_norm("j-url", apply_url="https://example.com/apply/updated"),
                _make_norm("j-dept", department="Platform"),
                _make_norm("j-comp", compensation_text="₹25L"),
                _make_norm("j-posted", posted_at=datetime.datetime(2026, 11, 15, 9, 0, 0)),
                _make_norm("j-null-posted", posted_at=None),
            ],
            t2,
        )
        db.commit()
    assert (fetched, upserted, deactivated) == (5, 5, 0)

    with db_factory() as db:
        by_ext = {
            s.external_job_id: (s, db.get(Job, s.job_id))
            for s in db.scalars(select(ExternalJobSource)).all()
        }
        assert by_ext["j-url"][0].apply_url == "https://example.com/apply/updated"
        assert by_ext["j-url"][1].updated_at == t2
        assert by_ext["j-dept"][0].department == "Platform"
        assert by_ext["j-dept"][1].updated_at == t2
        assert by_ext["j-comp"][0].compensation_text == "₹25L"
        assert by_ext["j-comp"][1].updated_at == t2
        assert by_ext["j-posted"][0].posted_at == datetime.datetime(2026, 11, 15, 9, 0, 0)
        assert by_ext["j-posted"][1].updated_at == t2
        # j-null-posted was treated as unchanged: posted_at preserved, job.updated_at stayed t1,
        # last_seen_at bumped to t2.
        assert by_ext["j-null-posted"][0].posted_at == datetime.datetime(2026, 11, 1, 9, 0, 0)
        assert by_ext["j-null-posted"][0].last_seen_at == t2
        assert by_ext["j-null-posted"][1].updated_at == t1

        # Manually expire j-url's Job row while leaving source.is_active=True to verify reactivation.
        by_ext["j-url"][1].status = "expired"
        db.commit()

    # Sync with j-url present (reactivated) and j-dept/j-comp/j-posted/j-null-posted missing (deactivated).
    # Verify deactivation uses eager-loaded source.job with zero extra SELECT FROM jobs statements.
    statements, detach = _record_sql(engine)
    try:
        with db_factory() as db:
            company = db.get(TrackedCompany, company_id)
            fetched, upserted, deactivated = sync_module._apply_sync_success(
                db,
                company,
                [_make_norm("j-url", apply_url="https://example.com/apply/updated")],
                t3,
            )
            db.commit()
    finally:
        detach()

    assert (fetched, upserted, deactivated) == (1, 1, 4)
    standalone_job_selects = [
        s
        for s in statements
        if s.lstrip().upper().startswith("SELECT")
        and "FROM jobs" in s
        and "external_job_sources" not in s
    ]
    assert standalone_job_selects == []

    with db_factory() as db:
        by_ext = {
            s.external_job_id: (s, db.get(Job, s.job_id))
            for s in db.scalars(select(ExternalJobSource)).all()
        }
        assert by_ext["j-url"][0].is_active is True
        assert by_ext["j-url"][1].status == "approved"
        assert by_ext["j-url"][1].updated_at == t3
        for missing_id in ("j-dept", "j-comp", "j-posted", "j-null-posted"):
            assert by_ext[missing_id][0].is_active is False
            assert by_ext[missing_id][1].status == "expired"
            assert by_ext[missing_id][1].updated_at == t3

    # Content change on j-url updates title, description, skills, and content_hash.
    with db_factory() as db:
        company = db.get(TrackedCompany, company_id)
        sync_module._apply_sync_success(
            db,
            company,
            [
                _make_norm(
                    "j-url",
                    title="Senior Python Engineer",
                    apply_url="https://example.com/apply/updated",
                )
            ],
            t4,
        )
        db.commit()
    with db_factory() as db:
        src = db.scalars(
            select(ExternalJobSource).where(ExternalJobSource.external_job_id == "j-url")
        ).one()
        job = db.get(Job, src.job_id)
        assert job.title == "Senior Python Engineer"
        assert job.updated_at == t4


def test_sync_chunked_bulk_touch_updates_all_batches(db_factory, monkeypatch):
    import app.external_jobs.sync as sync_module

    engine = db_factory.kw["bind"]
    _seed_tracked(db_factory)
    t1 = datetime.datetime(2026, 12, 1, 10, 0, 0)
    t2 = datetime.datetime(2026, 12, 2, 10, 0, 0)
    job_count = 55
    payload = _greenhouse_payload(
        [_gh_job(i, title=f"Engineer {i}") for i in range(1, job_count + 1)]
    )

    monkeypatch.setattr(sync_module, "utcnow", lambda: t1)
    _sync_with_payload(db_factory, payload)

    monkeypatch.setattr(sync_module, "utcnow", lambda: t2)
    monkeypatch.setattr(sync_module, "BULK_TOUCH_BATCH_SIZE", 20)
    statements, detach = _record_sql(engine)
    try:
        res = _sync_with_payload(db_factory, payload)
    finally:
        detach()

    assert res[0].status == "ok" and res[0].upserted == job_count
    bulk_updates = [
        s for s in statements if s.lstrip().upper().startswith("UPDATE EXTERNAL_JOB_SOURCES")
    ]
    assert len(bulk_updates) == 3  # ceil(55 / 20)

    with db_factory() as db:
        jobs = list(db.scalars(select(Job)).all())
        sources = list(db.scalars(select(ExternalJobSource)).all())
        assert all(j.updated_at == t1 for j in jobs)
        assert all(s.last_seen_at == t2 for s in sources)


# --------------------------------------------------------------------------- API integration


@pytest.fixture()
def api_env(tmp_path):
    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)
    TestingSessionLocal = sessionmaker(autoflush=False, bind=engine)
    db = TestingSessionLocal()
    # id=1 student (no applicant row), id=2 admin, id=3 another student
    db.add_all(
        [
            User(
                id=1,
                email="student@example.com",
                password_hash="x",
                role="student",
                name="S",
                is_active=True,
                is_verified=True,
            ),
            User(
                id=2,
                email="admin@example.com",
                password_hash="x",
                role="admin",
                name="A",
                is_active=True,
                is_verified=True,
            ),
            User(
                id=3,
                email="other@example.com",
                password_hash="x",
                role="student",
                name="O",
                is_active=True,
                is_verified=True,
            ),
        ]
    )
    db.commit()
    state = {"user_id": 1}

    def override_db():
        yield db

    def override_user():
        return db.get(User, state["user_id"])

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user
    app.dependency_overrides[get_current_user_optional] = override_user
    client = TestClient(app)
    try:
        yield {"db": db, "client": client, "factory": TestingSessionLocal, "state": state}
    finally:
        app.dependency_overrides.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)
        engine.dispose()


def _sync_external_into(api_env, jobs_payload):
    company_id = _seed_tracked(api_env["factory"], name="ExtCo", token="extco")
    _sync_with_payload(api_env["factory"], _greenhouse_payload(jobs_payload))
    return company_id


def test_api_unified_board_click_prompt_patch_and_closed_history(api_env):
    client = api_env["client"]
    db = api_env["db"]
    _sync_external_into(api_env, [_gh_job(1, title="Software Engineer Intern")])

    # Internal job with no external source must still be visible (source-aware India filter).
    emp = Employer(user_id=None, company_name="InternalCo")
    db.add(emp)
    db.flush()
    internal = Job(
        employer_id=emp.id,
        title="Backend Developer",
        description="Internal role",
        location_city="Pune",
        work_type="hybrid",
        status="approved",
        source_type="internal",
        experience_tier="fresher",
        required_skills=["Python"],
    )
    db.add(internal)
    db.commit()

    board = client.get("/api/jobs?page=1&page_size=20")
    assert board.status_code == 200
    body = board.json()
    assert body["total"] == 2
    ids = {j["title"] for j in body["jobs"]}
    assert ids == {"Software Engineer Intern", "Backend Developer"}
    assert "facets" in body
    ext_card = next(j for j in body["jobs"] if j["source_type"] == "external")
    assert ext_card["apply_url"].startswith("https://")
    assert ext_card["experience_tier"] == "intern"

    filt = client.get("/api/jobs?page=1&page_size=20&tier=intern&workplace=remote")
    assert [
        j["title"] for j in filt.json()["jobs"]
    ] == []  # job location is Bengaluru, workplace unknown

    ext_id = ext_card["id"]
    clicked = client.post(f"/api/jobs/{ext_id}/click")
    assert clicked.status_code == 200, clicked.text
    app_payload = clicked.json()["application"]
    assert app_payload["status"] == "in_progress"
    assert app_payload["clicked_at"]
    first_click = app_payload["clicked_at"]

    # Manual transition to applied, then re-click must not downgrade.
    patched = client.patch(
        f"/api/jobs/{ext_id}/application",
        json={"status": "applied", "notes": "Referred by senior"},
    )
    assert patched.status_code == 200, patched.text
    assert patched.json()["status"] == "applied"
    assert patched.json()["notes"] == "Referred by senior"

    reclick = client.post(f"/api/jobs/{ext_id}/click")
    assert reclick.status_code == 200
    assert reclick.json()["application"]["status"] == "applied"
    assert reclick.json()["application"]["clicked_at"] >= first_click

    # Tracker includes external row without a resume; status filter works.
    mine = client.get("/api/me/applications")
    assert mine.status_code == 200
    rows = mine.json()["applications"]
    assert len(rows) == 1 and rows[0]["job_id"] == ext_id
    assert rows[0]["source_type"] == "external" and rows[0]["job_is_active"] is True
    applied_only = client.get("/api/me/applications?status=applied")
    assert applied_only.json()["total"] == 1

    # Close the external listing: board hides it, tracker keeps it with closed flag.
    src = db.scalars(select(ExternalJobSource).where(ExternalJobSource.job_id == ext_id)).one()
    src.is_active = False
    job = db.get(Job, ext_id)
    job.status = "expired"
    db.commit()
    assert all(j["id"] != ext_id for j in client.get("/api/jobs").json()["jobs"])
    history = client.get("/api/me/applications").json()["applications"]
    assert history[0]["job_id"] == ext_id and history[0]["job_is_active"] is False
    detail = client.get(f"/api/jobs/{ext_id}")
    assert detail.status_code == 200
    assert detail.json()["job"]["is_active"] is False
    assert detail.json()["application"]["status"] == "applied"


def test_tracked_application_payload_parity_across_endpoints(api_env):
    client = api_env["client"]
    db = api_env["db"]
    _sync_external_into(
        api_env,
        [
            _gh_job(10, title="Platform Engineer Intern"),
            _gh_job(11, title="Data Engineer Intern"),
        ],
    )
    jobs = client.get("/api/jobs?page=1&page_size=20").json()["jobs"]
    by_title = {j["title"]: j["id"] for j in jobs}
    clicked_job_id = by_title["Platform Engineer Intern"]
    saved_job_id = by_title["Data Engineer Intern"]

    expected_keys = {
        "id",
        "application_id",
        "job_id",
        "status",
        "notes",
        "clicked_at",
        "applied_at",
        "updated_at",
    }

    # Before any tracking row exists, job detail returns None for application fields.
    initial_detail = client.get(f"/api/jobs/{clicked_job_id}")
    assert initial_detail.status_code == 200
    assert initial_detail.json()["application"] is None
    assert initial_detail.json()["current_application"] is None

    # POST /click returns the canonical eight-key payload matching GET /api/jobs/{id} and /api/job/{id}.
    clicked = client.post(f"/api/jobs/{clicked_job_id}/click")
    assert clicked.status_code == 200, clicked.text
    click_payload = clicked.json()["application"]
    assert set(click_payload.keys()) == expected_keys
    assert click_payload["application_id"] == click_payload["id"]
    assert click_payload["job_id"] == clicked_job_id
    assert click_payload["notes"] is None
    assert click_payload["clicked_at"] is not None

    detail_after_click = client.get(f"/api/jobs/{clicked_job_id}")
    legacy_detail_after_click = client.get(f"/api/job/{clicked_job_id}")
    assert detail_after_click.status_code == 200
    assert legacy_detail_after_click.status_code == 200
    assert detail_after_click.json()["application"] == click_payload
    assert detail_after_click.json()["current_application"] == click_payload
    assert legacy_detail_after_click.json()["application"] == click_payload

    # PATCH /application returns the identical eight-key payload as GET /api/jobs/{id}.
    patched = client.patch(
        f"/api/jobs/{clicked_job_id}/application",
        json={"status": "applied", "notes": "Submitted via Greenhouse"},
    )
    assert patched.status_code == 200, patched.text
    patch_payload = patched.json()
    assert set(patch_payload.keys()) == expected_keys
    assert patch_payload["applied_at"] is not None
    assert patch_payload["updated_at"] is not None

    detail_after_patch = client.get(f"/api/jobs/{clicked_job_id}")
    assert detail_after_patch.status_code == 200
    assert detail_after_patch.json()["application"] == patch_payload

    # Direct PATCH without a click preserves null clicked_at and notes identically.
    saved = client.patch(
        f"/api/jobs/{saved_job_id}/application",
        json={"status": "saved"},
    )
    assert saved.status_code == 200, saved.text
    saved_payload = saved.json()
    assert set(saved_payload.keys()) == expected_keys
    assert saved_payload["notes"] is None
    assert saved_payload["clicked_at"] is None

    saved_detail = client.get(f"/api/jobs/{saved_job_id}")
    assert saved_detail.status_code == 200
    assert saved_detail.json()["application"] == saved_payload
    assert saved_detail.json()["current_application"] == saved_payload

    # Null timestamps (clicked_at, applied_at, updated_at) serialize as None consistently.
    saved_row = db.get(JobApplication, saved_payload["id"])
    saved_row.clicked_at = None
    saved_row.applied_at = None
    saved_row.updated_at = None
    db.commit()

    null_detail = client.get(f"/api/jobs/{saved_job_id}")
    assert null_detail.status_code == 200
    null_app = null_detail.json()["application"]
    assert set(null_app.keys()) == expected_keys
    assert null_app["clicked_at"] is None
    assert null_app["applied_at"] is None
    assert null_app["updated_at"] is None

    # POST /click on the row with null applied_at keeps applied_at as None across click and detail.
    click_null_applied = client.post(f"/api/jobs/{saved_job_id}/click")
    assert click_null_applied.status_code == 200, click_null_applied.text
    click_null_payload = click_null_applied.json()["application"]
    assert set(click_null_payload.keys()) == expected_keys
    assert click_null_payload["applied_at"] is None
    assert client.get(f"/api/jobs/{saved_job_id}").json()["application"] == click_null_payload


def test_easy_apply_promotes_saved_row_in_place_and_counts_exclude_bookmarks(api_env):
    client = api_env["client"]
    db = api_env["db"]
    # Give the student an applicant row now; the saved row was created before resume.
    applicant = Applicant(user_id=1, applicant_id="app_saved_apply", display_name="S")
    emp = Employer(user_id=None, company_name="InternalCo")
    db.add_all([applicant, emp])
    db.flush()
    internal = Job(
        employer_id=emp.id,
        title="Backend Developer",
        description="Internal role",
        location_city="Pune",
        work_type="hybrid",
        status="approved",
        source_type="internal",
        experience_tier="fresher",
        required_skills=["Python"],
    )
    db.add(internal)
    db.flush()
    saved = JobApplication(
        user_id=1,
        applicant_id=None,
        job_id=internal.id,
        status="saved",
        applied_at=None,
    )
    db.add(saved)
    db.commit()
    saved_id = saved.id

    # Bookmarks are not submitted applications.
    assert fetch_application_counts(db, [internal.id]).get(internal.id, 0) == 0
    # Prove the count query also excludes in_progress rows on a second job.
    job2 = Job(employer_id=emp.id, title="QA", description="d", status="approved")
    db.add(job2)
    db.flush()
    db.add(JobApplication(user_id=1, applicant_id=None, job_id=job2.id, status="in_progress"))
    db.commit()
    assert fetch_application_counts(db, [internal.id, job2.id]).get(job2.id, 0) == 0

    response = client.post(
        f"/api/jobs/{internal.id}/apply",
        json={"job_id": internal.id, "cover_letter": "Keen to join"},
    )
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["id"] == saved_id  # updated in place, no duplicate
    assert payload["status"] == "applied"
    assert payload["applicant_id"] == applicant.id
    assert payload["cover_letter"] == "Keen to join"
    assert (
        db.scalar(
            select(func.count())
            .select_from(JobApplication)
            .where(JobApplication.job_id == internal.id)
        )
        == 1
    )


def test_admin_company_endpoints_and_sync_summary(api_env, monkeypatch):
    client = api_env["client"]
    state = api_env["state"]
    state["user_id"] = 2  # admin

    created = client.post(
        "/api/admin/companies",
        json={
            "name": "Razorpay",
            "ats_type": "greenhouse",
            "board_token": "razorpaysoftwareprivatelimited",
            "careers_url": "https://job-boards.greenhouse.io/razorpaysoftwareprivatelimited",
        },
    )
    assert created.status_code == 200, created.text
    company = created.json()
    assert company["active_job_count"] == 0 and company["employer_id"]
    # A second tracked company gets a distinct system Employer row.
    second = client.post(
        "/api/admin/companies",
        json={"name": "Postman", "ats_type": "greenhouse", "board_token": "postman"},
    )
    assert second.status_code == 200
    assert second.json()["employer_id"] != company["employer_id"]
    listed = client.get("/api/admin/companies").json()
    assert listed["total"] == 2

    # Toggle existing by company_id.
    toggled = client.post(
        "/api/admin/companies", json={"company_id": company["id"], "is_active": False}
    )
    assert toggled.status_code == 200 and toggled.json()["is_active"] is False

    class FakeResult:
        company_id = company["id"]
        status = "ok"

        def to_dict(self):
            return {
                "company_id": company["id"],
                "name": "Razorpay",
                "ats_type": "greenhouse",
                "board_token": "razorpaysoftwareprivatelimited",
                "fetched": 3,
                "upserted": 1,
                "deactivated": 0,
                "errors": [],
                "status": "ok",
            }

    async def fake_sync(factory, company_id=None, **kwargs):
        return [FakeResult()]

    import app.routers.admin as admin_module

    monkeypatch.setattr(admin_module, "sync_all_companies", fake_sync)
    synced = client.post("/api/admin/jobs/sync")
    assert synced.status_code == 200
    assert synced.json()["companies_synced"] == 1
    assert synced.json()["results"][0]["upserted"] == 1


def test_sanitization_handles_invalid_unicode_and_huge_span_values():
    raw = (
        "<table><tr>"
        "<td colspan='\u00b2' rowspan='999999999999999999999'>Kept cell</td>"
        "<td colspan='0' rowspan='-1'>Second cell</td>"
        "<td colspan='1001' rowspan='2'>Third cell</td>"
        "</tr></table>"
    )
    safe = sanitize_description_html(raw)
    assert "Kept cell" in safe
    assert "Second cell" in safe
    assert "Third cell" in safe
    assert 'colspan="\u00b2"' not in safe
    assert "999999999999999999999" not in safe
    assert 'colspan="0"' not in safe
    assert 'rowspan="-1"' not in safe
    assert 'colspan="1001"' not in safe
    assert 'rowspan="2"' in safe


def test_sync_updates_description_html_when_only_markup_changes(db_factory):
    _seed_tracked(db_factory)
    first_payload = _greenhouse_payload([_gh_job(1)])
    first = _sync_with_payload(db_factory, first_payload)
    assert first[0].status == "ok"

    second_payload = _greenhouse_payload([_gh_job(1)])
    second_payload["jobs"][0]["content"] = (
        "<p>Requirements: <strong>Python</strong>, FastAPI, SQL</p>"
    )
    second = _sync_with_payload(db_factory, second_payload)
    assert second[0].status == "ok"

    with db_factory() as db:
        source = db.scalars(select(ExternalJobSource)).one()
        assert "<strong>Python</strong>" in (source.description_html or "")
