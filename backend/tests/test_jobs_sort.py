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
from app.db import Applicant, Base, Employer, Job, JobRecommendation, User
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


def _seed_student_with_applicant(db, email="student@example.com"):
    user = User(
        email=email,
        password_hash="x",
        role="student",
        is_active=True,
    )
    db.add(user)
    db.commit()
    db.refresh(user)

    applicant = Applicant(
        user_id=user.id,
        applicant_id=f"app_{user.id:032x}",
    )
    db.add(applicant)
    db.commit()
    db.refresh(applicant)
    return user, applicant


def test_student_relevance_sort_orders_by_score_then_unscored_newest_first(db):
    employer = Employer(company_name="Acme")
    db.add(employer)
    db.commit()
    db.refresh(employer)

    now = utcnow()
    # Intentionally make lower-scored / unscored jobs newer than the top-scored job.
    job_top_match = Job(
        employer_id=employer.id,
        title="Older High Match",
        description="Backend role",
        status="approved",
        created_at=now - datetime.timedelta(hours=5),
    )
    job_mid_match = Job(
        employer_id=employer.id,
        title="Middle Match",
        description="Fullstack role",
        status="approved",
        created_at=now - datetime.timedelta(hours=2),
    )
    job_low_match = Job(
        employer_id=employer.id,
        title="Newest Low Match",
        description="Data role",
        status="approved",
        created_at=now - datetime.timedelta(minutes=5),
    )
    job_unscored_new = Job(
        employer_id=employer.id,
        title="Unscored Newest",
        description="Fresh posting",
        status="approved",
        created_at=now,
    )
    job_unscored_old = Job(
        employer_id=employer.id,
        title="Unscored Older",
        description="Older posting",
        status="approved",
        created_at=now - datetime.timedelta(hours=4),
    )
    db.add_all([job_top_match, job_mid_match, job_low_match, job_unscored_new, job_unscored_old])
    db.commit()

    student, applicant = _seed_student_with_applicant(db)
    db.add_all(
        [
            JobRecommendation(
                applicant_id=applicant.id,
                job_id=job_top_match.id,
                score=0.96,
                status="recommended",
                is_saved=True,
            ),
            JobRecommendation(
                applicant_id=applicant.id,
                job_id=job_mid_match.id,
                score=0.84,
                status="recommended",
                is_saved=False,
            ),
            JobRecommendation(
                applicant_id=applicant.id,
                job_id=job_low_match.id,
                score=0.73,
                status="recommended",
                is_saved=False,
            ),
        ]
    )
    db.commit()

    rel_payload = get_jobs(db=db, page=1, page_size=20, sort="relevance", current_user=student)
    assert [j["title"] for j in rel_payload["jobs"]] == [
        "Older High Match",
        "Middle Match",
        "Newest Low Match",
        "Unscored Newest",
        "Unscored Older",
    ]
    assert rel_payload["total"] == 5
    assert rel_payload["jobs"][0]["match_score"] == pytest.approx(0.96)
    assert rel_payload["jobs"][0]["is_saved"] is True
    assert rel_payload["jobs"][1]["match_score"] == pytest.approx(0.84)
    assert rel_payload["jobs"][1]["is_saved"] is False
    assert "match_score" not in rel_payload["jobs"][3]
    assert rel_payload["jobs"][3]["is_saved"] is False

    # Switching to sort=recent reorders by created_at desc while preserving match_score badges.
    recent_payload = get_jobs(db=db, page=1, page_size=20, sort="recent", current_user=student)
    assert [j["title"] for j in recent_payload["jobs"]] == [
        "Unscored Newest",
        "Newest Low Match",
        "Middle Match",
        "Unscored Older",
        "Older High Match",
    ]
    by_title = {j["title"]: j for j in recent_payload["jobs"]}
    assert by_title["Older High Match"]["match_score"] == pytest.approx(0.96)
    assert by_title["Older High Match"]["is_saved"] is True
    assert "match_score" not in by_title["Unscored Newest"]


def test_dismissed_recommendations_excluded_from_jobs_count_and_facets(db):
    emp_keep = Employer(company_name="KeepCo")
    emp_dismiss = Employer(company_name="DismissCo")
    db.add_all([emp_keep, emp_dismiss])
    db.commit()
    db.refresh(emp_keep)
    db.refresh(emp_dismiss)

    now = utcnow()
    kept_job = Job(
        employer_id=emp_keep.id,
        title="Kept Role",
        description="Keep",
        status="approved",
        experience_tier="fresher",
        created_at=now - datetime.timedelta(hours=1),
    )
    dismissed_job = Job(
        employer_id=emp_dismiss.id,
        title="Dismissed Role",
        description="Hide",
        status="approved",
        experience_tier="intern",
        created_at=now,
    )
    db.add_all([kept_job, dismissed_job])
    db.commit()

    student, applicant = _seed_student_with_applicant(db)
    db.add_all(
        [
            JobRecommendation(
                applicant_id=applicant.id,
                job_id=kept_job.id,
                score=0.80,
                status="recommended",
            ),
            JobRecommendation(
                applicant_id=applicant.id,
                job_id=dismissed_job.id,
                score=0.99,
                status="dismissed",
                is_saved=True,
            ),
        ]
    )
    db.commit()

    for sort_mode in ("relevance", "recent", "title"):
        payload = get_jobs(db=db, page=1, page_size=20, sort=sort_mode, current_user=student)
        assert [j["title"] for j in payload["jobs"]] == ["Kept Role"]
        assert payload["total"] == 1
        assert [c["name"] for c in payload["facets"]["companies"]] == ["KeepCo"]
        assert payload["facets"]["experience_tiers"] == {"fresher": 1}

    # Anonymous visitors still see the job (dismissal is per-student).
    anon_payload = get_jobs(db=db, page=1, page_size=20, sort="relevance", current_user=None)
    assert anon_payload["total"] == 2
    assert all("match_score" not in j and "is_saved" not in j for j in anon_payload["jobs"])


