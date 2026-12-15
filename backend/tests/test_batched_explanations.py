"""Benchmark, partial-fallback, and regression tests for batched/combined LLM explanations."""

import json
import os
import sys
from unittest.mock import MagicMock, patch

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from app.config import settings
from app.core import llm_router as router_module
from app.core import rate_limiter as rate_limiter_module
from app.db import Applicant, JobRecommendation, LLMParsedRecord
from app.recommendation import explainer as explainer_module
from app.recommendation import ranking as ranking_module
from app.recommendation import reranking as reranking_module


class _MockJob:
    def __init__(self, job_id: int, title: str, required_skills: list[dict], min_exp: float = 1.0):
        self.id = job_id
        self.title = title
        self.required_skills = required_skills
        self.min_experience_years = min_exp
        self.location_city = "Bengaluru"
        self.location_state = "Karnataka"
        self.work_type = "remote"
        self.status = "approved"
        self.expires_at = None
        self.employer_id = job_id
        self.meta = MagicMock()
        self.meta.tags = []


def _make_applicant(skills: list[str] | None = None) -> MagicMock:
    applicant = MagicMock(spec=Applicant)
    applicant.id = 42
    applicant.display_name = "Alex Rivera"
    parsed = MagicMock(spec=LLMParsedRecord)
    parsed.normalized = {
        "skills": [{"name": s} for s in (skills or ["Python", "SQL"])],
        "experience": [],
        "education": [],
    }
    applicant.parsed_record = parsed
    return applicant


def _make_entries(count: int = 5) -> list[dict]:
    entries = []
    for i in range(1, count + 1):
        job = _MockJob(
            job_id=100 + i,
            title=f"Backend Engineer {i}",
            required_skills=[{"name": "Python"}, {"name": f"Skill{i}"}],
        )
        entries.append(
            {
                "job": job,
                "breakdown": {
                    "final_score": 0.85 - i * 0.02,
                    "combined_skill_score": 0.8,
                    "experience_fit": 0.9,
                    "location_score": 1.0,
                },
                "score": 85.0 - i * 2.0,
                "missing_skills": [f"Skill{i}"],
                "gap_signal": 0.2,
            }
        )
    return entries


def _isolate_opencode_with_pacing_spy(monkeypatch):
    """Enable opencode credentials, reset limiter state, and spy on pacing sleeps."""
    monkeypatch.setattr(settings, "OPENCODE_API_KEY", "test-key")
    monkeypatch.setattr(settings, "LLM_MAX_CALLS_PER_DAY", 0)
    monkeypatch.setattr(
        rate_limiter_module.opencode_limiter,
        "_run_locked",
        lambda fn: rate_limiter_module._DB_UNAVAILABLE,
    )
    rate_limiter_module.opencode_limiter.state = rate_limiter_module.STATE_CLOSED
    rate_limiter_module.opencode_limiter._last_call_time = 0.0
    rate_limiter_module.opencode_limiter.trial_in_progress = False
    rate_limiter_module.opencode_limiter.trial_start_time = 0.0

    sleep_durations: list[float] = []
    monkeypatch.setattr(
        rate_limiter_module.time,
        "sleep",
        lambda seconds: sleep_durations.append(seconds),
    )
    return sleep_durations


def test_benchmark_attach_explanations_batches_5_uncached_jobs_with_zero_pacing_wait(monkeypatch):
    """5 uncached top-N jobs trigger 1 generate_chat_completion call and 0 pacing sleeps."""
    sleep_durations = _isolate_opencode_with_pacing_spy(monkeypatch)
    applicant = _make_applicant(["Python", "SQL"])
    entries = _make_entries(5)
    payload = {
        str(e["job"].id): f"Your Python background fits {e['job'].title} well." for e in entries
    }

    adapter = router_module.llm_router.get_adapter("opencode")
    monkeypatch.setattr(adapter, "chat", lambda **kwargs: json.dumps(payload))

    router_calls: list[dict] = []
    original_generate = router_module.llm_router.generate_chat_completion

    def _spy_generate(*args, **kwargs):
        router_calls.append(kwargs)
        return original_generate(*args, **kwargs)

    monkeypatch.setattr(router_module.llm_router, "generate_chat_completion", _spy_generate)

    mock_db = MagicMock()
    mock_db.query.return_value.filter.return_value.all.return_value = []

    out = reranking_module.attach_explanations(applicant, entries, mock_db, top_n=5)

    assert len(router_calls) == 1, f"Expected 1 batched LLM call, got {len(router_calls)}"
    assert sleep_durations == [], f"Expected 0 pacing sleeps, got {sleep_durations}"
    assert router_calls[0]["response_format"] == {"type": "json_object"}
    assert router_calls[0]["max_tokens"] == explainer_module._BATCH_EXPLANATION_MAX_TOKENS
    for entry in out:
        assert entry["explanation_source"] == "opencode"
        assert entry["is_fallback"] is False
        assert entry["fallback_source"] is None
        assert entry["job"].title in entry["explanation"]


