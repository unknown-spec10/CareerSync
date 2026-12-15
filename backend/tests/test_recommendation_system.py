import datetime
import logging
import os
import sys
from unittest.mock import MagicMock

import pytest

# Add parent directory to path for imports
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from app.core.time import utcnow
from app.db import Applicant, LLMParsedRecord, UserFeedback
from app.recommendation.aggregator import (
    aggregate_scores,
    compute_academic_fit,
    compute_experience_fit,
    compute_location_match,
)
from app.recommendation.embedder import Embedder
from app.recommendation.scorers.document_scorer import DocumentScorer
from app.recommendation.scorers.personalization_scorer import PersonalizationScorer
from app.recommendation.scorers.semantic_scorer import SemanticScorer
from app.recommendation.scorers.temporal_scorer import TemporalScorer
from app.recommendation.scorers.tfidf_scorer import TfidfScorer


class MockJob:
    def __init__(
        self,
        id,
        title,
        description,
        required_skills,
        location_city=None,
        location_state=None,
        work_type=None,
        min_experience_years=0.0,
        min_cgpa=None,
        created_at=None,
        applications=None,
        optional_skills=None,
    ):
        self.id = id
        self.title = title
        self.description = description
        self.required_skills = required_skills
        self.location_city = location_city
        self.location_state = location_state
        self.work_type = work_type
        self.min_experience_years = min_experience_years
        self.min_cgpa = min_cgpa
        self.created_at = created_at or utcnow()
        self.applications = applications or []
        self.optional_skills = optional_skills or []
        self.status = "approved"
        self.expires_at = None


def test_tfidf_scorer():
    """Test TF-IDF calculations local scoring."""
    jobs = [
        MockJob(
            1,
            "Python Backend Developer",
            "Looking for Python django programmer",
            [{"name": "Python"}, {"name": "Django"}],
        ),
        MockJob(
            2,
            "Frontend React Engineer",
            "React javascript css roles",
            [{"name": "React"}, {"name": "Javascript"}],
        ),
    ]
    scorer = TfidfScorer()
    scorer.build_corpus(jobs)

    # Python programmer match against Job 1
    score1 = scorer.score(["Python"], 1)
    # Python match against Job 2
    score2 = scorer.score(["Python"], 2)

    assert score1 > 0.0
    assert score2 == 0.0
    assert score1 <= 1.0


def test_tfidf_scorer_keeps_sparse_csr_matrix_and_row_sums():
    """Corpus matrix must stay sparse CSR (never densified to numpy.ndarray)."""
    import numpy as np
    from scipy import sparse

    jobs = [
        MockJob(
            1,
            "Python Backend Developer",
            "Looking for Python django programmer",
            [{"name": "Python"}, {"name": "Django"}],
        ),
        MockJob(
            2,
            "Frontend React Engineer",
            "React javascript css roles",
            [{"name": "React"}, {"name": "Javascript"}],
        ),
    ]
    scorer = TfidfScorer()
    scorer.build_corpus(jobs)

    assert sparse.issparse(scorer.tfidf_matrix)
    assert scorer.tfidf_matrix.format == "csr"
    assert not isinstance(scorer.tfidf_matrix, np.ndarray)
    assert scorer.row_sums is not None
    expected_sums = np.asarray(scorer.tfidf_matrix.toarray().sum(axis=1), dtype=np.float64).ravel()
    assert scorer.row_sums == pytest.approx(expected_sums, abs=1e-12)


