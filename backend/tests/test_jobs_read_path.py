"""The jobs read path: threadpool handlers, bounded pagination, indexed count.

Three defects shared one seam — ``GET /api/jobs`` (and its detail route) doing sync
SQLAlchemy work:

* **C7** — ``get_jobs`` was ``async def``, so every query ran on the event loop. With the
  SQLite pool (5 + 10), 20 concurrent requests checked out 15 connections, then the 16th
  blocked the loop inside ``pool.checkout`` for 30 s. The first 15 could not finish while
  the loop was frozen, so their connections were never returned: a self-deadlock, and
  ``/health`` was unanswerable for the duration. Both DB-taking handlers are now plain
  ``def`` and Starlette runs them in the threadpool.
* **C8** — ``limit`` was unclamped, so ``?limit=100000`` serialised the whole approved set.
  It is now 1–100 (default 20) and ``skip`` is non-negative; FastAPI answers 422 otherwise.
* **C9** — ``base_query.count()`` wrapped an ordered subquery, so the count sorted the whole
  approved set; there was no ``(status, created_at)`` index either. The count strips the
  order and the model/shim create ``ix_jobs_status_created_at``.
"""

from __future__ import annotations

import asyncio
import datetime
import inspect

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, desc, event, text
from sqlalchemy.dialects import sqlite
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.api_deps import get_db
from app.core.time import utcnow
from app.db import Base, Employer, Job
from app.db.helpers import active_job_criteria, ensure_schema_shims
from app.routers.jobs import MAX_SKILL_FILTERS, get_job_details, get_jobs, router


def _seed(session, count: int) -> None:
    employer = Employer(company_name="Acme")
    session.add(employer)
    session.commit()
    session.refresh(employer)
    now = utcnow()
    session.add_all(
        [
            Job(
                employer_id=employer.id,
                title=f"Job {i:04d}",
                description="description",
                status="approved",
                created_at=now - datetime.timedelta(minutes=i),
            )
            for i in range(count)
        ]
    )
    session.commit()


def _index_names(engine) -> set[str]:
    with engine.connect() as connection:
        return {
            row[0]
            for row in connection.execute(
                text("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='jobs'")
            )
        }


@pytest.fixture()
def client():
    """A minimal app hosting only the jobs router, over one private in-memory database."""
    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)
    session = sessionmaker(bind=engine)()
    _seed(session, 120)
    app = FastAPI()
    app.include_router(router)

    def _override_db():
        yield session

    app.dependency_overrides[get_db] = _override_db
    try:
        yield TestClient(app)
    finally:
        session.close()
        engine.dispose()


# ------------------------------------------------------------------ C7: the handler seam


def test_jobs_handlers_are_sync_so_starlette_uses_the_threadpool():
    """The structural guard: async def here means sync SQL on the event loop again."""
    assert inspect.iscoroutinefunction(get_jobs) is False
    assert inspect.iscoroutinefunction(get_job_details) is False


def test_twenty_concurrent_requests_all_succeed_with_the_historical_pool(tmp_path):
    """The measured deadlock: 15 checked-out connections then a 30 s checkout on the loop.

    The private engine keeps the 5 + 10 shape that reproduced it (a short timeout keeps a
    regression from taking 150 s). Sync handlers let a waiting worker block in
    ``pool.checkout`` without freezing the loop, so the earlier requests can return their
    connections instead of deadlocking.
    """
    engine = create_engine(
        f"sqlite:///{tmp_path / 'jobs.db'}",
        connect_args={"check_same_thread": False},
        pool_size=5,
        max_overflow=10,
        pool_timeout=2,
    )
    Base.metadata.create_all(bind=engine)
    seed_session = sessionmaker(bind=engine)()
    _seed(seed_session, 200)
    seed_session.close()

    app = FastAPI()
    app.include_router(router)

    def _override_db():
        db = sessionmaker(bind=engine)()
        try:
            yield db
        finally:
            db.close()

    app.dependency_overrides[get_db] = _override_db

    async def _run():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(
            transport=transport, base_url="http://test", timeout=10
        ) as http:
            return await asyncio.gather(*(http.get("/api/jobs?limit=20") for _ in range(20)))

    try:
        responses = asyncio.run(_run())
        assert [response.status_code for response in responses] == [200] * 20
        assert not any(
            "QueuePool" in response.text or "TimeoutError" in response.text
            for response in responses
        )
        assert all(response.json()["total"] == 200 for response in responses)
    finally:
        engine.dispose()


