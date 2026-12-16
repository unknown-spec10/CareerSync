"""Persistence-side helpers for the recommendation pipeline.

``fetch_interview_score`` reads the live interview domain's ``LiveSession``
table — a cross-domain read that belongs at the boundary, not inside the
scorer stage. It lives here so ``ranking`` (stage 2) and ``reranking``
(stage 3) can share the one owner without importing each other.

At the Phase 5 cutover this delegating reader replaced the legacy
completed-session read: the score is the latest READY live session's
``overall_score`` (already mapped 0.0–1.0 from the debrief rubric at
finalize). Scored sessions from the retired written flow no longer count.

This module imports neither ``ranking`` nor ``reranking``, which keeps the
dependency graph one-directional: stages -> persistence.
"""

from sqlalchemy.orm import Session

from ..live_interview.adapters import fetch_live_interview_score


def fetch_interview_score(db: Session, applicant_id: int) -> float | None:
    """Latest completed live-interview score normalized to 0.0 - 1.0, or None."""
    return fetch_live_interview_score(db, applicant_id)
