"""The recommendation pipeline executed against real SQL, end to end.

Every other recommendation suite either hands the pipeline a ``MagicMock``
session or patches ``compute_ranked_for_applicant`` / ``persist_recommendations``
out. That leaves a typo'd column, a broken ``joinedload`` or a losing visibility
filter green, because nothing ever compiles a query.

This suite calls ``service.get_recommendations`` on an in-memory SQLite database
seeded through the ORM, so retrieval, ranking, reranking and persistence all
issue real SQL. Only the non-SQL seams are patched, each named below:

  * ``Embedder.embed`` — deterministic 384-dim vectors instead of loading the
    ONNX MiniLM model (no download, no ONNX session, no network).
  * ``reranking.generate_explanation`` — fixed offline text, so no provider
    adapter is consulted. Every entry outside the top 5 gets the deterministic
    sentence from the pipeline itself.

Nothing in the retrieve -> rank -> rerank -> persist path is patched.
"""

import datetime
import hashlib
import os
import sys
from contextlib import contextmanager

import pytest
from sqlalchemy import create_engine, event, func, select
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
)
from app.db.base import LOCAL_EMBEDDING_DIM
from app.recommendation import ranking as ranking_module
from app.recommendation import reranking as reranking_module
from app.recommendation import retrieval as retrieval_module
from app.recommendation import service as service_module
from app.recommendation.embedder import Embedder
from app.recommendation.scorers.temporal_scorer import TemporalScorer
from app.recommendation.scoring import display_score

OFFLINE_EXPLANATION = "Offline match from the real database."


@pytest.fixture(name="db")
def fixture_db():
    """A private in-memory database; never the process-wide pytest stub."""
    engine = create_engine("sqlite:///:memory:", connect_args={"check_same_thread": False})
    Base.metadata.create_all(bind=engine)
    session = sessionmaker(bind=engine)()
    try:
        yield session
    finally:
        session.close()
        Base.metadata.drop_all(bind=engine)


def _seed(db):
    """One employer, one parsed applicant, three approved + unexpired jobs."""
    employer = Employer(company_name="Real DB Co")
    db.add(employer)
    db.flush()

    applicant = Applicant(
        applicant_id="app_real_db",
        display_name="Real DB Candidate",
        location_city="Pune",
        location_state="Maharashtra",
    )
    db.add(applicant)
    db.flush()

    db.add(
        LLMParsedRecord(
            applicant_id=applicant.id,
            raw_llm_output={},
            normalized={
                "personal": {"name": "Real DB Candidate", "location": "Pune, Maharashtra"},
                "skills": [{"name": "Python"}, {"name": "Django"}, {"name": "React"}],
                "experience": [
                    {
                        "company": "Acme",
                        "title": "Backend Intern",
                        "start_date": "Jan 2023",
                        "end_date": "Jan 2025",
                    }
                ],
                "education": [
                    {
                        "degree": "B.Tech",
                        "field": "Computer Science",
                        "institution": "IIT",
                        "cgpa": "8.5",
                    }
                ],
            },
        )
    )

    specs = (
        ("Backend Engineer", "Python Django REST APIs", ("Python", "Django")),
        ("Frontend Engineer", "React hooks and components", ("React", "JavaScript")),
        ("Data Engineer", "SQL pipelines and warehouses", ("SQL", "PostgreSQL")),
    )
    jobs = [
        Job(
            employer_id=employer.id,
            title=title,
            description=description,
            required_skills=[{"name": name} for name in skills],
            work_type="remote",
            min_experience_years=0.0,
            status="approved",
            expires_at=utcnow() + datetime.timedelta(days=30),
        )
        for title, description, skills in specs
    ]
    db.add_all(jobs)
    db.commit()
    return applicant, jobs


def _fake_embed(self, text, instruction=None):
    """Deterministic 384-dim vector from the text, so ONNX is never loaded."""
    digest = hashlib.sha256(f"{instruction or ''}:{text}".encode()).digest()
    return [digest[i % len(digest)] / 255.0 - 0.5 for i in range(LOCAL_EMBEDDING_DIM)]


def _offline_explanation(*args, **kwargs):
    return OFFLINE_EXPLANATION, "offline_fallback"


def _offline_explanations_batch(applicant, items, db=None):
    return {job.id: (OFFLINE_EXPLANATION, "offline_fallback") for job, _ in items}


def _offline_combined_match(*args, **kwargs):
    return {
        "explanation": OFFLINE_EXPLANATION,
        "explanation_source": "offline_fallback",
        "employer_reasons": "r",
        "employer_gaps": "g",
        "employer_analysis_source": "offline_fallback",
    }