# ------------------------------------------------------------------ C8: pagination bounds


def test_limit_defaults_to_twenty_and_is_capped_at_one_hundred(client):
    default = client.get("/api/jobs")
    assert default.status_code == 200
    assert len(default.json()["jobs"]) == 20

    capped = client.get("/api/jobs?limit=100")
    assert capped.status_code == 200
    assert len(capped.json()["jobs"]) == 100

    paged = client.get("/api/jobs?skip=100")
    assert paged.status_code == 200
    assert len(paged.json()["jobs"]) == 20


@pytest.mark.parametrize(
    "query",
    ["limit=0", "limit=-1", "limit=101", "limit=100000", "skip=-1"],
)
def test_out_of_range_pagination_is_a_validation_error(client, query):
    response = client.get(f"/api/jobs?{query}")
    assert response.status_code == 422, response.text


# ------------------------------------------------------------------ C9: count + index


def test_status_created_at_index_exists_after_create_all_and_the_shim():
    engine = create_engine("sqlite://")
    try:
        Base.metadata.create_all(bind=engine)
        assert "ix_jobs_status_created_at" in _index_names(engine)

        # A database created before the model declared it: the shim must converge it.
        with engine.begin() as connection:
            connection.execute(text("DROP INDEX ix_jobs_status_created_at"))
        assert "ix_jobs_status_created_at" not in _index_names(engine)

        ensure_schema_shims(engine)
        assert "ix_jobs_status_created_at" in _index_names(engine)
    finally:
        engine.dispose()


def test_count_does_not_sort_and_the_hot_page_avoids_a_temp_btree(tmp_path):
    engine = create_engine(f"sqlite:///{tmp_path / 'count.db'}")
    Base.metadata.create_all(bind=engine)
    session = sessionmaker(bind=engine)()
    _seed(session, 500)

    statements: list[str] = []

    def _capture(_conn, _cursor, statement, _params, _context, _executemany):
        statements.append(statement)

    event.listen(engine, "before_cursor_execute", _capture)
    try:
        payload = get_jobs(db=session, skip=0, limit=20)
    finally:
        event.remove(engine, "before_cursor_execute", _capture)

    assert payload["total"] == 500
    assert len(payload["jobs"]) == 20

    count_sql = next(statement for statement in statements if "count(*)" in statement.lower())
    assert "ORDER BY" not in count_sql.upper()

    # EXPLAIN cannot run bound parameters, so compile the route's hot query literally.
    from sqlalchemy import func, select

    hot_page = (
        select(
            Job.id,
            Job.title,
            Employer.company_name.label("company_name"),
            Job.location_city,
            Job.location_state,
            Job.work_type,
            Job.min_experience_years,
            Job.min_cgpa,
            func.substr(Job.description, 1, 450).label("description_prefix"),
            Job.required_skills,
            Job.created_at,
            Job.expires_at,
        )
        .outerjoin(Employer, Job.employer_id == Employer.id)
        .where(*active_job_criteria(utcnow()))
        .order_by(desc(Job.created_at))
        .offset(0)
        .limit(20)
    )
    page_sql = str(
        hot_page.compile(dialect=sqlite.dialect(), compile_kwargs={"literal_binds": True})
    )
    plan = [row[3] for row in session.execute(text("EXPLAIN QUERY PLAN " + page_sql)).all()]
    assert any("ix_jobs_status_created_at" in line for line in plan), plan
    assert not any("TEMP B-TREE" in line.upper() for line in plan), plan

    session.close()
    engine.dispose()


# ------------------------------------------------------------------ list projection & previews


