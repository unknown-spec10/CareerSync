import sys
import os
import pytest
from unittest.mock import MagicMock, patch

# Add parent directory to path for imports
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from app.db import Job, Applicant, LLMParsedRecord, JobRecommendation
from app.recommendation.explainer import (
    build_explanation_prompt,
    generate_explanation,
    generate_employer_match_analysis,
)
from app.recommendation.ranking import ensure_applicant_job_recommendation


class MockJob:
    def __init__(self, id, title, required_skills, min_experience_years=2, location_city="Kolkata"):
        self.id = id
        self.title = title
        self.required_skills = required_skills
        self.min_experience_years = min_experience_years
        self.location_city = location_city
        self.work_type = "remote"
        self.status = "approved"
        self.expires_at = None
        self.meta = MagicMock()
        self.meta.tags = []


def test_offline_explanation_fallback_on_llm_failure():
    """Verify generate_explanation successfully falls back to offline rule-based logic when LLMs fail."""
    applicant = MagicMock(spec=Applicant)
    parsed_record = MagicMock(spec=LLMParsedRecord)
    parsed_record.normalized = {
        "skills": [{"name": "Python"}, {"name": "Django"}]
    }
    applicant.parsed_record = parsed_record

    job = MockJob(
        id=1,
        title="Django Developer",
        required_skills=[{"name": "Python"}, {"name": "React"}]
    )

    breakdown = {"skills_score": 0.5}

    # Force the single LLM attempt to return None (simulating API failure/rate-limit)
    with patch("app.recommendation.explainer._try_opencode_once", return_value=None):
        explanation, source = generate_explanation(applicant, job, breakdown)

        assert source == "offline_fallback"
        assert "Python" in explanation  # Matched skill
        assert "React" in explanation   # Missing skill
        assert "Django" not in explanation  # Not a job skill


def _prompt_applicant():
    applicant = MagicMock(spec=Applicant)
    parsed_record = MagicMock(spec=LLMParsedRecord)
    parsed_record.normalized = {"skills": [{"name": "Python"}]}
    applicant.parsed_record = parsed_record
    applicant.display_name = "Jane"
    return applicant


def test_explanation_prompt_reads_aggregator_breakdown_keys():
    """M: the prompt must show the keys the aggregator actually emits."""
    job = MockJob(1, "Django Developer", [{"name": "Python"}])
    prompt = build_explanation_prompt(
        _prompt_applicant(), job,
        {"combined_skill_score": 0.73, "experience_fit": 0.64, "location_score": 0.9},
    )
    assert "0.73" in prompt and "0.64" in prompt
    assert "skills_score" not in prompt
    assert "experience_score" not in prompt


def test_employer_prompt_reads_aggregator_breakdown_keys():
    """The recruiter prompt uses the same breakdown keys (with old-key fallback)."""
    job = MockJob(1, "Django Developer", [{"name": "Python"}])
    seen = {}

    def _capture(prompt):
        seen["prompt"] = prompt
        return None

    with patch("app.recommendation.explainer._try_opencode_once", side_effect=_capture):
        generate_employer_match_analysis(
            _prompt_applicant(), job,
            {"combined_skill_score": 0.73, "experience_fit": 0.64},
        )
    assert "0.73" in seen["prompt"] and "0.64" in seen["prompt"]
    assert "skills_score" not in seen["prompt"]
    assert "experience_score" not in seen["prompt"]


def test_offline_employer_match_analysis_fallback_on_llm_failure():
    """Verify generate_employer_match_analysis successfully falls back to rule-based logic when LLMs fail."""
    applicant = MagicMock(spec=Applicant)
    parsed_record = MagicMock(spec=LLMParsedRecord)
    parsed_record.normalized = {
        "skills": [{"name": "Python"}]
    }
    applicant.parsed_record = parsed_record

    job = MockJob(
        id=1,
        title="Django Developer",
        required_skills=[{"name": "Python"}, {"name": "React"}]
    )

    breakdown = {"skills_score": 0.5}

    # Force the single LLM attempt to return None
    with patch("app.recommendation.explainer._try_opencode_once", return_value=None):
        analysis = generate_employer_match_analysis(applicant, job, breakdown)

        assert analysis["source"] == "offline_fallback"
        assert "React" in analysis["gaps"]
        assert "reasons" in analysis