def test_pipeline_runs_against_real_sql(db, monkeypatch):
    applicant, jobs = _seed(db)
    expected_ids = {job.id for job in jobs}

    # The TF-IDF corpus is module-global; drop whatever another suite built.
    monkeypatch.setattr(retrieval_module, "_tfidf_scorer_cache", None)
    monkeypatch.setattr(retrieval_module, "_tfidf_scorer_jobs_hash", None)
    monkeypatch.setattr(Embedder, "embed", _fake_embed)
    monkeypatch.setattr(reranking_module, "generate_explanation", _offline_explanation)
    monkeypatch.setattr(
        reranking_module, "generate_explanations_batch", _offline_explanations_batch
    )

    result = service_module.get_recommendations(applicant.id, db, purpose="jobs")

    recommended = result["recommended"]
    assert "job_recommendations" not in result
    assert result.get("total") == 3, f"expected three ranked jobs, got {result!r}"
    assert len(recommended) == 3
    assert result["more_total"] == 0
    assert {entry["job_id"] for entry in recommended} == expected_ids
    assert {entry["id"] for entry in recommended} == expected_ids

    # The employer join is real, not a MagicMock attribute.
    assert {entry["company"] for entry in recommended} == {"Real DB Co"}
    # Required skills round-trip from the JSON columns through ranking to the response.
    assert {skill["name"] for entry in recommended for skill in entry["required_skills"]} == {
        "Python",
        "Django",
        "React",
        "JavaScript",
        "SQL",
        "PostgreSQL",
    }
    for entry in recommended:
        assert entry["match_breakdown"]
        assert entry["explanation"] == OFFLINE_EXPLANATION

    persisted = db.scalars(
        select(JobRecommendation).where(JobRecommendation.applicant_id == applicant.id)
    ).all()
    assert {row.job_id for row in persisted} == expected_ids
    assert len(persisted) == 3
    assert all(row.engine_version == "v2" for row in persisted)
    assert all(row.score_breakdown for row in persisted)


def test_on_demand_single_job_writer_does_not_reset_the_cooldown(db, monkeypatch):
    """The on-demand per-job writer adds a row without touching the 24-hour clock or scale.

    ``ensure_applicant_job_recommendation`` is the explicit single-job scoring helper
    (the apply route no longer calls it). It used to stamp ``computed_at=utcnow()`` on
    the new row, so scoring a job that was not in the persisted set started a paid
    cooldown for the whole applicant, and it stored the raw 0-100 score next to the
    calibrated rows.
    """
    applicant, jobs = _seed(db)
    # A previous full run at a fixed T0.
    t0 = utcnow() - datetime.timedelta(hours=3)
    db.add(
        JobRecommendation(
            applicant_id=applicant.id,
            job_id=jobs[0].id,
            score=70.0,
            computed_at=t0,
            engine_version="v2",
        )
    )
    db.commit()

    monkeypatch.setattr(Embedder, "embed", _fake_embed)
    monkeypatch.setattr(retrieval_module, "_tfidf_scorer_cache", None)
    monkeypatch.setattr(retrieval_module, "_tfidf_scorer_jobs_hash", None)
    monkeypatch.setattr(
        ranking_module, "generate_combined_match_explanations", _offline_combined_match
    )

    rec = ranking_module.ensure_applicant_job_recommendation(applicant.id, jobs[1].id, db)
    assert rec is not None
    db.refresh(rec)

    assert rec.computed_at is None, "a one-job precompute must not start the cooldown"
    cooldown_clock = db.scalar(
        select(func.max(JobRecommendation.computed_at)).where(
            JobRecommendation.applicant_id == applicant.id
        )
    )
    assert cooldown_clock == t0

    assert rec.score == display_score(rec.score_breakdown["final_score"])
    assert 0.0 < rec.score <= 100.0


@contextmanager
def _capture_sql(engine):
    """Record every SQL statement executed on ``engine``."""
    statements = []

    def _before_cursor_execute(conn, cursor, statement, parameters, context, executemany):
        statements.append(statement)

    event.listen(engine, "before_cursor_execute", _before_cursor_execute)
    try:
        yield statements
    finally:
        event.remove(engine, "before_cursor_execute", _before_cursor_execute)


def _assert_single_grouped_count_on_job_applications(statements):
    """Verify job_applications is never joined or row-selected, only grouped COUNTed once."""
    app_queries = [stmt for stmt in statements if "job_applications" in stmt.lower()]
    assert len(app_queries) == 1, (
        f"Expected exactly 1 grouped COUNT query on job_applications, "
        f"got {len(app_queries)}: {app_queries!r}"
    )
    sql_lower = app_queries[0].lower()
    assert "join" not in sql_lower, f"Unexpected JOIN on job_applications: {app_queries[0]}"
    assert "select *" not in sql_lower, f"Unexpected SELECT * on job_applications: {app_queries[0]}"
    assert "cover_letter" not in sql_lower, f"Loaded cover_letter text column: {app_queries[0]}"
    assert "employer_notes" not in sql_lower, f"Loaded employer_notes text column: {app_queries[0]}"
    assert "count(" in sql_lower and "group by" in sql_lower, (
        f"Expected grouped COUNT query on job_applications, got: {app_queries[0]}"
    )