def test_list_count_avoids_employer_join_and_page_projects_only_card_columns(tmp_path):
    """Without `q`, COUNT(*) must not touch `employers`, and the page query must project only card columns."""
    engine = create_engine(f"sqlite:///{tmp_path / 'projection.db'}")
    Base.metadata.create_all(bind=engine)
    session = sessionmaker(bind=engine)()
    _seed(session, 25)

    statements: list[str] = []

    def _capture(_conn, _cursor, statement, _params, _context, _executemany):
        statements.append(statement)

    event.listen(engine, "before_cursor_execute", _capture)
    try:
        payload = get_jobs(db=session, skip=0, limit=20)
    finally:
        event.remove(engine, "before_cursor_execute", _capture)

    assert payload["total"] == 25
    assert len(payload["jobs"]) == 20

    count_sql = next(stmt for stmt in statements if "count(*)" in stmt.lower())
    assert "employers" not in count_sql.lower(), count_sql
    assert "join" not in count_sql.lower(), count_sql
    assert "order by" not in count_sql.lower(), count_sql

    page_sql = next(
        stmt for stmt in statements if "limit" in stmt.lower() and "jobs.id" in stmt.lower()
    )
    select_clause = page_sql.lower().split(" from ")[0]
    assert "employers.company_name" in select_clause, select_clause
    assert "substr(jobs.description" in select_clause, select_clause
    # Unused columns from Job and Employer must not be projected.
    for unused_col in (
        "jobs.optional_skills",
        "jobs.rejection_reason",
        "jobs.reviewed_by",
        "jobs.reviewed_at",
        "jobs.updated_at",
        "employers.website",
        "employers.location_city",
        "employers.user_id",
    ):
        assert unused_col not in select_clause, (
            f"Unexpected column {unused_col} in: {select_clause}"
        )

    session.close()
    engine.dispose()


def test_list_returns_bounded_markdown_previews_while_detail_and_search_use_full_description():
    """List descriptions are <= 300 chars with intact headings; detail and `q` search use full text."""
    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)
    session = sessionmaker(bind=engine)()

    employer = Employer(company_name="Nebula Systems")
    session.add(employer)
    session.commit()
    session.refresh(employer)

    full_description = (
        "### Role Overview\n"
        "We are looking for a highly skilled **Distributed Systems Engineer** to build "
        "fault-tolerant APIs with `FastAPI` and [cloud pipelines](https://example.com/pipelines). "
        "You will design observable microservices, mentor junior engineers, and collaborate "
        "across product and infrastructure teams to ship reliable releases every week. "
        "Additional responsibilities include tuning database queries, reviewing architecture "
        "proposals, and maintaining high availability across regions. "
        "Secret late keyword: QUANTUM_LATE_TOKEN_9981."
    )
    assert len(full_description) > 450

    job = Job(
        employer_id=employer.id,
        title="Distributed Systems Engineer",
        description=full_description,
        location_city="Seattle",
        location_state="WA",
        work_type="remote",
        min_experience_years=3,
        required_skills=["Python", "FastAPI", "SQL"],
        status="approved",
        created_at=utcnow(),
    )
    session.add(job)
    session.commit()
    session.refresh(job)

    app = FastAPI()
    app.include_router(router)

    def _override_db():
        yield session

    app.dependency_overrides[get_db] = _override_db
    test_client = TestClient(app)

    try:
        list_resp = test_client.get("/api/jobs?skip=0&limit=20")
        assert list_resp.status_code == 200
        items = list_resp.json()["jobs"]
        assert len(items) == 1
        preview = items[0]["description"]
        assert len(preview) <= 300
        assert preview.startswith("### Role Overview\n")
        assert preview.count("**") % 2 == 0
        assert preview.count("`") % 2 == 0
        assert "QUANTUM_LATE_TOKEN_9981" not in preview

        # Detail endpoint still returns the complete, untruncated description.
        detail_resp = test_client.get(f"/api/job/{job.id}")
        assert detail_resp.status_code == 200
        assert detail_resp.json()["job"]["description"] == full_description

        # Search `q` still matches text past character 300 in Job.description.
        search_resp = test_client.get("/api/jobs", params={"q": "QUANTUM_LATE_TOKEN_9981"})
        assert search_resp.status_code == 200
        assert search_resp.json()["total"] == 1
        assert search_resp.json()["jobs"][0]["id"] == job.id

        # Search `q` by company name still works via Employer.
        company_resp = test_client.get("/api/jobs", params={"q": "Nebula"})
        assert company_resp.status_code == 200
        assert company_resp.json()["total"] == 1
        assert company_resp.json()["jobs"][0]["company"] == "Nebula Systems"
    finally:
        session.close()
        engine.dispose()


