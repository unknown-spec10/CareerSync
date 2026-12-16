"""
Offline free-form text embedding service.

Uses the shared ONNX Runtime MiniLM encoder (core/minilm_onnx.py) for
embedding generation with a bounded in-memory cache.
Fully offline: no embedding API keys, no network calls.
"""

import logging

import numpy as np

from ..config import settings
from .minilm_onnx import MODEL_NAME as EMBEDDING_MODEL_NAME
from .minilm_onnx import get_encoder, is_available

logger = logging.getLogger(__name__)

# The ONNX stack is importable; weights load lazily on first encode.
EMBEDDING_AVAILABLE = is_available()
if not EMBEDDING_AVAILABLE:
    logger.warning("ONNX Runtime embedding stack not available; MiniLM matching disabled")


class SemanticMatcher:
    """
    Offline free-form text embedder backed by the shared ONNX MiniLM encoder.

    Lazily loads the shared encoder from ``core/minilm_onnx.py`` on first use
    and caches text vectors in memory up to ``settings.EMBEDDING_CACHE_MAX_ITEMS``.
    """

    _instance = None  # Singleton for shared embeddings

    def __new__(cls):
        if cls._instance is None:
            cls._instance = super(SemanticMatcher, cls).__new__(cls)
            cls._instance._initialized = False
        return cls._instance

    def __init__(self):
        if self._initialized:
            return

        self.local_model_available = EMBEDDING_AVAILABLE
        # Offline MiniLM only (legacy Google embedding path removed).
        self.enabled = bool(self.local_model_available)
        self.model = None  # Lazy load
        self.text_embedding_cache = {}  # Cache free-form text embeddings
        self.last_embedding_provider = "unknown"

        if not self.enabled:
            logger.error("Semantic matching disabled: MiniLM is not available")
            return

        self._initialized = True
        logger.info("SemanticMatcher initialized")

    def _cache_text_embedding(self, key: str, value: np.ndarray):
        max_items = max(100, int(settings.EMBEDDING_CACHE_MAX_ITEMS))
        if len(self.text_embedding_cache) >= max_items:
            # FIFO eviction based on insertion order
            first_key = next(iter(self.text_embedding_cache), None)
            if first_key is not None:
                self.text_embedding_cache.pop(first_key, None)
        self.text_embedding_cache[key] = value

    def _ensure_model(self):
        """Lazy load the shared ONNX encoder on first use"""
        if not self.local_model_available:
            raise RuntimeError("MiniLM embeddings are not available")

        if self.model is None:
            try:
                self.model = get_encoder()
                logger.info("Loaded embedding model: %s (ONNX Runtime)", EMBEDDING_MODEL_NAME)
            except Exception as e:
                logger.error(f"Failed to load embedding model: {e}")
                self.local_model_available = False
                raise

    def embed_text(self, text: str) -> tuple[np.ndarray | None, str]:
        """Embed free-form text with the local MiniLM model (offline only)."""
        clean_text = (text or "").strip()
        if not clean_text:
            return None, "empty"

        if clean_text in self.text_embedding_cache:
            return self.text_embedding_cache[clean_text], self.last_embedding_provider

        # Local MiniLM only — no network embedding providers.
        if EMBEDDING_AVAILABLE:
            try:
                self._ensure_model()
                if self.model is not None:
                    vector = np.array(self.model.encode(clean_text), dtype=float)
                    self.last_embedding_provider = "minilm"
                    self._cache_text_embedding(clean_text, vector)
                    return vector, "minilm"
            except Exception as e:
                logger.error("MiniLM embedding failed: %s", e)

        self.last_embedding_provider = "unavailable"
        return None, "unavailable"
