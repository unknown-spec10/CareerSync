"""Presentation cut: `recommended` / `more_matches` split (response shape only).

Ranking is untouched — these tests pin the present-layer contract: split sizes
per purpose, `more_matches` pagination, one copy of the list in the payload, and
the persisted-row cap that bounds it.
"""

import datetime
import json
import os
import sys
from unittest.mock import MagicMock, patch

from sqlalchemy import create_engine, event, select, update
from sqlalchemy.orm import sessionmaker

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from app.core.time import utcnow
from app.db import (
    Applicant,
    Base,
    Employer,
    Job,
    JobApplication,
    JobRecommendation,
    LLMParsedRecord,
    User,
)
from app.learning.generator import _compute_missing_job_skills
from app.recommendation import presentation as presentation_module
from app.recommendation import service as service_module
from app.recommendation.service import (
    MAX_PERSISTED_RECOMMENDATIONS,
    MORE_MATCHES_DEFAULT_LIMIT,
    MORE_MATCHES_MAX_LIMIT,
    present_top_n,
    split_present,
)
from app.routers import recommendations as reco_router


class MockJob:
    def __init__(self, id):
        self.id = id
        self.title = f"Job {id}"
        self.description = f"Description {id}"
        self.required_skills = [{"name": "Python"}]
        self.location_city = "Bengaluru"
        self.location_state = "Karnataka"
        self.work_type = "on-site"
        self.min_experience_years = 2.0


def make_reranked(n):
    return [
        {
            "job": MockJob(i),
            "breakdown": {"final_score": 0.8, "combined_skill_score": 0.7},
            "score": 90.0 - i,
            "missing_skills": [],
            "gap_signal": 0.0,
            "explanation": f"Explanation {i}",
        }
        for i in range(1, n + 1)
    ]


def mock_db_empty_employers():
    mock_db = MagicMock()
    mock_db.scalars.return_value.all.return_value = []
    return mock_db


LEGACY_ENTRY_KEYS = {
    "id",
    "job_id",
    "title",
    "company",
    "location",
    "work_type",
    "description",
    "min_experience_years",
    "required_skills",
    "match_score",
    "score",
    "match_breakdown",
    "score_breakdown",
    "explanation",
    "recommendation_reason",
}


def test_present_top_n_defaults():
    assert present_top_n("jobs") == 10
    assert present_top_n("skill_gaps") == 10
    assert present_top_n("digest") == 10
    assert present_top_n("browse") == 20


def test_split_sizes_per_purpose():
    shaped = [{"id": i} for i in range(30)]

    jobs = split_present(shaped, "jobs")
    assert len(jobs["recommended"]) == 10
    assert len(jobs["more_matches"]) == 20
    assert jobs["total"] == 30
    assert jobs["more_total"] == 20

    browse = split_present(shaped, "browse")
    assert len(browse["recommended"]) == 20
    assert len(browse["more_matches"]) == 10
    assert browse["total"] == 30

    digest = split_present(shaped, "digest")
    assert len(digest["recommended"]) == 10
    assert len(digest["more_matches"]) == 20

    gaps = split_present(shaped, "skill_gaps")
    assert len(gaps["recommended"]) == 10
    assert len(gaps["more_matches"]) == 20

    # Ranking order is preserved across the split boundary.
    assert [e["id"] for e in jobs["recommended"]] == list(range(10))
    assert [e["id"] for e in jobs["more_matches"]] == list(range(10, 30))


def test_present_serves_the_list_once_without_a_duplicate_key():
    out = service_module._present(1, mock_db_empty_employers(), make_reranked(12), "jobs")

    # The legacy full-list copy is gone; `recommended` + `more_matches` carry every row.
    assert "job_recommendations" not in out
    assert len(out["recommended"]) == 10
    assert len(out["more_matches"]) == 2
    assert out["total"] == 12
    assert out["recommended_count"] == 10
    assert out["more_total"] == 2
    assert out["purpose"] == "jobs"

    for entry in out["recommended"] + out["more_matches"]:
        assert LEGACY_ENTRY_KEYS <= set(entry.keys())
    # Order preserved: scores descend through the split.
    scores = [e["score"] for e in out["recommended"] + out["more_matches"]]
    assert scores == sorted(scores, reverse=True)
    assert [e["job_id"] for e in out["recommended"]] == list(range(1, 11))
    assert [e["job_id"] for e in out["more_matches"]] == [11, 12]