def test_twenty_job_benchmark_payload_stays_within_raw_and_gzip_budgets():
    """20 active jobs with ~1,375-char descriptions stay under 16,500 raw and 2,100 gzipped bytes."""
    import gzip
    import json

    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)
    session = sessionmaker(bind=engine)()

    now = utcnow()
    for i in range(20):
        emp = Employer(company_name=f"TechCorp {i:02d} Labs")
        session.add(emp)
        session.flush()
        body = (
            f"### Role Overview\n"
            f"We are hiring **Engineer {i:02d}** to design scalable platform services for "
            f"domain-{i:02d} workloads. "
            + (
                f"Team {i:02d} owns telemetry, API gateways, storage engines, and release "
                f"automation across multi-region clusters. "
            )
            * 11
        )
        # Ensure each seeded description is ~1,375 characters like production data.
        body = body[:1375]
        session.add(
            Job(
                employer_id=emp.id,
                title=f"Software Engineer {i:02d}",
                description=body,
                location_city="San Francisco",
                location_state="CA",
                work_type="hybrid",
                min_experience_years=2,
                min_cgpa=3.2,
                required_skills=["Python", "FastAPI", "SQL", "Docker", "React"],
                status="approved",
                created_at=now - datetime.timedelta(minutes=i),
            )
        )
    session.commit()

    payload = get_jobs(db=session, skip=0, limit=20)
    raw_bytes = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    gz_bytes = gzip.compress(raw_bytes)

    assert len(payload["jobs"]) == 20
    assert all(len(item["description"]) <= 300 for item in payload["jobs"])
    assert len(raw_bytes) < 16_500, f"Raw payload too large: {len(raw_bytes)} bytes"
    assert len(gz_bytes) < 2_100, f"Gzipped payload too large: {len(gz_bytes)} bytes"

    session.close()
    engine.dispose()


# ------------------------------------------------------------------ filter bounds & LIKE escaping


def _build_filter_test_client():
    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)
    session = sessionmaker(bind=engine)()

    emp_normal = Employer(company_name="Acme Corp")
    emp_special = Employer(company_name="100% Real_Tech")
    session.add_all([emp_normal, emp_special])
    session.flush()

    now = utcnow()
    session.add_all(
        [
            Job(
                employer_id=emp_normal.id,
                title="Backend Python Engineer",
                description="Build APIs with FastAPI and SQL.",
                location_city="Austin",
                location_state="TX",
                work_type="remote",
                required_skills=["Python", "FastAPI", "SQL"],
                status="approved",
                created_at=now,
            ),
            Job(
                employer_id=emp_normal.id,
                title="Frontend React Engineer",
                description="Build dashboards with React.",
                location_city="Boston",
                location_state="MA",
                work_type="hybrid",
                required_skills=["React", "JavaScript"],
                status="approved",
                created_at=now - datetime.timedelta(minutes=1),
            ),
            Job(
                employer_id=emp_special.id,
                title="100% Remote C_Sharp Engineer",
                description="Work on 50% discount_engine pipelines.",
                location_city="New_York",
                location_state="100%",
                work_type="on-site",
                required_skills=["C_Sharp", "50%ML"],
                status="approved",
                created_at=now - datetime.timedelta(minutes=2),
            ),
        ]
    )
    session.commit()

    app = FastAPI()
    app.include_router(router)

    def _override_db():
        yield session

    app.dependency_overrides[get_db] = _override_db
    return engine, session, TestClient(app)


def test_skills_filtering_deduplicates_ignores_empty_segments_and_caps_tokens():
    engine, session, test_client = _build_filter_test_client()
    try:
        # Normal multi-skill filtering succeeds.
        ok = test_client.get("/api/jobs", params={"skills": "python,SQL"})
        assert ok.status_code == 200
        assert ok.json()["total"] == 1
        assert ok.json()["jobs"][0]["title"] == "Backend Python Engineer"

        # Empty segments from repeated commas are ignored and do not reject.
        empty_commas = test_client.get("/api/jobs", params={"skills": ",,,, , ,"})
        assert empty_commas.status_code == 200
        assert empty_commas.json()["total"] == 3

        padded = test_client.get("/api/jobs", params={"skills": ",python,,,sql,"})
        assert padded.status_code == 200
        assert padded.json()["total"] == 1

        # Case-insensitive duplicates deduplicate before building SQL predicates.
        statements: list[str] = []

        def _capture(_conn, _cursor, statement, _params, _context, _executemany):
            statements.append(statement)

        event.listen(engine, "before_cursor_execute", _capture)
        try:
            dedup = test_client.get(
                "/api/jobs",
                params={"skills": ",".join(["python", "Python", " PYTHON "] * 5)},
            )
        finally:
            event.remove(engine, "before_cursor_execute", _capture)

        assert dedup.status_code == 200
        assert dedup.json()["total"] == 1
        count_sql = next(stmt for stmt in statements if "count(*)" in stmt.lower())
        assert count_sql.lower().count("like") == 1, count_sql

        # Exactly MAX_SKILL_FILTERS distinct tokens is allowed.
        at_cap = test_client.get(
            "/api/jobs",
            params={"skills": ",".join(f"s{i}" for i in range(MAX_SKILL_FILTERS))},
        )
        assert at_cap.status_code == 200

        # More than MAX_SKILL_FILTERS distinct tokens returns HTTP 400.
        over_cap = test_client.get(
            "/api/jobs",
            params={"skills": ",".join(f"s{i}" for i in range(MAX_SKILL_FILTERS + 1))},
        )
        assert over_cap.status_code == 400
    finally:
        session.close()
        engine.dispose()