def test_attach_explanations_uses_single_helper_when_only_one_entry_uncached(monkeypatch):
    """When 4 of 5 top-N entries are cached, attach_explanations calls generate_explanation once."""
    applicant = _make_applicant(["Python"])
    entries = _make_entries(5)

    cached_rows = []
    for entry in entries[:4]:
        row = MagicMock(spec=JobRecommendation)
        row.job_id = entry["job"].id
        row.explanation = f"Cached explanation for {entry['job'].id}"
        row.engine_version = "v2"
        row.score_breakdown = {"explanation_source": "opencode"}
        row.explain = {}
        row.is_fallback = False
        cached_rows.append(row)

    mock_db = MagicMock()
    mock_db.query.return_value.filter.return_value.all.return_value = cached_rows

    single_calls: list[int] = []
    batch_calls: list[int] = []

    monkeypatch.setattr(
        reranking_module,
        "generate_explanation",
        lambda app, job, breakdown, db=None: (
            single_calls.append(job.id) or (f"Single LLM for {job.id}", "opencode")
        ),
    )
    monkeypatch.setattr(
        reranking_module,
        "generate_explanations_batch",
        lambda app, items, db=None: batch_calls.append(len(items)) or {},
    )

    out = reranking_module.attach_explanations(applicant, entries, mock_db, top_n=5)

    assert single_calls == [entries[4]["job"].id]
    assert batch_calls == []
    assert out[4]["explanation"] == f"Single LLM for {entries[4]['job'].id}"
    assert out[4]["explanation_source"] == "opencode"


def test_benchmark_ensure_recommendation_combines_apply_call_with_zero_pacing_wait(monkeypatch):
    """Uncached apply precompute issues 1 generate_chat_completion call and 0 pacing sleeps."""
    sleep_durations = _isolate_opencode_with_pacing_spy(monkeypatch)
    applicant = _make_applicant(["Python", "Django"])
    job = _MockJob(201, "Senior Python Engineer", [{"name": "Python"}, {"name": "Kubernetes"}])

    combined_reply = {
        "explanation": "Your Python experience aligns strongly with this backend role; consider building Kubernetes depth.",
        "employer_reasons": "The candidate has strong Python and Django skills matching core backend requirements.",
        "employer_gaps": "Probe for hands-on Kubernetes and container orchestration experience.",
    }

    adapter = router_module.llm_router.get_adapter("opencode")
    monkeypatch.setattr(adapter, "chat", lambda **kwargs: json.dumps(combined_reply))

    router_calls: list[dict] = []
    original_generate = router_module.llm_router.generate_chat_completion

    def _spy_generate(*args, **kwargs):
        router_calls.append(kwargs)
        return original_generate(*args, **kwargs)

    monkeypatch.setattr(router_module.llm_router, "generate_chat_completion", _spy_generate)

    mock_db = MagicMock()
    mock_db.query.return_value.filter.return_value.first.side_effect = [None]
    mock_db.query.return_value.options.return_value.filter.return_value.first.side_effect = [
        applicant,
        job,
    ]
    mock_db.query.return_value.filter.return_value.all.return_value = [job]

    with (
        patch("app.recommendation.ranking.Embedder"),
        patch("app.recommendation.ranking.get_tfidf_scorer"),
        patch("app.recommendation.ranking.RankingContext"),
        patch("app.recommendation.ranking.score_pair", return_value={"final_score": 0.82}),
    ):
        rec = ranking_module.ensure_applicant_job_recommendation(applicant.id, job.id, mock_db)

    assert rec is not None
    assert len(router_calls) == 1, f"Expected 1 combined LLM call, got {len(router_calls)}"
    assert sleep_durations == [], f"Expected 0 pacing sleeps, got {sleep_durations}"
    assert router_calls[0]["response_format"] == {"type": "json_object"}
    assert router_calls[0]["max_tokens"] == explainer_module._COMBINED_EXPLANATION_MAX_TOKENS
    assert rec.explanation == combined_reply["explanation"]
    assert rec.explain["employer_reasons"] == combined_reply["employer_reasons"]
    assert rec.explain["employer_gaps"] == combined_reply["employer_gaps"]
    assert rec.score_breakdown["explanation_source"] == "opencode"
    assert rec.is_fallback is False
    assert rec.fallback_source is None


