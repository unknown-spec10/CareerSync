"""The public job list's sort contract.

``sort=popular`` used to be the route's default, but it was never backed by data:
nothing in ``app/`` or ``scripts/`` writes a ``job_metadata`` row, so the option
silently ordered by ``created_at`` like the default. The option is retired; the
documented default is ``recent`` and any unknown value must fall back to it.

Every test owns a private in-memory engine and calls the route function directly —
``SessionLocal`` and ``TestClient`` are deliberately not involved.
"""

from __future__ import annotations

import datetime

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.core.time import utcnow
from app.db import Base, Employer, Job
from app.routers.jobs import get_jobs


@pytest.fixture()
def db():
    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)
    session = sessionmaker(autocommit=False, autoflush=False, bind=engine)()
    try:
        yield session
    finally:
        session.close()
        Base.metadata.drop_all(bind=engine)
        engine.dispose()


@pytest.fixture()
def jobs(db):
    employer = Employer(company_name="Acme")
    db.add(employer)
    db.commit()
    db.refresh(employer)

    now = utcnow()
    rows = [
        Job(
            employer_id=employer.id,
            title="Charlie",
            description="c",
            status="approved",
            created_at=now - datetime.timedelta(hours=2),
        ),
        Job(
            employer_id=employer.id,
            title="Alpha",
            description="a",
            status="approved",
            created_at=now,
        ),
        Job(
            employer_id=employer.id,
            title="Bravo",
            description="b",
            status="approved",
            created_at=now - datetime.timedelta(hours=1),
        ),
        # Hidden by the visibility predicate; must not appear in any ordering.
        Job(
            employer_id=employer.id,
            title="Pending",
            description="p",
            status="pending",
            created_at=now - datetime.timedelta(hours=3),
        ),
    ]
    db.add_all(rows)
    db.commit()
    return rows


def _fetch(db, sort=None):
    """Call the route function directly; it is sync so Starlette runs it in the threadpool."""
    kwargs = {"skip": 0, "limit": 20}
    if sort is not None:
        kwargs["sort"] = sort
    return get_jobs(db=db, **kwargs)


def _ids(payload):
    return [job["id"] for job in payload["jobs"]]


def test_default_sort_is_recent(db, jobs):
    default = _fetch(db)
    explicit = _fetch(db, "recent")
    assert _ids(default) == _ids(explicit)
    # Newest first; the pending job is excluded.
    assert [job["title"] for job in default["jobs"]] == ["Alpha", "Bravo", "Charlie"]


def test_unknown_sort_falls_back_to_the_documented_default(db, jobs):
    assert _ids(_fetch(db, "bogus")) == _ids(_fetch(db, "recent"))


def test_retired_popular_sort_is_gone_and_falls_back_to_recent(db, jobs):
    """`popular` is no longer a supported option; it must not change the ordering."""
    assert _ids(_fetch(db, "popular")) == _ids(_fetch(db, "recent"))


def test_retained_sorts_still_work(db, jobs):
    assert _ids(_fetch(db, "relevance")) == _ids(_fetch(db, "recent"))
    assert [job["title"] for job in _fetch(db, "title")["jobs"]] == ["Alpha", "Bravo", "Charlie"]
