"""Recommendation module for student job matching (staged pipeline).

Import-free on purpose: importing `app.recommendation` must not drag the
pipeline (scikit-learn, embeddings, onnxruntime) into a process that only
wants a leaf module such as `app.recommendation.scorers.temporal_scorer`.
The public facade names resolve lazily on first attribute access (PEP 562),
so `from app.recommendation import get_recommendations` still works while a
plain `import app.recommendation` stays cheap and import-order safe.
"""
from importlib import import_module
from typing import Any

__all__ = ["RecommendationService", "RecommendationFacade", "get_recommendations"]

_FACADE_ATTRS = frozenset(__all__)


def __getattr__(name: str) -> Any:
    """Resolve the shared facade lazily, then cache it in the module globals."""
    if name in _FACADE_ATTRS:
        value = getattr(import_module(".service", __name__), name)
        globals()[name] = value
        return value
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