@pytest.mark.parametrize(
    ("param", "value"),
    [
        ("skills", ",".join(["a"] * 1200)),
        ("skills", "x" * 501),
        ("q", "x" * 201),
        ("location", "x" * 121),
        ("work_type", "x" * 51),
    ],
)
def test_oversized_filter_query_params_return_422(client, param, value):
    response = client.get("/api/jobs", params={param: value})
    assert response.status_code == 422, response.text


def test_like_wildcards_in_filters_match_literally():
    engine, session, test_client = _build_filter_test_client()
    try:
        # `%` and `_` in q must not match every row.
        q_pct = test_client.get("/api/jobs", params={"q": "%"})
        assert q_pct.status_code == 200
        assert [j["title"] for j in q_pct.json()["jobs"]] == ["100% Remote C_Sharp Engineer"]

        q_underscore = test_client.get("/api/jobs", params={"q": "_"})
        assert q_underscore.status_code == 200
        assert [j["title"] for j in q_underscore.json()["jobs"]] == ["100% Remote C_Sharp Engineer"]

        # `%` and `_` in location match literally.
        loc_pct = test_client.get("/api/jobs", params={"location": "%"})
        assert loc_pct.status_code == 200
        assert [j["title"] for j in loc_pct.json()["jobs"]] == ["100% Remote C_Sharp Engineer"]

        loc_underscore = test_client.get("/api/jobs", params={"location": "New_York"})
        assert loc_underscore.status_code == 200
        assert [j["title"] for j in loc_underscore.json()["jobs"]] == [
            "100% Remote C_Sharp Engineer"
        ]

        loc_non_matching_wildcard = test_client.get("/api/jobs", params={"location": "Aust_n"})
        assert loc_non_matching_wildcard.status_code == 200
        assert loc_non_matching_wildcard.json()["total"] == 0

        # `%` and `_` in skills match literally.
        skill_pct = test_client.get("/api/jobs", params={"skills": "%"})
        assert skill_pct.status_code == 200
        assert [j["title"] for j in skill_pct.json()["jobs"]] == ["100% Remote C_Sharp Engineer"]

        skill_underscore = test_client.get("/api/jobs", params={"skills": "c_sharp"})
        assert skill_underscore.status_code == 200
        assert [j["title"] for j in skill_underscore.json()["jobs"]] == [
            "100% Remote C_Sharp Engineer"
        ]

        skill_non_matching_wildcard = test_client.get("/api/jobs", params={"skills": "pyth_n"})
        assert skill_non_matching_wildcard.status_code == 200
        assert skill_non_matching_wildcard.json()["total"] == 0
    finally:
        session.close()
        engine.dispose()


