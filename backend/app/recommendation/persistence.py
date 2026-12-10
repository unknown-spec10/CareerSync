"""Persistence-side helpers for the recommendation pipeline.

``fetch_interview_score`` reads the live interview domain's ``LiveSession``
table — a cross-domain read that belongs at the boundary, not inside the
scorer stage. It lives here so ``ranking`` (stage 2) and ``reranking``
(stage 3) can share the one owner without importing each other.

At the Phase 5 cutover this delegating reader replaced the legacy
completed-session read: the score is the latest READY live session's
``overall_score`` (already mapped 0.0–1.0 from the debrief rubric at
finalize). Scored sessions from the retired written flow no longer count.

The bounded null-explanation retry that used to live here is gone: stage 3 now
attaches the deterministic offline sentence to every entry, so the pipeline
no longer persists a NULL explanation and there is nothing to repair after insert.
That retry also re-bought LLM explanations for rows 6+ on every generation, which
is why it was removed rather than moved to a worker.

This module imports neither ``ranking`` nor ``reranking``, which keeps the
dependency graph one-directional: stages -> persistence.
"""
import logging
from typing import Optional

from sqlalchemy.orm import Session

from ..live_interview.adapters import fetch_live_interview_score

logger = logging.getLogger(__name__)


def fetch_interview_score(db: Session, applicant_id: int) -> Optional[float]:
    """Latest completed live-interview score normalized to 0.0 - 1.0, or None."""
    return fetch_live_interview_score(db, applicant_id)