def test_tfidf_scorer_score_and_score_many_match_dense_formula():
    """score and score_many must match the legacy dense formula without double-counting tokens."""
    import re

    import numpy as np

    jobs = [
        MockJob(
            10,
            "Python Backend Developer",
            "Build Python Django and FastAPI services",
            [{"name": "Python"}, {"name": "Django"}],
            optional_skills=[{"name": "PostgreSQL"}],
        ),
        MockJob(
            20,
            "Frontend React Engineer",
            "React TypeScript CSS single page apps",
            [{"name": "React"}, {"name": "TypeScript"}],
        ),
        MockJob(
            30,
            "Full Stack Engineer",
            "Python React Docker APIs",
            [{"name": "Python"}, {"name": "React"}],
            optional_skills=[{"name": "Docker"}],
        ),
        MockJob(40, "the and or", "is of to", []),  # stop-words only -> zero-weight row
    ]
    scorer = TfidfScorer()
    scorer.build_corpus(jobs)

    # Include duplicate skill tokens and mixed formats to verify deduplication.
    user_skills = [
        {"name": "Python"},
        {"name": "python"},
        {"name": "Python Django"},
        "FastAPI",
        "nonexistenttoken",
    ]

    dense_matrix = scorer.tfidf_matrix.toarray()
    vocab = scorer.vectorizer.vocabulary_
    unique_tokens = set()
    for skill in user_skills:
        name = skill["name"] if isinstance(skill, dict) else skill
        unique_tokens.update(re.findall(r"\b\w+\b", name.lower()))

    expected_by_id = {}
    for job in jobs:
        row = dense_matrix[scorer.job_id_to_index[job.id]]
        total_weight = float(np.sum(row))
        if total_weight == 0.0:
            expected_by_id[job.id] = 0.0
        else:
            matched = sum(float(row[vocab[tok]]) for tok in unique_tokens if tok in vocab)
            expected_by_id[job.id] = min(1.0, max(0.0, matched / total_weight))

    job_ids = [job.id for job in jobs]
    batch_scores = scorer.score_many(user_skills, job_ids)
    single_scores = [scorer.score(user_skills, jid) for jid in job_ids]

    assert len(batch_scores) == len(job_ids)
    for jid, batch_s, single_s in zip(job_ids, batch_scores, single_scores):
        assert single_s == pytest.approx(expected_by_id[jid], abs=1e-12)
        assert batch_s == pytest.approx(expected_by_id[jid], abs=1e-12)
        assert batch_s == pytest.approx(single_s, abs=1e-12)

    # Zero-weight document must score 0.0 cleanly.
    assert scorer.score(user_skills, 40) == 0.0
    assert batch_scores[3] == 0.0

    # Out-of-order, duplicate, and unknown job IDs in score_many.
    mixed_ids = [30, 999, 10, 30, 40]
    mixed_scores = scorer.score_many(user_skills, mixed_ids)
    assert mixed_scores == pytest.approx(
        [expected_by_id[30], 0.0, expected_by_id[10], expected_by_id[30], 0.0], abs=1e-12
    )


def test_tfidf_scorer_edge_cases():
    """Unbuilt corpus, empty vocabulary failure, empty skills, and unknown IDs return 0.0."""
    unbuilt = TfidfScorer()
    assert unbuilt.score(["Python"], 1) == 0.0
    assert unbuilt.score_many(["Python"], [1, 2]) == [0.0, 0.0]
    assert unbuilt.score_many(["Python"], []) == []

    # Empty vocabulary triggers exception path and resets state including row_sums.
    failing = TfidfScorer()
    failing.build_corpus([MockJob(1, "the and", "or is", [])])
    assert failing.vectorizer is None
    assert failing.tfidf_matrix is None
    assert failing.row_sums is None
    assert failing.score(["Python"], 1) == 0.0
    assert failing.score_many(["Python"], [1]) == [0.0]

    # Built corpus with empty skills, unmatched skills, and unknown job IDs.
    scorer = TfidfScorer()
    scorer.build_corpus([MockJob(1, "Python Developer", "Python FastAPI", [{"name": "Python"}])])
    assert scorer.score([], 1) == 0.0
    assert scorer.score_many([], [1]) == [0.0]
    assert scorer.score(["unknownskillxyz"], 1) == 0.0
    assert scorer.score_many(["unknownskillxyz"], [1]) == [0.0]
    assert scorer.score(["Python"], 999) == 0.0
    assert scorer.score_many(["Python"], [999]) == [0.0]
    assert scorer.score_many(["Python"], []) == []


def test_semantic_scorer():
    """Test SemanticScorer with mocked Embedder."""
    mock_embedder = MagicMock(spec=Embedder)
    mock_embedder.embed.return_value = [0.1, 0.2, 0.3]
    mock_embedder.get_job_embedding.return_value = [0.15, 0.25, 0.35]
    mock_embedder.cosine_similarity.return_value = 0.95

    scorer = SemanticScorer(mock_embedder)
    job = MockJob(1, "Python Developer", "Needs python", [{"name": "Python"}])

    score = scorer.score([{"name": "Python"}], job)
    assert score == 0.95
    mock_embedder.embed.assert_called_once()
    mock_embedder.get_job_embedding.assert_called_once()


