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

import pytest
from sqlalchemy import create_engine, func
from sqlalchemy.orm import sessionmaker

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from app.core.time import utcnow
from app.db import (
    Applicant,
    Base,
    Employer,
    Job,
    JobRecommendation,
    LLMParsedRecord,
)
from app.db.base import LOCAL_EMBEDDING_DIM
from app.recommendation import ranking as ranking_module
from app.recommendation import reranking as reranking_module
from app.recommendation import retrieval as retrieval_module
from app.recommendation import service as service_module
from app.recommendation.embedder import Embedder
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
    digest = hashlib.sha256(f"{instruction or ''}:{text}".encode("utf-8")).digest()
    return [digest[i % len(digest)] / 255.0 - 0.5 for i in range(LOCAL_EMBEDDING_DIM)]


def _offline_explanation(*args, **kwargs):
    return OFFLINE_EXPLANATION, "offline_fallback"


def test_pipeline_runs_against_real_sql(db, monkeypatch):
    applicant, jobs = _seed(db)
    expected_ids = {job.id for job in jobs}

    # The TF-IDF corpus is module-global; drop whatever another suite built.
    monkeypatch.setattr(retrieval_module, "_tfidf_scorer_cache", None)
    monkeypatch.setattr(retrieval_module, "_tfidf_scorer_jobs_hash", None)
    monkeypatch.setattr(Embedder, "embed", _fake_embed)
    monkeypatch.setattr(reranking_module, "generate_explanation", _offline_explanation)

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

    persisted = (
        db.query(JobRecommendation).filter(JobRecommendation.applicant_id == applicant.id).all()
    )
    assert {row.job_id for row in persisted} == expected_ids
    assert len(persisted) == 3
    assert all(row.engine_version == "v2" for row in persisted)
    assert all(row.score_breakdown for row in persisted)


def test_apply_precompute_does_not_reset_the_cooldown(db, monkeypatch):
    """The per-job writer adds a row without touching the 24-hour clock or the scale.

    ``ensure_applicant_job_recommendation`` runs on every apply. It used to stamp
    ``computed_at=utcnow()`` on the new row, so applying to a job that was not in
    the persisted set started a paid cooldown for the whole applicant, and it stored
    the raw 0-100 score next to calibrated rows.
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
    monkeypatch.setattr(ranking_module, "generate_explanation", _offline_explanation)
    monkeypatch.setattr(
        ranking_module,
        "generate_employer_match_analysis",
        lambda *a, **k: {"reasons": "r", "gaps": "g", "source": "offline_fallback"},
    )

    rec = ranking_module.ensure_applicant_job_recommendation(applicant.id, jobs[1].id, db)
    assert rec is not None
    db.refresh(rec)

    assert rec.computed_at is None, "a one-job precompute must not start the cooldown"
    cooldown_clock = (
        db.query(func.max(JobRecommendation.computed_at))
        .filter(JobRecommendation.applicant_id == applicant.id)
        .scalar()
    )
    assert cooldown_clock == t0

    assert rec.score == display_score(rec.score_breakdown["final_score"])
    assert 0.0 < rec.score <= 100.0