def _seed_mixed_visibility_jobs(session) -> dict[str, int]:
    """Seed internal and external jobs across all visibility states."""
    from app.db import ExternalJobSource, TrackedCompany

    now = utcnow()
    internal_emp = Employer(company_name="InternalCo")
    external_emp = Employer(company_name="ExternalCo")
    session.add_all([internal_emp, external_emp])
    session.flush()

    tracked = TrackedCompany(
        name="ExternalCo",
        ats_type="greenhouse",
        board_token="externalco",
        employer_id=external_emp.id,
        is_active=True,
    )
    session.add(tracked)
    session.flush()

    def _add_job(
        employer_id: int,
        title: str,
        *,
        source_type: str = "internal",
        status: str = "approved",
        expires_at=None,
        experience_tier: str = "fresher",
        work_type: str = "remote",
        created_offset_min: int = 0,
    ) -> Job:
        job = Job(
            employer_id=employer_id,
            title=title,
            description="Role description",
            location_city="Bengaluru",
            work_type=work_type,
            status=status,
            source_type=source_type,
            experience_tier=experience_tier,
            expires_at=expires_at,
            required_skills=["python"],
            created_at=now - datetime.timedelta(minutes=created_offset_min),
        )
        session.add(job)
        session.flush()
        return job

    # Visible jobs (3 total: 1 internal + 2 external)
    vis_internal = _add_job(
        internal_emp.id,
        "Visible Internal",
        source_type="internal",
        experience_tier="fresher",
        created_offset_min=1,
    )
    vis_ext_1 = _add_job(
        external_emp.id,
        "Visible External 1",
        source_type="external",
        experience_tier="intern",
        created_offset_min=2,
    )
    vis_ext_2 = _add_job(
        external_emp.id,
        "Visible External 2",
        source_type="external",
        experience_tier="early_career",
        created_offset_min=3,
    )

    # Hidden jobs (should never appear in results or facets)
    _add_job(
        internal_emp.id,
        "Expired Internal",
        source_type="internal",
        expires_at=now - datetime.timedelta(hours=1),
    )
    _add_job(
        internal_emp.id,
        "Pending Internal",
        source_type="internal",
        status="pending",
    )
    inactive_ext = _add_job(external_emp.id, "Inactive External", source_type="external")
    non_india_ext = _add_job(external_emp.id, "Non-India External", source_type="external")
    _add_job(external_emp.id, "Orphan External", source_type="external")
    expired_ext = _add_job(
        external_emp.id,
        "Expired External",
        source_type="external",
        expires_at=now - datetime.timedelta(hours=1),
    )

    for idx, (job, is_active, is_india) in enumerate(
        [
            (vis_ext_1, True, True),
            (vis_ext_2, True, True),
            (inactive_ext, False, True),
            (non_india_ext, True, False),
            (expired_ext, True, True),
        ]
    ):
        session.add(
            ExternalJobSource(
                job_id=job.id,
                company_id=tracked.id,
                ats_type="greenhouse",
                board_token="externalco",
                external_job_id=f"ext-{idx}",
                apply_url=f"https://externalco.example/jobs/{idx}",
                locations=["Bengaluru, India"],
                workplace_type="remote",
                is_active=is_active,
                is_india_eligible=is_india,
                first_seen_at=now,
                last_seen_at=now,
                content_hash=f"{idx:064x}",
            )
        )
    session.commit()
    return {
        "internal_emp_id": internal_emp.id,
        "external_emp_id": external_emp.id,
        "visible_ids": {vis_internal.id, vis_ext_1.id, vis_ext_2.id},
    }


def test_active_job_criteria_external_joined_matches_exists_semantics():
    """Direct ExternalJobSource predicate must match correlated EXISTS visibility."""
    from sqlalchemy import select

    from app.db import ExternalJobSource

    engine = create_engine("sqlite:///:memory:")
    Base.metadata.create_all(bind=engine)
    session = sessionmaker(bind=engine)()
    try:
        seeded = _seed_mixed_visibility_jobs(session)
        now = utcnow()

        via_exists = set(session.scalars(select(Job.id).where(*active_job_criteria(now))).all())
        via_join = set(
            session.scalars(
                select(Job.id)
                .outerjoin(ExternalJobSource, ExternalJobSource.job_id == Job.id)
                .where(*active_job_criteria(now, external_joined=True))
            ).all()
        )

        assert via_exists == seeded["visible_ids"]
        assert via_join == via_exists
    finally:
        session.close()
        engine.dispose()