def test_saved_only_honors_relevance_and_excludes_dismissed_and_anonymous(db):
    employer = Employer(company_name="Acme")
    db.add(employer)
    db.commit()
    db.refresh(employer)

    now = utcnow()
    j1 = Job(
        employer_id=employer.id,
        title="Saved Top",
        description="desc",
        status="approved",
        created_at=now - datetime.timedelta(hours=3),
    )
    j2 = Job(
        employer_id=employer.id,
        title="Saved Lower",
        description="desc",
        status="approved",
        created_at=now,
    )
    j3 = Job(
        employer_id=employer.id,
        title="Unsaved Highest",
        description="desc",
        status="approved",
        created_at=now,
    )
    db.add_all([j1, j2, j3])
    db.commit()

    student, applicant = _seed_student_with_applicant(db)
    db.add_all(
        [
            JobRecommendation(
                applicant_id=applicant.id,
                job_id=j1.id,
                score=0.91,
                status="recommended",
                is_saved=True,
            ),
            JobRecommendation(
                applicant_id=applicant.id,
                job_id=j2.id,
                score=0.72,
                status="recommended",
                is_saved=True,
            ),
            JobRecommendation(
                applicant_id=applicant.id,
                job_id=j3.id,
                score=0.98,
                status="recommended",
                is_saved=False,
            ),
        ]
    )
    db.commit()

    saved_payload = get_jobs(
        db=db, page=1, page_size=20, sort="relevance", saved_only=True, current_user=student
    )
    assert [j["title"] for j in saved_payload["jobs"]] == ["Saved Top", "Saved Lower"]
    assert saved_payload["total"] == 2
    assert all(j["is_saved"] is True for j in saved_payload["jobs"])

    # Anonymous / student-without-applicant saved_only returns empty safely.
    anon_saved = get_jobs(db=db, page=1, page_size=20, sort="relevance", saved_only=True)
    assert anon_saved["jobs"] == []
    assert anon_saved["total"] == 0


def test_relevance_pagination_with_filters_has_no_duplicates_and_monotonic_scores(db):
    emp_a = Employer(company_name="TargetCorp")
    emp_b = Employer(company_name="OtherCorp")
    db.add_all([emp_a, emp_b])
    db.commit()
    db.refresh(emp_a)
    db.refresh(emp_b)

    now = utcnow()
    matching_jobs = []
    for idx in range(7):
        job = Job(
            employer_id=emp_a.id,
            title=f"Python Backend Role {idx}",
            description="Python FastAPI service",
            location_city="Bengaluru",
            work_type="remote",
            experience_tier="fresher",
            status="approved",
            created_at=now - datetime.timedelta(minutes=idx),
        )
        matching_jobs.append(job)
    non_matching = Job(
        employer_id=emp_b.id,
        title="Python Backend Other",
        description="Python FastAPI service",
        location_city="Mumbai",
        work_type="on-site",
        experience_tier="experienced",
        status="approved",
        created_at=now,
    )
    db.add_all([*matching_jobs, non_matching])
    db.commit()

    student, applicant = _seed_student_with_applicant(db)
    # Score 5 of the 7 matching jobs out of chronological order; leave 2 unscored.
    scores = [0.65, 0.95, 0.80, 0.90, 0.75]
    for job, score in zip(matching_jobs[:5], scores):
        db.add(
            JobRecommendation(
                applicant_id=applicant.id,
                job_id=job.id,
                score=score,
                status="recommended",
            )
        )
    db.commit()

    seen_ids: list[int] = []
    collected: list[dict] = []
    for page_num in (1, 2, 3, 4):
        payload = get_jobs(
            db=db,
            page=page_num,
            page_size=2,
            q="Python",
            location="Bengaluru",
            work_type="remote",
            tier=["fresher"],
            company_id=emp_a.id,
            sort="relevance",
            current_user=student,
        )
        assert payload["total"] == 7
        for item in payload["jobs"]:
            seen_ids.append(item["id"])
            collected.append(item)

    assert len(seen_ids) == 7
    assert len(set(seen_ids)) == 7

    scored_part = [j for j in collected if "match_score" in j]
    unscored_part = [j for j in collected if "match_score" not in j]
    assert len(scored_part) == 5
    assert len(unscored_part) == 2
    # All scored jobs precede all unscored jobs.
    assert collected[:5] == scored_part
    assert [j["match_score"] for j in scored_part] == [0.95, 0.90, 0.80, 0.75, 0.65]
    # Unscored jobs are ordered newest first.
    assert unscored_part[0]["created_at"] >= unscored_part[1]["created_at"]


def test_student_without_applicant_and_employer_fallback_to_recent_without_score_fields(db, jobs):
    student_no_resume = User(
        email="newstudent@example.com",
        password_hash="x",
        role="student",
        is_active=True,
    )
    employer_user = User(
        email="emp@example.com",
        password_hash="x",
        role="employer",
        is_active=True,
    )
    db.add_all([student_no_resume, employer_user])
    db.commit()

    recent_ids = _ids(_fetch(db, "recent"))
    for user in (student_no_resume, employer_user):
        payload = get_jobs(db=db, skip=0, limit=20, sort="relevance", current_user=user)
        assert _ids(payload) == recent_ids
        assert all("match_score" not in j and "is_saved" not in j for j in payload["jobs"])
