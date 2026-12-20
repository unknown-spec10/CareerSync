"""Deterministic, offline enrichment helpers for external job postings."""

from __future__ import annotations

import hashlib
import json

from ..resume.extractors import extract_skills
from .classification import dedupe_skills, split_required_optional_text


def _taxonomy_scan(text: str) -> list[str]:
    if not text or not text.strip():
        return []
    # extract_skills returns a one-key result dict; read that key positionally
    # so this module does not hand-unwrap a parsed-record section name.
    result = extract_skills("", fallback_text=text)
    found = next(iter(result.values()), []) or []
    names: list[str] = []
    for entry in found:
        name = entry.get("name") if isinstance(entry, dict) else entry
        if name:
            names.append(str(name))
    return names


def extract_job_skills(description_text: str) -> tuple[list[str], list[str]]:
    """Extract required/optional skill names using the existing offline taxonomy."""
    required_text, optional_text = split_required_optional_text(description_text or "")
    required = _taxonomy_scan(required_text)
    optional = _taxonomy_scan(optional_text) if optional_text.strip() else []
    return dedupe_skills(required, optional)


def skills_payload(names: list[str], *, level: str) -> list[dict[str, str]]:
    return [{"name": name, "level": level} for name in names]


def content_hash(
    title: str,
    description_text: str | None,
    locations: list[str] | None,
    workplace_type: str | None,
    *,
    description_html: str | None = None,
) -> str:
    payload = {
        "title": " ".join(str(title or "").split()),
        "description": " ".join(str(description_text or "").split()),
        "description_html": " ".join(str(description_html or "").split()),
        "locations": [str(loc).strip() for loc in (locations or []) if str(loc).strip()],
        "workplace_type": str(workplace_type or "unknown"),
    }
    encoded = json.dumps(payload, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()