def test_present_more_matches_pagination():
    db = mock_db_empty_employers()

    page = service_module._present(1, db, make_reranked(30), "jobs", more_offset=5, more_limit=5)
    assert [e["job_id"] for e in page["more_matches"]] == [16, 17, 18, 19, 20]
    assert page["more_offset"] == 5
    assert page["more_limit"] == 5
    assert page["more_total"] == 20

    past_end = service_module._present(
        1, db, make_reranked(30), "jobs", more_offset=99, more_limit=10
    )
    assert past_end["more_matches"] == []
    assert past_end["more_total"] == 20

    clamped = service_module._present(
        1, db, make_reranked(30), "jobs", more_offset=-3, more_limit=10**9
    )
    assert clamped["more_offset"] == 0
    assert clamped["more_limit"] == MORE_MATCHES_MAX_LIMIT
    assert len(clamped["more_matches"]) == 20  # rest is smaller than the cap


def test_split_present_pagination_helpers():
    shaped = [{"id": i} for i in range(15)]
    out = split_present(shaped, "jobs", more_offset=2, more_limit=3)
    assert [e["id"] for e in out["more_matches"]] == [12, 13, 14][:3]
    assert out["more_offset"] == 2
    assert out["more_limit"] == 3


def _run_facade(n, purpose="jobs", **kwargs):
    mock_db = mock_db_empty_employers()
    applicant = MagicMock()
    applicant.id = 1
    ranked = [
        (MockJob(i), {"final_score": 0.8, "combined_skill_score": 0.7}, 80.0 - i)
        for i in range(1, n + 1)
    ]
    captured = {}

    def fake_rerank(app, scored, db, purpose="jobs", interview_score=None):
        captured["purpose"] = purpose
        return [
            {
                "job": job,
                "breakdown": dict(bd),
                "score": sc,
                "missing_skills": [],
                "gap_signal": 0.0,
                "explanation": "exp",
            }
            for job, bd, sc in scored
        ]

    with (
        patch.object(
            service_module, "compute_ranked_for_applicant", return_value=(applicant, ranked)
        ),
        patch.object(service_module, "fetch_interview_score", return_value=None),
        patch.object(service_module, "rerank_scored", side_effect=fake_rerank),
        patch.object(
            service_module,
            "attach_explanations",
            side_effect=lambda a, r, db, top_n, lightweight: r,
        ),
        patch.object(service_module, "persist_recommendations", return_value=[]) as persist_mock,
    ):
        result = service_module.get_recommendations(1, mock_db, purpose=purpose, **kwargs)
    return result, captured, persist_mock


def test_facade_presents_the_split_without_the_duplicate_key():
    result, captured, persist_mock = _run_facade(25, purpose="jobs")

    # Persistence stays full (all 25 reranked rows are under the cap).
    assert len(persist_mock.call_args[0][1]) == 25
    # Presentation is split: top 10 crowned, rest paged.
    assert captured["purpose"] == "jobs"
    assert result["total"] == 25
    assert "job_recommendations" not in result
    assert len(result["recommended"]) == 10
    assert len(result["more_matches"]) == min(15, MORE_MATCHES_DEFAULT_LIMIT)
    assert result["more_total"] == 15


def test_facade_caps_what_it_persists_and_presents():
    over_cap = MAX_PERSISTED_RECOMMENDATIONS + 25
    result, _, persist_mock = _run_facade(over_cap, purpose="jobs")

    # Nothing beyond the cap is stored or served; the top slice is kept in rank order.
    assert len(persist_mock.call_args[0][1]) == MAX_PERSISTED_RECOMMENDATIONS
    assert result["total"] == MAX_PERSISTED_RECOMMENDATIONS
    assert result["recommended"][0]["job_id"] == 1
    assert result["more_total"] == MAX_PERSISTED_RECOMMENDATIONS - 10


