"""Closed role vocabulary for every place a role reaches an AI prompt.

The rule-based parser stores a resume title verbatim in
``normalized.experience[].title``. A title such as
``"Backend Developer Intern — ibArts (Aug 2026 — Present)"`` mixes the role with
an employer and dates. Passing that string to a prompt made the model target
"ibArts" and repeat the employer name throughout generated feedback.

This module is the fix: roles are **classified**, never interpolated.

Contract
--------
:func:`resolve_role` returns only a member of :data:`CANONICAL_ROLES`. It never
returns caller-supplied text — not a slice of it, not a cleaned-up version of
it. Consequently arbitrary employer names, dates, page markers, PII and odd
title formats cannot reach a prompt through a role value. Unknown or empty
input collapses to :data:`DEFAULT_ROLE`.

Matching is deliberately generous: the input is folded to lower case and every
punctuation/symbol (including Unicode dashes, slashes, commas and brackets) is
turned into a space, then fixed aliases are matched with word boundaries
(``\\bswe\\b``), never as raw substrings — "Sweden" and "answer" do not contain
"SWE". Nothing is extracted, split on "at"/"—" or otherwise assumed to be a
format-specific delimiter. Seniority prefixes ("Sr.", "Junior", "Lead") and
trailing employer/date text are harmless because they are simply ignored by
the lookup.

Explicit precedence, checked in this order:
  1. composite/full-stack roles  → Software Engineer
  2. frontend / UI / React roles  → Frontend Developer
  3. backend / server-side roles  → Backend Developer
  4. data / ML / AI roles         → Data Scientist
  5. generic software roles (SDE, SWE, developer, programmer) → Software Engineer
  6. no match                    → General

So "Full-Stack Backend Developer" is Software Engineer (composite wins), while
"Frontend / Backend Engineer" is Frontend Developer (first narrow family wins).
The trade-off is intentional: a company whose name contains an alias can bias
the classification, but it can never leak into a prompt.

This module is pure standard-library Python: no LLM, no network, no database.
"""

from __future__ import annotations

import re
import unicodedata
from typing import Optional, Tuple

# The fixed whitelist of canonical roles. Historically these were exactly
# the keys of the retired offline question bank; they remain the only values
# a prompt may see (resume/AI-Guru role resolution).
CANONICAL_ROLES: Tuple[str, ...] = (
    "Software Engineer",
    "Frontend Developer",
    "Backend Developer",
    "Data Scientist",
    "General",
)

# Safe default for empty, unknown or unclassifiable input. The app is not
# software-engineering-only: "Product Manager" or an employer name is classified
# as General rather than silently assumed to be an engineer. General is a
# canonical role with its own fallback-question bank entry, so downstream
# callers still have a usable answer without inventing text.
DEFAULT_ROLE = "General"

# (alias, canonical role) in EXPLICIT precedence order — see the module
# docstring. Composite roles come first; the generic "developer" family last.
_ALIASES: Tuple[Tuple[str, str], ...] = (
    ("full stack", "Software Engineer"),
    ("fullstack", "Software Engineer"),
    ("frontend", "Frontend Developer"),
    ("front end", "Frontend Developer"),
    ("ui engineer", "Frontend Developer"),
    ("ui developer", "Frontend Developer"),
    ("react developer", "Frontend Developer"),
    ("react engineer", "Frontend Developer"),
    ("backend", "Backend Developer"),
    ("back end", "Backend Developer"),
    ("server side", "Backend Developer"),
    ("data scientist", "Data Scientist"),
    ("data science", "Data Scientist"),
    ("data engineer", "Data Scientist"),
    ("machine learning engineer", "Data Scientist"),
    ("machine learning", "Data Scientist"),
    ("ml engineer", "Data Scientist"),
    ("ai ml", "Data Scientist"),
    ("ai engineer", "Data Scientist"),
    ("deep learning", "Data Scientist"),
    ("nlp engineer", "Data Scientist"),
    ("sde", "Software Engineer"),
    ("swe", "Software Engineer"),
    ("software engineer", "Software Engineer"),
    ("software developer", "Software Engineer"),
    ("application developer", "Software Engineer"),
    ("programmer", "Software Engineer"),
    ("developer", "Software Engineer"),
)


def _normalize(value: Optional[str]) -> str:
    """Fold case/accents and turn all punctuation into spaces; never extract."""
    if not isinstance(value, str):
        return ""
    folded = unicodedata.normalize("NFKD", value).casefold()
    return " ".join("".join(ch if ch.isalnum() else " " for ch in folded).split())


def resolve_role(value: Optional[str]) -> str:
    """Classify ``value`` into one canonical role; never return ``value``.

    Idempotent by construction: every canonical output either matches its own
    alias or falls back to :data:`DEFAULT_ROLE` (which is itself canonical), so
    a second call cannot change the answer.
    """
    normalized = _normalize(value)
    if not normalized:
        return DEFAULT_ROLE
    for alias, canonical in _ALIASES:
        # Word boundaries, not raw substrings: "swe" must not match "Sweden"
        # or "answer". `_normalize` leaves only alphanumerics and spaces.
        if re.search(rf"(?<!\w){re.escape(alias)}(?!\w)", normalized):
            return canonical
    return DEFAULT_ROLE