def test_document_scorer():
    """Test DocumentScorer with parsed applicant summary."""
    mock_embedder = MagicMock(spec=Embedder)
    mock_embedder.embed.return_value = [0.1] * 768
    mock_embedder.get_job_embedding.return_value = [0.1] * 768
    mock_embedder.cosine_similarity.return_value = 0.88

    applicant = MagicMock(spec=Applicant)
    applicant.display_name = "Jane Doe"
    applicant.location_city = "Mumbai"
    applicant.location_state = "MH"

    parsed_record = MagicMock(spec=LLMParsedRecord)
    parsed_record.normalized = {
        "personal": {"name": "Jane Doe", "location": "Mumbai, MH"},
        "skills": [{"name": "Python"}, {"name": "Machine Learning"}],
        "education": [{"degree": "B.Tech", "institution": "IIT", "cgpa": "9.2"}],
        "experience": [{"role": "Intern", "company": "Google", "description": "Worked on ML"}],
    }
    applicant.parsed_record = parsed_record

    scorer = DocumentScorer(mock_embedder)
    summary_text = scorer.build_resume_text(applicant)
    assert "Jane Doe" in summary_text
    assert "Mumbai" in summary_text
    assert "Python" in summary_text
    assert "IIT" in summary_text
    assert "Google" in summary_text

    job = MockJob(1, "Python Intern", "Looking for machine learning intern", [{"name": "Python"}])
    score = scorer.score(applicant, job)
    assert score == 0.88


def test_personalization_scorer():
    """Test personalization multiplier calculations based on UserFeedback."""
    mock_db = MagicMock()

    # Setting up mock feedbacks and job details
    fb1 = UserFeedback(applicant_id=10, job_id=1, action_type="apply")
    fb2 = UserFeedback(applicant_id=10, job_id=2, action_type="dismiss")

    job1 = MockJob(1, "Backend Developer", "python postgresql", [], created_at=utcnow())
    job1.meta = MagicMock()
    job1.meta.tags = ["python", "backend"]

    job2 = MockJob(2, "Frontend Developer", "react css html", [], created_at=utcnow())
    job2.meta = MagicMock()
    job2.meta.tags = ["react", "frontend"]

    # Create query mock for UserFeedback
    mock_query_feedback = MagicMock()
    mock_query_feedback.filter.return_value.all.return_value = [fb1, fb2]

    # Create query mock for Job
    mock_query_job = MagicMock()
    mock_query_job.options.return_value.filter.return_value.all.return_value = [job1, job2]

    def query_side_effect(model):
        if model == UserFeedback:
            return mock_query_feedback
        else:
            return mock_query_job

    mock_db.query.side_effect = query_side_effect

    scorer = PersonalizationScorer(mock_db)

    # Test candidate job that aligns with positive feedback
    candidate_job_positive = MockJob(
        id=3,
        title="Senior Backend Python Engineer",
        description="Write backend code in Python",
        required_skills=[],
        created_at=utcnow(),
    )
    candidate_job_positive.meta = MagicMock()
    candidate_job_positive.meta.tags = ["python", "backend"]

    mult_pos = scorer.get_multiplier(10, candidate_job_positive)

    # Test candidate job that aligns with negative feedback
    candidate_job_negative = MockJob(
        id=4,
        title="Junior React Frontend Developer",
        description="Saves details in UI",
        required_skills=[],
        created_at=utcnow(),
    )
    candidate_job_negative.meta = MagicMock()
    candidate_job_negative.meta.tags = ["react", "frontend"]

    mult_neg = scorer.get_multiplier(10, candidate_job_negative)

    assert mult_pos > 1.0  # Boosted because title matches backend & python tags
    assert mult_neg < 1.0  # Penalized because title matches react/frontend tags (dismissed)


def test_temporal_scorer():
    """Test temporal scorer calculations."""
    scorer = TemporalScorer()

    # 1. Freshness Score
    fresh_time = utcnow()
    old_time = utcnow() - datetime.timedelta(days=30)

    score_fresh = scorer.freshness_score(fresh_time)
    score_old = scorer.freshness_score(old_time)

    assert score_fresh == 1.0
    assert abs(score_old - 0.3678) < 0.05

    # 2. Demand Modifier
    job_high_demand = MockJob(1, "Software Dev", "", [], applications=[1] * 25)
    job_low_demand = MockJob(
        2, "Old Dev", "", [], created_at=utcnow() - datetime.timedelta(days=50)
    )
    job_neutral = MockJob(3, "Neutral Dev", "", [], applications=[1] * 5)

    assert scorer.demand_modifier(job_high_demand) == 0.05
    assert scorer.demand_modifier(job_low_demand) == -0.10
    assert scorer.demand_modifier(job_neutral) == 0.0

    # 3. Opportunity Multiplier
    mult_fresh = scorer.opportunity_multiplier(job_high_demand)
    assert 0.5 <= mult_fresh <= 1.0