def test_facade_empty_result_keeps_the_response_shape():
    mock_db = MagicMock()
    with patch.object(service_module, "compute_ranked_for_applicant", return_value=(None, [])):
        out = service_module.get_recommendations(1, mock_db, purpose="skill_gaps")

    assert out["recommended"] == []
    assert out["more_matches"] == []
    assert out["total"] == 0
    assert out["purpose"] == "skill_gaps"
    assert "job_recommendations" not in out


def test_facade_browse_purpose_widens_top_slice_without_rerank_change():
    result, captured, _ = _run_facade(25, purpose="browse")

    # Same rerank weights as jobs (ranking logic untouched).
    assert captured["purpose"] == "jobs"
    assert len(result["recommended"]) == 20
    assert result["more_total"] == 5
    assert result["purpose"] == "browse"


def test_facade_rejects_unknown_purpose():
    mock_db = MagicMock()
    try:
        service_module.get_recommendations(1, mock_db, purpose="nope")
    except ValueError:
        return
    raise AssertionError("expected ValueError for unknown purpose")


# ── GET route: one copy of the list, bounded by the persisted cap ──────────────

_DESCRIPTION = (
    "We are hiring a backend engineer to build and operate the services behind our "
    "recommendation platform. You will own APIs, data models and tests, work with "
    "product and design, and keep the platform fast and reliable. "
)


def _seed_route_db(rows: int):
    """In-memory DB with `rows` persisted recommendations for one student."""
    engine = create_engine("sqlite:///:memory:", connect_args={"check_same_thread": False})
    Base.metadata.create_all(bind=engine)
    db = sessionmaker(bind=engine)()
    db.add(
        User(
            id=1,
            email="owner@example.com",
            password_hash="x",
            role="student",
            name="Owner",
            is_active=True,
            is_verified=True,
        )
    )
    db.flush()
    applicant = Applicant(
        user_id=1,
        applicant_id="app_" + "a" * 32,
        display_name="Owner",
        location_city="Pune",
        location_state="MH",
    )
    db.add(applicant)
    db.flush()
    employer = Employer(company_name="Acme Corp")
    db.add(employer)
    db.flush()

    jobs = []
    for i in range(rows):
        job = Job(
            employer_id=employer.id,
            title=f"Backend Engineer {i + 1}",
            description=_DESCRIPTION,
            required_skills=[{"name": "Python"}, {"name": "SQL"}],
            location_city="Pune",
            location_state="MH",
            work_type="remote",
            min_experience_years=1.0,
            status="approved",
            expires_at=utcnow() + datetime.timedelta(days=30),
        )
        db.add(job)
        db.flush()
        db.add(
            JobRecommendation(
                applicant_id=applicant.id,
                job_id=job.id,
                score=95.0 - i,
                score_breakdown={"final_score": 0.9},
                explanation="Strong skill overlap for this role.",
                computed_at=utcnow(),
                engine_version="v2",
            )
        )
        jobs.append(job)
    db.commit()
    return db, applicant, db.scalars(select(User).where(User.id == 1)).one(), jobs


def _get_route(db, applicant, user, **kwargs) -> dict:
    return reco_router.get_applicant_recommendations(
        str(applicant.id), db=db, current_user=user, **kwargs
    )


def test_route_response_has_the_split_and_no_duplicate_full_list():
    db, applicant, user, _ = _seed_route_db(3)
    payload = _get_route(db, applicant, user)

    # Contract: the old key is gone, the split shape is present.
    assert "job_recommendations" not in payload
    for key in (
        "recommended",
        "more_matches",
        "total",
        "recommended_count",
        "more_total",
        "more_offset",
        "more_limit",
        "purpose",
    ):
        assert key in payload, key
    assert payload["total"] == 3
    assert payload["recommended_count"] == 3
    assert len(payload["recommended"] + payload["more_matches"]) == 3