def test_batched_partial_response_falls_back_only_for_omitted_job(monkeypatch):
    """When batched JSON omits one job_id, only that job gets offline fallback with is_fallback=True."""
    _isolate_opencode_with_pacing_spy(monkeypatch)
    applicant = _make_applicant(["Python"])
    entries = _make_entries(5)
    omitted_job = entries[2]["job"]

    partial_payload = {
        str(e["job"].id): f"LLM explanation for {e['job'].id}"
        for e in entries
        if e["job"].id != omitted_job.id
    }
    adapter = router_module.llm_router.get_adapter("opencode")
    monkeypatch.setattr(adapter, "chat", lambda **kwargs: json.dumps(partial_payload))

    mock_db = MagicMock()
    mock_db.query.return_value.filter.return_value.all.return_value = []

    out = reranking_module.attach_explanations(applicant, entries, mock_db, top_n=5)

    expected_offline = explainer_module._offline_explanation_with_embeddings(applicant, omitted_job)
    for i, entry in enumerate(out):
        if i == 2:
            assert entry["explanation"] == expected_offline
            assert entry["explanation_source"] == "offline_fallback"
            assert entry["is_fallback"] is True
            assert entry["fallback_source"] == "explainer"
        else:
            assert entry["explanation"] == f"LLM explanation for {entry['job'].id}"
            assert entry["explanation_source"] == "opencode"
            assert entry["is_fallback"] is False
            assert entry["fallback_source"] is None


def test_batched_malformed_json_falls_back_cleanly_for_all_jobs(monkeypatch):
    """Malformed JSON from provider triggers immediate per-job offline fallback without error."""
    _isolate_opencode_with_pacing_spy(monkeypatch)
    applicant = _make_applicant(["Python"])
    entries = _make_entries(3)

    adapter = router_module.llm_router.get_adapter("opencode")
    monkeypatch.setattr(adapter, "chat", lambda **kwargs: "not valid json at all")

    mock_db = MagicMock()
    mock_db.query.return_value.filter.return_value.all.return_value = []

    out = reranking_module.attach_explanations(applicant, entries, mock_db, top_n=5)

    for entry in out:
        expected = explainer_module._offline_explanation_with_embeddings(applicant, entry["job"])
        assert entry["explanation"] == expected
        assert entry["explanation_source"] == "offline_fallback"
        assert entry["is_fallback"] is True
        assert entry["fallback_source"] == "explainer"


def test_combined_apply_missing_employer_fields_preserves_candidate_explanation(monkeypatch):
    """Missing employer_reasons or employer_gaps falls back only employer fields."""
    _isolate_opencode_with_pacing_spy(monkeypatch)
    applicant = _make_applicant(["Python"])
    job = _MockJob(301, "Python Developer", [{"name": "Python"}, {"name": "Docker"}])

    partial_reply = {
        "explanation": "Your Python experience matches this role well; adding Docker will help.",
        "employer_reasons": "The candidate has Python skills.",
        # employer_gaps intentionally omitted
    }
    adapter = router_module.llm_router.get_adapter("opencode")
    monkeypatch.setattr(adapter, "chat", lambda **kwargs: json.dumps(partial_reply))

    mock_db = MagicMock()
    mock_db.query.return_value.filter.return_value.first.side_effect = [None]
    mock_db.query.return_value.options.return_value.filter.return_value.first.side_effect = [
        applicant,
        job,
    ]
    mock_db.query.return_value.filter.return_value.all.return_value = [job]

    with (
        patch("app.recommendation.ranking.Embedder"),
        patch("app.recommendation.ranking.get_tfidf_scorer"),
        patch("app.recommendation.ranking.RankingContext"),
        patch("app.recommendation.ranking.score_pair", return_value={"final_score": 0.75}),
    ):
        rec = ranking_module.ensure_applicant_job_recommendation(applicant.id, job.id, mock_db)

    assert rec is not None
    assert rec.explanation == partial_reply["explanation"]
    assert rec.score_breakdown["explanation_source"] == "opencode"
    assert "Docker" in rec.explain["employer_gaps"]
    assert rec.is_fallback is True
    assert rec.fallback_source == "employer_analysis"