def test_temporal_scorer_explicit_application_count():
    """Explicit application_count uses exact thresholds without touching job.applications."""
    scorer = TemporalScorer()
    old_time = utcnow() - datetime.timedelta(days=50)
    fresh_time = utcnow() - datetime.timedelta(days=10)

    class GuardedJob(MockJob):
        @property
        def applications(self):
            raise AssertionError(
                "job.applications must not be accessed when application_count is provided"
            )

        @applications.setter
        def applications(self, value):
            pass

    old_job = GuardedJob(10, "Old Role", "", [], created_at=old_time)
    fresh_job = GuardedJob(11, "Fresh Role", "", [], created_at=fresh_time)

    # Exact thresholds: 0 (old -> -0.10, fresh -> 0.0), 20 (boundary -> 0.0), 21 (>20 -> +0.05)
    assert scorer.demand_modifier(old_job, application_count=0) == -0.10
    assert scorer.demand_modifier(fresh_job, application_count=0) == 0.0
    assert scorer.demand_modifier(old_job, application_count=20) == 0.0
    assert scorer.demand_modifier(fresh_job, application_count=20) == 0.0
    assert scorer.demand_modifier(old_job, application_count=21) == 0.05
    assert scorer.demand_modifier(fresh_job, application_count=21) == 0.05

    # Opportunity multiplier forwards application_count without reading job.applications
    old_freshness = scorer.freshness_score(old_time)
    fresh_freshness = scorer.freshness_score(fresh_time)
    assert scorer.opportunity_multiplier(old_job, application_count=0) == pytest.approx(
        0.5 + 0.5 * max(0.0, min(1.0, old_freshness - 0.10))
    )
    assert scorer.opportunity_multiplier(fresh_job, application_count=20) == pytest.approx(
        0.5 + 0.5 * max(0.0, min(1.0, fresh_freshness))
    )
    assert scorer.opportunity_multiplier(fresh_job, application_count=21) == pytest.approx(
        0.5 + 0.5 * max(0.0, min(1.0, fresh_freshness + 0.05))
    )

    # None fallback reads job.applications and produces identical results
    fallback_zero_old = MockJob(12, "Old Fallback", "", [], created_at=old_time, applications=[])
    fallback_twenty = MockJob(
        13, "Boundary Fallback", "", [], created_at=fresh_time, applications=[1] * 20
    )
    fallback_twenty_one = MockJob(
        14, "High Fallback", "", [], created_at=fresh_time, applications=[1] * 21
    )

    assert scorer.demand_modifier(fallback_zero_old, application_count=None) == -0.10
    assert scorer.demand_modifier(fallback_twenty, application_count=None) == 0.0
    assert scorer.demand_modifier(fallback_twenty_one, application_count=None) == 0.05
    assert scorer.opportunity_multiplier(
        fallback_zero_old, application_count=None
    ) == pytest.approx(scorer.opportunity_multiplier(old_job, application_count=0))
    assert scorer.opportunity_multiplier(fallback_twenty, application_count=None) == pytest.approx(
        scorer.opportunity_multiplier(fresh_job, application_count=20)
    )
    assert scorer.opportunity_multiplier(
        fallback_twenty_one, application_count=None
    ) == pytest.approx(scorer.opportunity_multiplier(fresh_job, application_count=21))


