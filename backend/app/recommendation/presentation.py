"""Presentation-cut contract for recommendation responses (response shape only).

Leaf module on purpose: the API router serves the split on every request, and a
GET only reads persisted rows, so importing it must not drag the ranking
pipeline (scikit-learn, onnxruntime) into a cold start. The pipeline itself
stays behind `app.recommendation.service`, imported when a handler generates
rows.
"""

from typing import Any, Dict, List

from ..config import settings

PRESENT_PURPOSES = ("jobs", "skill_gaps", "digest", "browse")
# JobsPage browsing reuses the purpose param for a wider top slice.
PRESENT_TOP_N_BY_PURPOSE = {"browse": 20}
MORE_MATCHES_DEFAULT_LIMIT = 50
MORE_MATCHES_MAX_LIMIT = 100

# The most recommendation rows one applicant may have persisted, and therefore
# the most the API can return. Retrieval already caps candidates at
# RETRIEVAL_TOP_K (100), so this changes nothing today; it is declared here so a
# retrieval change or a table written by an older build cannot silently inflate
# the payload (each shaped entry carries the job description: ~4.7 KB).
MAX_PERSISTED_RECOMMENDATIONS = 100


def present_top_n(purpose: str) -> int:
    """Top-slice size for `recommended` (counts come from the API, not the UI)."""
    if purpose in PRESENT_TOP_N_BY_PURPOSE:
        return PRESENT_TOP_N_BY_PURPOSE[purpose]
    return settings.MAX_RECOMMENDATIONS or 10


def split_present(
    items: List[Dict[str, Any]],
    purpose: str = "jobs",
    more_offset: int = 0,
    more_limit: int = MORE_MATCHES_DEFAULT_LIMIT,
) -> Dict[str, Any]:
    """Split shaped entries into `recommended` + paged `more_matches`."""
    top_n = present_top_n(purpose)
    try:
        offset = max(0, int(more_offset or 0))
    except (TypeError, ValueError):
        offset = 0
    try:
        limit = int(more_limit if more_limit is not None else MORE_MATCHES_DEFAULT_LIMIT)
    except (TypeError, ValueError):
        limit = MORE_MATCHES_DEFAULT_LIMIT
    limit = max(0, min(limit, MORE_MATCHES_MAX_LIMIT))
    recommended = list(items[:top_n])
    rest = list(items[top_n:])
    return {
        "recommended": recommended,
        "more_matches": rest[offset : offset + limit],
        "total": len(items),
        "recommended_count": len(recommended),
        "more_total": len(rest),
        "more_offset": offset,
        "more_limit": limit,
    }