def test_route_entry_has_the_exact_public_key_set():
    """One served entry exposes every field the UI reads, and nothing else."""
    db, applicant, user, _ = _seed_route_db(1)
    entry = _get_route(db, applicant, user)["recommended"][0]

    assert set(entry) == {
        "id",
        "job",
        "match_score",
        "score",
        "match_factors",
        "experience_met",
        "academic_met",
        "matched_skills",
        "partial_skills",
        "missing_skills",
        "explanation",
        "explain",
        "status",
        "application_status",
        "is_fallback",
        "fallback_source",
        "is_saved",
    }
    assert "scoring_breakdown" not in entry
    for key in (
        "explain",
        "match_factors",
        "experience_met",
        "academic_met",
        "matched_skills",
        "partial_skills",
        "is_fallback",
        "fallback_source",
        "status",
        "application_status",
    ):
        assert key in entry, key


def test_route_omits_internal_ml_keys_and_returns_plain_match_factors():
    """GET /api/recommendations maps raw score_breakdown to curated match_factors."""
    db, applicant, user, jobs = _seed_route_db(1)
    rec = db.scalars(
        select(JobRecommendation).where(JobRecommendation.applicant_id == applicant.id)
    ).one()
    rec.score_breakdown = {
        "tfidf_score": 0.72,
        "semantic_skill_score": 0.88,
        "combined_skill_score": 0.82,
        "doc_similarity": 0.79,
        "semantic_understanding": 0.805,
        "location_score": 1.0,
        "experience_fit": 0.9,
        "academic_score": 1.0,
        "interview_score": None,
        "interview_boost": 0.0,
        "base_score": 0.88,
        "opportunity_multiplier": 1.0,
        "personalization_multiplier": 1.05,
        "final_score": 0.92,
        "embedding_fallback": False,
        "embedding_fallback_reason": "timeout_fallback",
        "explanation_attempts": 1,
        "skills_breakdown": {
            "matched_skills": ["Python", "SQL"],
            "partial_matches": ["FastAPI"],
        },
    }
    jobs[0].min_cgpa = 6.8
    jobs[0].min_experience_years = 3.0
    db.commit()

    payload = _get_route(db, applicant, user)
    serialized = json.dumps(payload)
    for forbidden_key in (
        "tfidf_score",
        "doc_similarity",
        "semantic_understanding",
        "embedding_fallback_reason",
        "explanation_attempts",
        "scoring_breakdown",
    ):
        assert forbidden_key not in serialized

    entry = payload["recommended"][0]
    assert entry["experience_met"] is True
    assert entry["academic_met"] is True
    assert entry["matched_skills"] == ["Python", "SQL"]
    assert entry["partial_skills"] == ["FastAPI"]

    factors = entry["match_factors"]
    assert [f["label"] for f in factors] == [
        "Skills Match",
        "Location Fit",
        "Experience Fit",
        "Academic Fit",
    ]
    assert factors[0]["score"] == 82
    assert factors[0]["tier"] == "Strong"
    assert "Python and SQL" in factors[0]["reason"]
    assert factors[1]["score"] == 100
    assert factors[1]["tier"] == "Exact"
    assert "Remote" in factors[1]["reason"]
    assert factors[2]["score"] == 90
    assert factors[2]["tier"] == "Strong"
    assert "3+ years" in factors[2]["reason"]
    assert factors[3]["score"] == 100
    assert factors[3]["tier"] == "Met"
    assert "CGPA 6.8+" in factors[3]["reason"]


def test_present_match_details_includes_mock_interview_only_when_completed():
    base_breakdown = {
        "combined_skill_score": 0.75,
        "location_score": 0.8,
        "experience_fit": 0.4,
        "academic_score": 0.5,
        "interview_score": None,
    }
    without_interview = presentation_module.present_match_details(base_breakdown, job=MockJob(1))
    assert [f["label"] for f in without_interview["match_factors"]] == [
        "Skills Match",
        "Location Fit",
        "Experience Fit",
        "Academic Fit",
    ]
    assert without_interview["experience_met"] is False
    assert without_interview["academic_met"] is True

    with_interview = presentation_module.present_match_details(
        {**base_breakdown, "interview_score": 0.86}, job=MockJob(1)
    )
    assert [f["label"] for f in with_interview["match_factors"]] == [
        "Skills Match",
        "Location Fit",
        "Experience Fit",
        "Academic Fit",
        "Mock Interview",
    ]
    assert with_interview["match_factors"][-1]["score"] == 86
    assert with_interview["match_factors"][-1]["tier"] == "Strong"


