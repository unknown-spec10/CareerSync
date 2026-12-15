"""Google Custom Search parsing against a recorded payload — no live API call.

The live probe in ``test_google_search.py`` is opt-in and skips in the gate, so
the parsing path itself had no coverage. These tests pin the comma-formatted
``totalResults`` case, the category/related-skills extraction, the in-memory
cache and the rate-limit fallback without ever reaching the network.
"""

from __future__ import annotations

import sys
from datetime import timedelta
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.tasks.skill_taxonomy import SkillTaxonomyBuilder  # noqa: E402


class FakeResponse:
    def __init__(self, status_code: int, payload: dict):
        self.status_code = status_code
        self._payload = payload

    def json(self) -> dict:
        return self._payload


SEARCH_PAYLOAD = {
    "searchInformation": {"totalResults": "2,500,000"},
    "items": [
        {
            "snippet": (
                "Machine learning and data science jobs: analytics and data analysis with Python."
            )
        },
        {"snippet": "Hiring: AWS, SQL, and deep learning engineers."},
    ],
}


def _builder() -> SkillTaxonomyBuilder:
    """Credentials without settings/IO side effects in the constructor."""
    with patch.object(SkillTaxonomyBuilder, "__init__", lambda self: None):
        builder = SkillTaxonomyBuilder()
    builder.api_key = "test-key"
    builder.search_engine_id = "test-engine"
    builder.base_url = "https://www.googleapis.com/customsearch/v1"
    builder.cache = {}
    builder.cache_ttl = timedelta(days=30)
    return builder


def test_comma_formatted_total_results_yields_real_score_and_is_cached():
    builder = _builder()

    with patch(
        "app.tasks.skill_taxonomy.requests.get",
        return_value=FakeResponse(200, SEARCH_PAYLOAD),
    ) as mock_get:
        first = builder.search_skill_relevance("Python")
        second = builder.search_skill_relevance("Python")

    # The comma-formatted string used to raise, sending the except branch into
    # a zero score. 2,500,000 / 1,000,000 is 2.5.
    assert first["relevance_score"] == 2.5
    assert first["total_results"] == 2_500_000
    assert first["category"] == "data_science"
    assert set(first["related"]) == {
        "python",
        "aws",
        "sql",
        "machine learning",
        "deep learning",
    }
    assert len(first["related"]) <= 5
    assert second == first

    # One HTTP request, with the credentials and query the builder is meant to send.
    assert mock_get.call_count == 1
    assert mock_get.call_args.args[0] == builder.base_url
    params = mock_get.call_args.kwargs["params"]
    assert params["key"] == "test-key"
    assert params["cx"] == "test-engine"
    assert "Python" in params["q"]
    assert params["num"] == 5
    assert mock_get.call_args.kwargs["timeout"] == 10


def test_rate_limited_search_returns_fallback_and_does_not_cache():
    builder = _builder()

    with patch(
        "app.tasks.skill_taxonomy.requests.get",
        return_value=FakeResponse(429, {"error": "rate limited"}),
    ) as mock_get:
        result = builder.search_skill_relevance("Python")

    assert result == {"relevance_score": 0, "category": "uncategorized", "related": []}
    assert mock_get.call_count == 1
    assert builder.cache == {}
