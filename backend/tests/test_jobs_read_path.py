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
from app.routers.jobs import get_job_details, get_jobs, router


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
        future=True,
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)
    session = sessionmaker(bind=engine, future=True)()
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
        future=True,
        connect_args={"check_same_thread": False},
        pool_size=5,
        max_overflow=10,
        pool_timeout=2,
    )
    Base.metadata.create_all(bind=engine)
    seed_session = sessionmaker(bind=engine, future=True)()
    _seed(seed_session, 200)
    seed_session.close()

    app = FastAPI()
    app.include_router(router)

    def _override_db():
        db = sessionmaker(bind=engine, future=True)()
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
    engine = create_engine("sqlite://", future=True)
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
    engine = create_engine(f"sqlite:///{tmp_path / 'count.db'}", future=True)
    Base.metadata.create_all(bind=engine)
    session = sessionmaker(bind=engine, future=True)()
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
    hot_page = (
        session.query(Job)
        .filter(*active_job_criteria(utcnow()))
        .order_by(desc(Job.created_at))
        .offset(0)
        .limit(20)
    )
    page_sql = str(
        hot_page.statement.compile(dialect=sqlite.dialect(), compile_kwargs={"literal_binds": True})
    )
    plan = [row[3] for row in session.execute(text("EXPLAIN QUERY PLAN " + page_sql)).all()]
    assert any("ix_jobs_status_created_at" in line for line in plan), plan
    assert not any("TEMP B-TREE" in line.upper() for line in plan), plan

    session.close()
    engine.dispose()