def test_route_payload_for_fifty_rows_is_materially_smaller():
    db, applicant, user, _ = _seed_route_db(50)
    payload = _get_route(db, applicant, user)

    # Every row is still reachable through the split.
    served = payload["recommended"] + payload["more_matches"]
    assert len(served) == 50

    as_served = len(json.dumps(payload, default=str))
    # What the old response added: the same list again under `job_recommendations`.
    with_duplicate = len(json.dumps({**payload, "job_recommendations": served}, default=str))
    assert as_served <= 0.6 * with_duplicate, (as_served, with_duplicate)


def test_route_returns_at_most_the_persisted_cap():
    rows = MAX_PERSISTED_RECOMMENDATIONS + 30
    db, applicant, user, jobs = _seed_route_db(rows)
    payload = _get_route(db, applicant, user, purpose="browse")

    # The read query is bounded: total reports what was loaded, never the table size.
    assert payload["total"] == MAX_PERSISTED_RECOMMENDATIONS
    assert payload["recommended_count"] == 20
    assert payload["more_total"] == MAX_PERSISTED_RECOMMENDATIONS - 20
    # One page of the remainder, unchanged paging size.
    assert len(payload["more_matches"]) == MORE_MATCHES_DEFAULT_LIMIT
    assert payload["more_offset"] + len(payload["more_matches"]) <= payload["more_total"]
    # Highest scores survive; the tail beyond the cap is not served.
    served_ids = {e["job"]["id"] for e in payload["recommended"] + payload["more_matches"]}
    assert jobs[0].id in served_ids
    assert jobs[-1].id not in served_ids
    # Paging semantics are unchanged: an offset past the remainder is empty.
    past_end = _get_route(
        db,
        applicant,
        user,
        purpose="browse",
        more_offset=MAX_PERSISTED_RECOMMENDATIONS,
        more_limit=10,
    )
    assert past_end["more_matches"] == []
    assert past_end["more_total"] == MAX_PERSISTED_RECOMMENDATIONS - 20


def test_route_hides_rejected_and_expired_jobs():
    """H6b: the GET read applies the same active-job predicate as search."""
    db, applicant, user, jobs = _seed_route_db(3)
    jobs[1].status = "rejected"
    jobs[2].expires_at = utcnow() - datetime.timedelta(days=1)
    db.commit()
    db.expire_all()

    payload = _get_route(db, applicant, user)
    served = {entry["job"]["id"] for entry in payload["recommended"] + payload["more_matches"]}
    assert served == {jobs[0].id}
    assert payload["total"] == 1


def test_facade_browse_does_not_persist_or_reset_the_cooldown():
    """L: browse shares jobs' rerank weights but must stay a read."""
    result, captured, persist_mock = _run_facade(12, purpose="browse")
    assert captured["purpose"] == "jobs"  # same rerank weights as jobs
    assert persist_mock.call_count == 0  # but no row rewrite / cooldown reset
    assert result["purpose"] == "browse"
    assert result["total"] == 12


def _trace_route_sql(db, applicant, user, **kwargs):
    """Run GET /api/recommendations and capture executed SQL and row counts."""
    engine = db.get_bind()
    rec_queries = []
    app_queries = []

    def before_cursor_execute(conn, cursor, statement, parameters, context, executemany):
        stmt_lower = statement.lower()
        if (
            "from job_recommendations" in stmt_lower
            and "join jobs" in stmt_lower
            and "count(" not in stmt_lower
        ):
            rec_queries.append((statement, parameters))
        elif "from job_applications" in stmt_lower:
            app_queries.append((statement, parameters))

    event.listen(engine, "before_cursor_execute", before_cursor_execute)
    try:
        db.expire_all()
        payload = _get_route(db, applicant, user, **kwargs)
    finally:
        event.remove(engine, "before_cursor_execute", before_cursor_execute)

    rows_loaded = 0
    with engine.connect() as conn:
        for stmt, params in rec_queries:
            rows_loaded += len(conn.exec_driver_sql(stmt, params).fetchall())

    return payload, rec_queries, app_queries, rows_loaded


