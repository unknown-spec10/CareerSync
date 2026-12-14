"""Score-scale policy shared by the pipeline and the single-row writer.

The ranking pipeline works in 0.0 - 1.0 final scores; the API and the database
store a 0 - 100 ``score``. That conversion used to be a per-run min-max rescale
(``normalize_display_scores``), which forced the best entry of every run to exactly
100 — so a weak candidate's top match advertised a perfect fit, and the same job
scored differently in two runs with different competitor sets.

``display_score`` is a fixed, monotonic, piecewise-linear curve over the absolute
final score. It is comparable across runs, and the anchors are the one place to
tune how generous the scale reads. The anchors were chosen against the observed
final-score range of the golden fixtures (0.26 - 0.77): a weak top match lands in
the low 40s, a solid one around 60, a strong one in the low 90s.

This module is a leaf (no pipeline imports) so both stage 2
(``ranking.ensure_applicant_job_recommendation``) and stage 3
(``reranking.persist_recommendations``) can use it without an import cycle.
"""

from typing import Tuple

# (final_score, display_score) pairs; x strictly increasing, x=1.0 is present.
DISPLAY_SCORE_ANCHORS: Tuple[Tuple[float, float], ...] = (
    (0.00, 0.0),
    (0.20, 35.0),
    (0.35, 50.0),
    (0.50, 65.0),
    (0.65, 80.0),
    (0.80, 92.0),
    (1.00, 100.0),
)


def display_score(final_score: float) -> float:
    """Map an internal 0.0 - 1.0 final score to a stable 0 - 100 display score.

    Monotonic non-decreasing, clamped at both ends, rounded to two decimals.
    ``None`` or an unreadable value maps to 0.0 rather than raising: a display
    value must never be the reason a generation fails.
    """
    try:
        value = float(final_score)
    except (TypeError, ValueError):
        return 0.0
    if value <= DISPLAY_SCORE_ANCHORS[0][0]:
        return DISPLAY_SCORE_ANCHORS[0][1]
    if value >= DISPLAY_SCORE_ANCHORS[-1][0]:
        return DISPLAY_SCORE_ANCHORS[-1][1]
    for (x0, y0), (x1, y1) in zip(DISPLAY_SCORE_ANCHORS, DISPLAY_SCORE_ANCHORS[1:]):
        if value <= x1:
            span = x1 - x0
            if span <= 0:
                return round(y1, 2)
            return round(y0 + (value - x0) / span * (y1 - y0), 2)
    return round(DISPLAY_SCORE_ANCHORS[-1][1], 2)


__all__ = ["DISPLAY_SCORE_ANCHORS", "display_score"]