def test_include_facets_gates_group_by_queries_and_skips_tier_rows_by_default(tmp_path):
    """Regression guard on GET /api/jobs query counts and facet payload contract."""
    engine = create_engine(
        f"sqlite:///{tmp_path / 'facets.db'}",
        connect_args={"check_same_thread": False},
    )
    Base.metadata.create_all(bind=engine)
    session = sessionmaker(bind=engine)()
    seeded = _seed_mixed_visibility_jobs(session)

    app = FastAPI()
    app.include_router(router)

    def _override_db():
        yield session

    app.dependency_overrides[get_db] = _override_db
    test_client = TestClient(app)

    statements: list[str] = []

    def _capture(_conn, _cursor, statement, _params, _context, _executemany):
        statements.append(statement)

    event.listen(engine, "before_cursor_execute", _capture)
    try:
        # 1. include_facets=false: 2 queries (count + rows), zero GROUP BY, no facets key.
        statements.clear()
        resp_no_facets = test_client.get("/api/jobs?page=2&page_size=12&include_facets=false")
        assert resp_no_facets.status_code == 200
        body_no_facets = resp_no_facets.json()
        assert "facets" not in body_no_facets
        assert body_no_facets["total"] == 3
        assert len(statements) == 2, statements
        assert not any("GROUP BY" in stmt.upper() for stmt in statements), statements

        # 2. Default include_facets=true: 3 queries (count + rows + company_rows),
        #    1 GROUP BY, empty experience_tiers, accurate company facet counts.
        statements.clear()
        resp_default = test_client.get("/api/jobs?page=1&page_size=12")
        assert resp_default.status_code == 200
        body_default = resp_default.json()
        assert body_default["total"] == 3
        assert len(statements) == 3, statements
        group_by_stmts = [stmt for stmt in statements if "GROUP BY" in stmt.upper()]
        assert len(group_by_stmts) == 1, group_by_stmts
        assert body_default["facets"] == {
            "companies": [
                {"id": seeded["external_emp_id"], "name": "ExternalCo", "count": 2},
                {"id": seeded["internal_emp_id"], "name": "InternalCo", "count": 1},
            ],
            "experience_tiers": {},
        }

        # 3. Opt-in include_tier_facets=true: runs tier_rows and populates experience_tiers.
        statements.clear()
        resp_tiers = test_client.get("/api/jobs?page=1&page_size=12&include_tier_facets=true")
        assert resp_tiers.status_code == 200
        body_tiers = resp_tiers.json()
        assert len(statements) == 4, statements
        assert body_tiers["facets"]["experience_tiers"] == {
            "fresher": 1,
            "intern": 1,
            "early_career": 1,
        }
    finally:
        event.remove(engine, "before_cursor_execute", _capture)
        session.close()
        engine.dispose()


def test_rows_company_rows_and_search_count_avoid_correlated_external_subquery(tmp_path):
    """EXPLAIN QUERY PLAN on rows, company_rows, and search count_stmt must not run
    a correlated scalar subquery against external_job_sources.
    """
    engine = create_engine(
        f"sqlite:///{tmp_path / 'plans.db'}",
        connect_args={"check_same_thread": False},
    )
    Base.metadata.create_all(bind=engine)
    session = sessionmaker(bind=engine)()
    _seed_mixed_visibility_jobs(session)

    captured: list[tuple[str, object]] = []

    def _capture(_conn, _cursor, statement, params, _context, _executemany):
        captured.append((statement, params))

    event.listen(engine, "before_cursor_execute", _capture)
    try:
        # Unfiltered page request: inspect rows and company_rows.
        captured.clear()
        get_jobs(db=session, page=1, page_size=12, include_facets=True)
        assert len(captured) == 3
        _count_stmt, rows_stmt, company_stmt = captured

        # Search request (needs_search_joins=True): inspect count_stmt as well.
        captured.clear()
        get_jobs(db=session, page=1, page_size=12, location="Bengaluru", include_facets=False)
        assert len(captured) == 2
        search_count_stmt, _search_rows_stmt = captured
    finally:
        event.remove(engine, "before_cursor_execute", _capture)

    raw = engine.raw_connection()
    try:
        for label, (stmt, params) in [
            ("rows", rows_stmt),
            ("company_rows", company_stmt),
            ("search_count_stmt", search_count_stmt),
        ]:
            cur = raw.cursor()
            cur.execute("EXPLAIN QUERY PLAN " + stmt, params)
            plan = [row[3] for row in cur.fetchall()]
            cur.close()
            assert not any("CORRELATED SCALAR SUBQUERY" in line.upper() for line in plan), (
                f"{label} unexpectedly used a correlated scalar subquery: {plan}"
            )
    finally:
        raw.close()
        session.close()
        engine.dispose()