def test_route_more_limit_zero_materializes_only_top_slice():
    db, applicant, user, _ = _seed_route_db(100)
    payload, rec_queries, _, rows_loaded = _trace_route_sql(db, applicant, user, more_limit=0)

    assert len(rec_queries) == 1
    assert rows_loaded == 10
    assert len(payload["recommended"]) == 10
    assert payload["recommended_count"] == 10
    assert payload["more_matches"] == []
    assert payload["total"] == 100
    assert payload["more_total"] == 90
    assert payload["more_limit"] == 0


def test_route_include_recommended_false_fetches_only_more_matches_window():
    db, applicant, user, jobs = _seed_route_db(100)
    payload, rec_queries, _, rows_loaded = _trace_route_sql(
        db,
        applicant,
        user,
        purpose="browse",
        more_offset=50,
        include_recommended=False,
    )

    assert len(rec_queries) == 1
    assert rows_loaded == 30
    assert payload["recommended"] == []
    assert payload["recommended_count"] == 0
    assert payload["total"] == 100
    assert payload["more_total"] == 80
    assert payload["more_offset"] == 50
    assert len(payload["more_matches"]) == 30
    # Offset 50 after top 20 starts at index 70 (0-based) through 99.
    assert [e["job"]["id"] for e in payload["more_matches"]] == [j.id for j in jobs[70:100]]


def test_route_contiguous_initial_load_uses_single_row_query():
    db, applicant, user, _ = _seed_route_db(100)
    payload, rec_queries, _, rows_loaded = _trace_route_sql(db, applicant, user, purpose="browse")

    assert len(rec_queries) == 1
    assert rows_loaded == 70
    assert len(payload["recommended"]) == 20
    assert len(payload["more_matches"]) == 50
    assert payload["total"] == 100
    assert payload["more_total"] == 80


def test_route_empty_slice_skips_row_and_application_queries():
    db, applicant, user, _ = _seed_route_db(25)
    payload, rec_queries, app_queries, rows_loaded = _trace_route_sql(
        db,
        applicant,
        user,
        more_offset=50,
        more_limit=10,
        include_recommended=False,
    )

    assert rec_queries == []
    assert app_queries == []
    assert rows_loaded == 0
    assert payload["recommended"] == []
    assert payload["more_matches"] == []
    assert payload["total"] == 25
    assert payload["more_total"] == 15


def test_route_projects_job_application_columns_for_fetched_jobs_only():
    db, applicant, user, jobs = _seed_route_db(20)
    db.add(
        JobApplication(
            applicant_id=applicant.id,
            job_id=jobs[0].id,
            status="applied",
            cover_letter="Long cover letter text",
            employer_notes="Private notes",
        )
    )
    db.add(
        JobApplication(
            applicant_id=applicant.id,
            job_id=jobs[15].id,
            status="interviewing",
            cover_letter="Another cover letter",
            employer_notes="More private notes",
        )
    )
    db.commit()

    payload, _, app_queries, _ = _trace_route_sql(db, applicant, user, more_limit=0)
    assert len(app_queries) == 1
    stmt_lower = app_queries[0][0].lower()
    assert "job_applications.job_id" in stmt_lower
    assert "job_applications.status" in stmt_lower
    assert "cover_letter" not in stmt_lower
    assert "employer_notes" not in stmt_lower
    assert payload["recommended"][0]["application_status"] == "applied"
    assert payload["recommended"][1]["application_status"] is None