def _seed_applications(db, job, count, prefix):
    """Insert ``count`` distinct applicants and applications for ``job``."""
    applicants = [
        Applicant(
            applicant_id=f"{prefix}_{i}",
            display_name=f"Applicant {prefix} {i}",
        )
        for i in range(count)
    ]
    db.add_all(applicants)
    db.flush()
    db.add_all(
        [
            JobApplication(
                applicant_id=app.id,
                job_id=job.id,
                cover_letter="Long cover letter text " * 20,
                employer_notes="Internal recruiter notes " * 10,
            )
            for app in applicants
        ]
    )
    db.commit()


def test_fetch_application_counts_empty_issues_no_sql(db):
    """Passing an empty job_ids sequence returns {} without querying the DB."""
    with _capture_sql(db.get_bind()) as statements:
        assert ranking_module.fetch_application_counts(db, []) == {}
    assert statements == []


def test_get_recommendations_batch_fetches_application_counts(db, monkeypatch):
    """get_recommendations never joins job_applications, issues one grouped COUNT, and matches baseline scores."""
    applicant, jobs = _seed(db)

    # Configure distinct demand regimes: >20 apps (+0.05), 0 apps & >45d (-0.10), 5 apps (0.0)
    jobs[0].created_at = utcnow() - datetime.timedelta(days=10)
    jobs[1].created_at = utcnow() - datetime.timedelta(days=50)
    jobs[2].created_at = utcnow() - datetime.timedelta(days=10)
    db.commit()

    _seed_applications(db, jobs[0], 21, "high")
    _seed_applications(db, jobs[2], 5, "mid")

    scorer = TemporalScorer()
    expected_multipliers = {
        jobs[0].id: round(scorer.opportunity_multiplier(jobs[0]), 3),
        jobs[1].id: round(scorer.opportunity_multiplier(jobs[1]), 3),
        jobs[2].id: round(scorer.opportunity_multiplier(jobs[2]), 3),
    }
    # Sanity check: the three regimes actually produce distinct multipliers.
    assert (
        expected_multipliers[jobs[0].id]
        > expected_multipliers[jobs[2].id]
        > expected_multipliers[jobs[1].id]
    )

    # Expire ORM state so any accidental lazy load of Job.applications would emit SQL.
    db.expire_all()

    monkeypatch.setattr(retrieval_module, "_tfidf_scorer_cache", None)
    monkeypatch.setattr(retrieval_module, "_tfidf_scorer_jobs_hash", None)
    monkeypatch.setattr(Embedder, "embed", _fake_embed)
    monkeypatch.setattr(reranking_module, "generate_explanation", _offline_explanation)
    monkeypatch.setattr(
        reranking_module, "generate_explanations_batch", _offline_explanations_batch
    )

    with _capture_sql(db.get_bind()) as statements:
        result = service_module.get_recommendations(applicant.id, db, purpose="jobs")

    _assert_single_grouped_count_on_job_applications(statements)

    by_job_id = {entry["job_id"]: entry for entry in result["recommended"]}
    assert set(by_job_id) == {j.id for j in jobs}
    for job_id, expected_mult in expected_multipliers.items():
        assert by_job_id[job_id]["match_breakdown"]["opportunity_multiplier"] == pytest.approx(
            expected_mult, abs=1e-3
        )


def test_ensure_applicant_job_recommendation_batch_fetches_count(db, monkeypatch):
    """ensure_applicant_job_recommendation never lazy-loads job.applications and matches baseline score."""
    applicant, jobs = _seed(db)
    target_job = jobs[0]
    target_job.created_at = utcnow() - datetime.timedelta(days=10)
    db.commit()
    _seed_applications(db, target_job, 21, "apply_high")

    expected_mult = round(TemporalScorer().opportunity_multiplier(target_job), 3)
    db.expire_all()

    monkeypatch.setattr(Embedder, "embed", _fake_embed)
    monkeypatch.setattr(retrieval_module, "_tfidf_scorer_cache", None)
    monkeypatch.setattr(retrieval_module, "_tfidf_scorer_jobs_hash", None)
    monkeypatch.setattr(
        ranking_module, "generate_combined_match_explanations", _offline_combined_match
    )

    with _capture_sql(db.get_bind()) as statements:
        rec = ranking_module.ensure_applicant_job_recommendation(applicant.id, target_job.id, db)

    _assert_single_grouped_count_on_job_applications(statements)
    assert rec is not None
    assert rec.score_breakdown["opportunity_multiplier"] == pytest.approx(expected_mult, abs=1e-3)