def test_combined_apply_missing_candidate_explanation_preserves_employer_analysis(monkeypatch):
    """Missing candidate explanation falls back only candidate text while keeping employer fields."""
    _isolate_opencode_with_pacing_spy(monkeypatch)
    applicant = _make_applicant(["Python"])
    job = _MockJob(302, "Python Developer", [{"name": "Python"}, {"name": "Docker"}])

    partial_reply = {
        "employer_reasons": "The candidate has solid Python fundamentals.",
        "employer_gaps": "Probe for Docker experience.",
    }
    adapter = router_module.llm_router.get_adapter("opencode")
    monkeypatch.setattr(adapter, "chat", lambda **kwargs: json.dumps(partial_reply))

    result = explainer_module.generate_combined_match_explanations(
        applicant, job, {"combined_skill_score": 0.7}
    )

    assert result["explanation_source"] == "offline_fallback"
    assert "Python" in result["explanation"]
    assert result["employer_analysis_source"] == "opencode"
    assert result["employer_reasons"] == partial_reply["employer_reasons"]
    assert result["employer_gaps"] == partial_reply["employer_gaps"]


def test_regression_no_multi_call_workflows_and_reasoning_disabled_respected(monkeypatch):
    """Regression guard: both workflows issue <=1 chat completion and respect OPENCODE_DISABLE_REASONING."""
    _isolate_opencode_with_pacing_spy(monkeypatch)
    monkeypatch.setattr(settings, "OPENCODE_DISABLE_REASONING", True)

    captured_bodies: list[dict] = []

    class _FakeResponse:
        status_code = 200

        def __init__(self, content: str):
            self._content = content

        def json(self):
            return {"choices": [{"message": {"content": self._content}, "finish_reason": "stop"}]}

    applicant = _make_applicant(["Python"])
    entries = _make_entries(5)
    batch_json = json.dumps({str(e["job"].id): f"Fit for {e['job'].id}" for e in entries})
    combined_json = json.dumps(
        {
            "explanation": "Good fit.",
            "employer_reasons": "The candidate has Python skills.",
            "employer_gaps": "Probe for system design.",
        }
    )
    replies = iter([batch_json, combined_json])

    def _fake_post(url, headers=None, json=None, timeout=None):
        captured_bodies.append(json)
        return _FakeResponse(next(replies))

    monkeypatch.setattr(router_module.requests, "post", _fake_post)

    # 1. Recommendation refresh path (5 uncached jobs)
    mock_db = MagicMock()
    mock_db.query.return_value.filter.return_value.all.return_value = []
    reranking_module.attach_explanations(applicant, entries, mock_db, top_n=5)
    assert len(captured_bodies) == 1
    assert captured_bodies[0]["response_format"] == {"type": "json_object"}
    assert captured_bodies[0]["reasoning_effort"] == "none"
    assert captured_bodies[0]["max_tokens"] == explainer_module._BATCH_EXPLANATION_MAX_TOKENS

    # 2. Apply path (1 uncached job)
    job = entries[0]["job"]
    apply_db = MagicMock()
    apply_db.query.return_value.filter.return_value.first.side_effect = [None]
    apply_db.query.return_value.options.return_value.filter.return_value.first.side_effect = [
        applicant,
        job,
    ]
    apply_db.query.return_value.filter.return_value.all.return_value = [job]

    with (
        patch("app.recommendation.ranking.Embedder"),
        patch("app.recommendation.ranking.get_tfidf_scorer"),
        patch("app.recommendation.ranking.RankingContext"),
        patch("app.recommendation.ranking.score_pair", return_value={"final_score": 0.8}),
    ):
        ranking_module.ensure_applicant_job_recommendation(applicant.id, job.id, apply_db)

    assert len(captured_bodies) == 2
    assert captured_bodies[1]["response_format"] == {"type": "json_object"}
    assert captured_bodies[1]["reasoning_effort"] == "none"
    assert captured_bodies[1]["max_tokens"] == explainer_module._COMBINED_EXPLANATION_MAX_TOKENS