def test_route_tied_scores_paginate_deterministically():
    db, applicant, user, jobs = _seed_route_db(30)
    # Give all rows identical scores so tie-breaking by JobRecommendation.id is exercised.
    db.execute(
        update(JobRecommendation)
        .where(JobRecommendation.applicant_id == applicant.id)
        .values({JobRecommendation.score: 80.0})
    )
    db.commit()

    page1 = _get_route(db, applicant, user, purpose="jobs", more_offset=0, more_limit=10)
    page2 = _get_route(
        db,
        applicant,
        user,
        purpose="jobs",
        more_offset=10,
        more_limit=10,
        include_recommended=False,
    )
    all_ids = [
        e["job"]["id"] for e in page1["recommended"] + page1["more_matches"] + page2["more_matches"]
    ]
    assert len(all_ids) == 30
    assert len(set(all_ids)) == 30
    assert all_ids == [j.id for j in jobs]


def test_route_serializes_job_timestamps_as_iso():
    db, applicant, user, jobs = _seed_route_db(22)
    created_top = datetime.datetime(2026, 4, 10, 9, 30, 0)
    expires_top = utcnow() + datetime.timedelta(days=30)
    created_more = datetime.datetime(2026, 4, 15, 14, 45, 0)

    jobs[0].created_at = created_top
    jobs[0].expires_at = expires_top
    jobs[20].created_at = created_more
    jobs[20].expires_at = None
    db.commit()
    db.expire_all()

    payload = _get_route(db, applicant, user, purpose="browse")
    rec_by_job_id = {
        entry["job"]["id"]: entry["job"]
        for entry in payload["recommended"] + payload["more_matches"]
    }

    assert rec_by_job_id[jobs[0].id]["created_at"] == created_top.isoformat()
    assert rec_by_job_id[jobs[0].id]["expires_at"] == expires_top.isoformat()
    assert rec_by_job_id[jobs[20].id]["created_at"] == created_more.isoformat()
    assert rec_by_job_id[jobs[20].id]["expires_at"] is None


def test_route_serializes_missing_skills_matching_generator_rules():
    """GET /api/recommendations exposes missing_skills matching _compute_missing_job_skills."""
    db, applicant, user, jobs = _seed_route_db(3)
    jobs[0].required_skills = [
        {"name": "Python"},
        {"name": "System Design"},
        "Docker",
        {"name": "docker"},
        {"name": "Kubernetes"},
        "Redis",
        "Kafka",
        "Go",
    ]
    jobs[1].required_skills = [{"name": "Python"}, {"name": "React"}]
    jobs[2].required_skills = [{"name": "PostgreSQL"}, {"name": "Airflow"}]
    db.add(
        LLMParsedRecord(
            applicant_id=applicant.id,
            raw_llm_output={},
            normalized={
                "skills": [
                    {"name": "Python 3"},
                    {"name": "React.js"},
                    {"name": "SQL"},
                ]
            },
        )
    )
    db.commit()
    db.expire_all()

    payload = _get_route(db, applicant, user, purpose="browse")
    entries = {
        entry["job"]["id"]: entry for entry in payload["recommended"] + payload["more_matches"]
    }

    # Word-boundary match excludes Python ("Python 3"), deduplicates Docker, and caps at 5.
    assert entries[jobs[0].id]["missing_skills"] == [
        "System Design",
        "Docker",
        "Kubernetes",
        "Redis",
        "Kafka",
    ]
    # All required skills matched -> empty missing_skills list.
    assert entries[jobs[1].id]["missing_skills"] == []
    # Partial word ("SQL") must NOT falsely match "PostgreSQL" via word boundaries.
    assert entries[jobs[2].id]["missing_skills"] == ["PostgreSQL", "Airflow"]

    # Parity with generator._compute_missing_job_skills across all seeded jobs.
    db.refresh(applicant)
    for job in jobs:
        assert entries[job.id]["missing_skills"] == _compute_missing_job_skills(job, applicant)


def test_route_missing_skills_without_parsed_record_returns_required_skills_up_to_five():
    db, applicant, user, jobs = _seed_route_db(1)
    jobs[0].required_skills = ["Python", "SQL", "Docker", "Kubernetes", "Redis", "Kafka"]
    db.commit()
    db.expire_all()

    payload = _get_route(db, applicant, user, purpose="browse")
    assert payload["recommended"][0]["missing_skills"] == [
        "Python",
        "SQL",
        "Docker",
        "Kubernetes",
        "Redis",
    ]