def test_ensure_applicant_job_recommendation_warm_cache_queries_only_id_and_updated_at(
    db, monkeypatch
):
    """Warm TF-IDF cache checks freshness using only (Job.id, Job.updated_at)."""
    applicant, jobs = _seed(db)
    target_job = jobs[0]

    monkeypatch.setattr(Embedder, "embed", _fake_embed)
    monkeypatch.setattr(retrieval_module, "_tfidf_scorer_cache", None)
    monkeypatch.setattr(retrieval_module, "_tfidf_scorer_jobs_hash", None)
    monkeypatch.setattr(
        ranking_module, "generate_combined_match_explanations", _offline_combined_match
    )

    # Cold call builds the TF-IDF corpus using only the 5 corpus columns.
    with _capture_sql(db.get_bind()) as cold_statements:
        retrieval_module.get_tfidf_scorer(db)

    cold_jobs_selects = [
        s for s in cold_statements if s.lstrip().upper().startswith("SELECT") and "FROM jobs" in s
    ]
    assert len(cold_jobs_selects) == 2
    assert "jobs.id, jobs.updated_at" in cold_jobs_selects[0]
    assert "jobs.description" not in cold_jobs_selects[0]
    for col in (
        "jobs.id",
        "jobs.title",
        "jobs.description",
        "jobs.required_skills",
        "jobs.optional_skills",
    ):
        assert col in cold_jobs_selects[1]
    assert "jobs.employer_id" not in cold_jobs_selects[1]
    assert "jobs.rejection_reason" not in cold_jobs_selects[1]

    db.expire_all()

    # Warm call must only query (Job.id, Job.updated_at) for active jobs.
    with _capture_sql(db.get_bind()) as warm_statements:
        rec = ranking_module.ensure_applicant_job_recommendation(applicant.id, target_job.id, db)

    assert rec is not None
    active_job_scans = [
        s
        for s in warm_statements
        if s.lstrip().upper().startswith("SELECT") and "FROM jobs" in s and "jobs.id = ?" not in s
    ]
    assert len(active_job_scans) == 1, f"expected 1 freshness scan, got: {active_job_scans}"
    assert "jobs.id, jobs.updated_at" in active_job_scans[0]
    assert "jobs.description" not in active_job_scans[0]
    assert "jobs.title" not in active_job_scans[0]


def test_ensure_applicant_job_recommendation_releases_transaction_during_llm_call(db, monkeypatch):
    """No DB transaction is open while generate_combined_match_explanations executes."""
    applicant, jobs = _seed(db)
    target_job = jobs[0]
    second_job = jobs[1]

    # Pre-seed an existing recommendation without employer_reasons to test the update path too.
    t0 = utcnow() - datetime.timedelta(hours=4)
    db.add(
        JobRecommendation(
            applicant_id=applicant.id,
            job_id=second_job.id,
            score=75.0,
            computed_at=t0,
            engine_version="v2",
        )
    )
    db.commit()

    monkeypatch.setattr(Embedder, "embed", _fake_embed)
    monkeypatch.setattr(retrieval_module, "_tfidf_scorer_cache", None)
    monkeypatch.setattr(retrieval_module, "_tfidf_scorer_jobs_hash", None)

    in_tx_observations: list[bool] = []

    def _checking_combined_match(applicant_arg, job_arg, breakdown, db=None):
        in_tx_observations.append(db_session.in_transaction())
        assert db is None, "LLM explanation helper must not receive an active session"
        return _offline_combined_match(applicant_arg, job_arg, breakdown, db=None)

    db_session = db
    monkeypatch.setattr(
        ranking_module, "generate_combined_match_explanations", _checking_combined_match
    )

    # 1. Insert path (ad-hoc row keeps computed_at=None)
    rec_new = ranking_module.ensure_applicant_job_recommendation(applicant.id, target_job.id, db)
    assert rec_new is not None
    assert rec_new.computed_at is None
    assert rec_new.explain and "employer_reasons" in rec_new.explain

    # 2. Update path (preserves existing computed_at)
    rec_updated = ranking_module.ensure_applicant_job_recommendation(
        applicant.id, second_job.id, db
    )
    assert rec_updated is not None
    assert rec_updated.computed_at == t0
    assert rec_updated.explain and "employer_reasons" in rec_updated.explain

    assert in_tx_observations == [False, False], (
        f"Expected db.in_transaction() to be False during LLM calls, got {in_tx_observations}"
    )