def test_aggregator_details():
    """Test location, experience, academic match heuristics and final aggregator math."""
    # Location
    job_remote = MockJob(1, "Remote Job", "", [], work_type="remote")
    assert compute_location_match("Delhi", job_remote) == 1.0

    job_onsite = MockJob(2, "Onsite Delhi", "", [], work_type="on-site", location_city="Delhi")
    assert compute_location_match("Delhi, India", job_onsite) == 1.0
    assert compute_location_match("Mumbai", job_onsite) == 0.4

    # Experience (years, not entry count)
    job_exp = MockJob(3, "Experienced Role", "", [], min_experience_years=3.0)
    assert compute_experience_fit(3.0, job_exp) == 1.0
    assert compute_experience_fit(6.0, job_exp) == 1.0
    assert compute_experience_fit(1.0, job_exp) == pytest.approx(1.0 / 3.0)
    assert compute_experience_fit(0.0, job_exp) == 0.3

    # Academic
    job_acad = MockJob(4, "Academic Role", "", [], min_cgpa=8.5)
    assert compute_academic_fit([{"cgpa": 9.0}], job_acad) == 1.0
    assert compute_academic_fit([{"cgpa": 7.5}], job_acad) == 0.5

    # Aggregate
    final_score, breakdown = aggregate_scores(
        tfidf_score=0.8,
        semantic_skill_score=0.9,
        doc_similarity=0.75,
        location_score=1.0,
        experience_fit=1.0,
        academic_score=0.8,
        interview_score=0.85,
        opportunity_multiplier=0.95,
        personalization_multiplier=1.05,
    )

    # Pin the whole aggregation arithmetic, not just its range: a weight change
    # must fail here instead of quietly shifting every display score.
    assert final_score == pytest.approx(0.875056875)
    assert breakdown == {
        "tfidf_score": 0.8,
        "semantic_skill_score": 0.9,
        "combined_skill_score": 0.86,
        "doc_similarity": 0.75,
        "semantic_understanding": 0.805,
        "location_score": 1.0,
        "experience_fit": 1.0,
        "academic_score": 0.8,
        "interview_score": 0.85,
        "interview_boost": 0.85,
        "base_score": 0.877,
        "opportunity_multiplier": 0.95,
        "personalization_multiplier": 1.05,
        "final_score": 0.875,
        "embedding_fallback": False,
        "embedding_fallback_reason": None,
    }


def test_academic_parse_error_never_beats_honest_data(caplog):
    """Unreadable CGPA data scores 0.5, never the 0.8 an unconstrained job gets.

    ``compute_academic_fit`` used to swallow the parse error and return 0.8, so a
    garbage CGPA outscored an honest 6.0. The failure value is now the same as a real
    below-minimum CGPA, and the raw value plus the job are visible in the warning.
    """
    job_acad = MockJob(4, "Academic Role", "", [], min_cgpa=8.5)
    honest_below = compute_academic_fit([{"cgpa": 6.0}], job_acad)
    assert honest_below == 0.5

    bad_records = [
        {"cgpa": "not-a-number"},  # ValueError from float()
        {"grade": None, "cgpa": object()},  # TypeError from float()
        "not-a-dict",  # AttributeError from edu.get()
    ]
    for bad in bad_records:
        with caplog.at_level(logging.WARNING, logger="app.recommendation.aggregator"):
            score = compute_academic_fit([bad], job_acad)
        assert score == 0.5
        assert score <= honest_below, "an error must never improve the score"

    # An unreadable *job* requirement is the same defect and the same safe value.
    bad_job = MockJob(5, "Bad CGPA Role", "", [], min_cgpa="eight point five")
    assert compute_academic_fit([{"cgpa": 9.0}], bad_job) == 0.5

    # The honest path is unchanged: no CGPA requirement still scores 0.8.
    assert compute_academic_fit([{"cgpa": 9.0}], MockJob(6, "No CGPA", "", [])) == 0.8

    assert "Unreadable CGPA data" in caplog.text
    assert "not-a-number" in caplog.text  # the offending value is in the log line
    assert "job min_cgpa=8.5" in caplog.text  # ... with the job context


def test_fallback_aggregator_math():
    """Test aggregator when embeddings fall back to TF-IDF."""
    final_score, breakdown = aggregate_scores(
        tfidf_score=0.8,
        semantic_skill_score=None,
        doc_similarity=None,
        location_score=1.0,
        experience_fit=1.0,
        academic_score=0.8,
        interview_score=None,
        opportunity_multiplier=1.0,
        personalization_multiplier=1.0,
        embedding_fallback=True,
        embedding_fallback_reason="API Failure",
    )

    assert breakdown["embedding_fallback"] is True
    assert breakdown["semantic_understanding"] == 0.8  # equal to tfidf_score
    assert breakdown["final_score"] == 0.88
    assert final_score == pytest.approx(0.88)
