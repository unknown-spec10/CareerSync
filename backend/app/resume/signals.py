"""Shared, dependency-free signals for the deterministic resume parser boundary.

`file_type_router` and `ingest` need the same three pieces: the resume-type
enum, the three zero-cost `ROUTER_THRESHOLDS` signals, and the unicode-
preserving whitespace cleanup. They live here so that neither module imports
the other: `ingest` used to import `ResumeType` from `file_type_router` while
`file_type_router.extract()` imported `ingest_resume` from `ingest`, which made
the pair mutually dependent.

Nothing here parses a file: no LLM, no network, no pdfplumber import. Behaviour
of the helpers is byte-identical to the copies they replace.
"""
import re
from enum import Enum
from typing import Tuple

from ..config import ROUTER_THRESHOLDS


class ResumeType(str, Enum):
    TEXT    = "text"    # Type A — clean ATS-friendly PDF
    VISUAL  = "visual"  # Type B — designed/multi-column PDF
    SCANNED = "scanned" # Type C — image-only / scanned PDF


def router_thresholds() -> Tuple[int, float]:
    """The two configurable detection thresholds: (min_chars_per_page, ws_limit)."""
    return (
        ROUTER_THRESHOLDS.get("min_chars_per_page", 200),
        ROUTER_THRESHOLDS.get("whitespace_ratio_limit", 0.40),
    )


def classify_resume_type(avg_chars: float, has_images: bool, ws_ratio: float) -> ResumeType:
    """The three detection signals, in the same order both callers used.

    chars/page floor -> scanned, embedded images -> visual, whitespace ratio ->
    visual, otherwise text.
    """
    min_chars, ws_limit = router_thresholds()
    if avg_chars < min_chars:
        return ResumeType.SCANNED
    if has_images:
        return ResumeType.VISUAL
    if ws_ratio > ws_limit:
        return ResumeType.VISUAL
    return ResumeType.TEXT


def clean_resume_text(text: str) -> str:
    """Normalize whitespace and remove non-ASCII control characters."""
    s = text.replace("\r", "\n")
    s = re.sub(r"\n{3,}", "\n\n", s)
    s = re.sub(r"[^\x09\x0A\x0D\x20-\x7E\u00A0-\uFFFF]", " ", s)
    return s.strip()