@patch("app.recommendation.ranking.Embedder")
@patch("app.recommendation.ranking.get_tfidf_scorer")
@patch("app.recommendation.ranking.RankingContext")
@patch("app.recommendation.ranking.score_pair")
def test_ensure_recommendation_saves_fallback_flags(
    mock_score_pair, mock_ranking_ctx, mock_tfidf, mock_embedder
):
    """A failed provider call persists the real offline explanation and its score."""
    mock_db = MagicMock()

    applicant = MagicMock(spec=Applicant)
    applicant.id = 12
    applicant.display_name = "Jane"
    parsed_record = MagicMock(spec=LLMParsedRecord)
    parsed_record.normalized = {"skills": [{"name": "Python"}]}
    applicant.parsed_record = parsed_record

    job = MockJob(
        id=15, title="Django Developer",
        required_skills=[{"name": "Python"}, {"name": "React"}],
    )

    # Query chains: no existing row, then the applicant and job via .options(),
    # then the active jobs used to build the TF-IDF corpus.
    mock_db.query.return_value.filter.return_value.first.side_effect = [None]
    mock_db.query.return_value.options.return_value.filter.return_value.first.side_effect = [
        applicant, job,
    ]
    mock_db.query.return_value.filter.return_value.all.return_value = [job]
    mock_score_pair.return_value = {"final_score": 0.8}

    # Force both provider attempts to miss; the real explainer/employer-analysis
    # functions then take their deterministic offline branch (no mocking of them).
    with patch("app.recommendation.explainer._try_opencode_once", return_value=None) as llm:
        rec = ensure_applicant_job_recommendation(12, 15, mock_db)

    assert llm.called, "the provider must have been tried before the offline fallback"
    assert rec is not None
    # display_score(0.8) is 92.0 — the stored row carries the calibrated score.
    assert rec.score == 92.0
    assert rec.explanation == (
        "You have strong skill overlap for this role, matching critical requirements "
        "like Python. To further improve your match, consider developing experience with React."
    )
    assert rec.explain["reasons"] == [rec.explanation]
    assert rec.explain["summary"] == rec.explanation
    assert rec.explain["employer_gaps"] == "Missing direct mention of: React in resume."
    assert rec.score_breakdown["explanation_source"] == "offline_fallback"
    assert rec.is_fallback is True
    assert rec.fallback_source == "explainer, employer_analysis"
    mock_db.add.assert_called_once_with(rec)
    mock_db.commit.assert_called_once()


def test_embedding_failure_falls_back_to_tfidf():
    """Verify that a local embedding failure degrades gracefully to TF-IDF.

    The offline Embedder raises GeminiEmbeddingUnavailable (legacy name, kept
    for the ranking.py fallback branch) only when the local model itself
    fails. The engine must still rank via TF-IDF with the fallback flag set.
    """
    from app.recommendation.embedder import Embedder, GeminiEmbeddingUnavailable

    from app.recommendation.ranking import run_pipeline_for_applicant_job
    from app.recommendation.scorers.tfidf_scorer import TfidfScorer
    from app.recommendation.scorers.semantic_scorer import SemanticScorer
    from app.recommendation.scorers.personalization_scorer import PersonalizationScorer
    from app.recommendation.scorers.temporal_scorer import TemporalScorer
    from app.recommendation.scorers.document_scorer import DocumentScorer

    mock_db = MagicMock()
    # Configure mock_db for cache misses (no stored vectors anywhere).
    mock_query = mock_db.query.return_value
    mock_query.filter.return_value = mock_query
    mock_query.order_by.return_value = mock_query
    mock_query.first.return_value = None

    embedder = Embedder(mock_db)
    assert embedder.db is mock_db
    # Fully offline: no API client, no key, no limiter attributes.
    assert not hasattr(embedder, "client")

    applicant = MagicMock(spec=Applicant)
    applicant.id = 12
    parsed_record = MagicMock(spec=LLMParsedRecord)
    parsed_record.normalized = {
        "skills": [{"name": "Python"}],
        "experience": [],
        "education": []
    }
    applicant.parsed_record = parsed_record

    job = MockJob(id=15, title="Django Developer", required_skills=[{"name": "Python"}], location_city="Kolkata")

    # Mocks for scorers
    tfidf_scorer = MagicMock(spec=TfidfScorer)
    tfidf_scorer.score.return_value = 0.8

    semantic_scorer = SemanticScorer(embedder)
    document_scorer = DocumentScorer(embedder)

    personalization_scorer = MagicMock(spec=PersonalizationScorer)
    personalization_scorer.get_multiplier.return_value = 1.0

    temporal_scorer = MagicMock(spec=TemporalScorer)
    temporal_scorer.opportunity_multiplier.return_value = 1.0

    # Simulate a broken local model: every embed raises.
    with patch.object(Embedder, "embed", side_effect=GeminiEmbeddingUnavailable("model broken")):
        breakdown = run_pipeline_for_applicant_job(
            applicant=applicant,
            job=job,
            db=mock_db,
            tfidf_scorer=tfidf_scorer,
            embedder=embedder,
            semantic_scorer=semantic_scorer,
            personalization_scorer=personalization_scorer,
            temporal_scorer=temporal_scorer,
            document_scorer=document_scorer
        )

    assert breakdown["embedding_fallback"] is True
    assert "model broken" in breakdown["embedding_fallback_reason"]

