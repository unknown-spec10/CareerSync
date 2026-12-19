"""LinkedIn profile PDF export parser.

Reuses the existing PDF text extraction (`ingest.PdfTextExtractor` / `ingest_resume`)
and deterministic section extractors (`extractors.py`) with LinkedIn PDF heading
normalization (`Contact`, `Top Skills`, `Summary`, `Experience`, `Education`,
`Certifications`, `Languages`) to populate `LLMParsedRecord.normalized`.
"""

from __future__ import annotations

import os
import re
import tempfile
from dataclasses import dataclass
from typing import Any

from . import profile_view
from .extractors import (
    extract_contact,
    extract_education,
    extract_experience,
    extract_extras,
    extract_projects,
    extract_skills,
    extract_summary,
)
from .ingest import PdfTextExtractor, PdfTooLargeError, ingest_resume
from .segmenter import split_sections

_PAGE_FOOTER_RE = re.compile(r"^\s*Page\s+\d+\s+of\s+\d+\s*$", re.IGNORECASE)
_LINKEDIN_HEADING_MAP: dict[str, str] = {
    "contact": "contact",
    "top skills": "skills",
    "skills": "skills",
    "summary": "summary",
    "about": "summary",
    "experience": "experience",
    "education": "education",
    "certifications": "certifications",
    "licenses & certifications": "certifications",
    "projects": "projects",
    "languages": "extras",
    "honors-awards": "extras",
    "honors & awards": "extras",
    "publications": "extras",
}
_SECTION_FIELDS = (
    "contact",
    "summary",
    "skills",
    "experience",
    "education",
    "projects",
    "certifications",
    "extras",
)


@dataclass
class _LinkedInSections:
    contact: str = ""
    summary: str = ""
    skills: str = ""
    experience: str = ""
    education: str = ""
    projects: str = ""
    certifications: str = ""
    extras: str = ""


def _normalize_linkedin_text(raw_text: str) -> str:
    """Strip LinkedIn page footers and normalize line breaks."""
    lines: list[str] = []
    for raw_line in (raw_text or "").replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        stripped = raw_line.strip()
        if _PAGE_FOOTER_RE.match(stripped):
            continue
        lines.append(stripped)
    return "\n".join(lines).strip()


def _split_linkedin_sections(text: str) -> _LinkedInSections:
    """Bucket lines under LinkedIn PDF headings; fall back to generic segmenter when needed."""
    buckets: dict[str, list[str]] = {field: [] for field in _SECTION_FIELDS}
    current = "contact"
    matched_headings = 0

    for line in text.split("\n"):
        key = re.sub(r"[:\-–—]+$", "", line.strip()).strip().lower()
        if key in _LINKEDIN_HEADING_MAP:
            current = _LINKEDIN_HEADING_MAP[key]
            matched_headings += 1
            continue
        buckets[current].append(line)

    if matched_headings < 2:
        generic = split_sections(text)
        result = _LinkedInSections()
        for field in _SECTION_FIELDS:
            if field == "summary":
                result.summary = extract_summary(text)
            else:
                setattr(result, field, generic.get(field, ""))
        return result

    return _LinkedInSections(
        **{field: "\n".join(buckets[field]).strip() for field in _SECTION_FIELDS}
    )


def parse_linkedin_pdf_bytes(pdf_bytes: bytes) -> dict[str, Any]:
    """Extract structured ``LLMParsedRecord.normalized`` fields from LinkedIn PDF bytes."""
    tmp_path: str | None = None
    try:
        with tempfile.NamedTemporaryFile(suffix=".pdf", delete=False) as handle:
            handle.write(pdf_bytes)
            tmp_path = handle.name

        raw_text = ""
        try:
            ingested = ingest_resume(tmp_path)
            raw_text = ingested.raw_text or ""
        except PdfTooLargeError:
            raise
        except Exception:
            raw_text = ""

        if len(raw_text.strip()) < 30:
            raw_text = PdfTextExtractor().extract_text(tmp_path) or raw_text
    finally:
        if tmp_path and os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass

    cleaned = _normalize_linkedin_text(raw_text)
    if not cleaned or len(cleaned) < 20:
        raise ValueError(
            "Could not extract readable text from this LinkedIn PDF. "
            "Export your profile using LinkedIn's 'Save to PDF' option and try again."
        )

    sections = _split_linkedin_sections(cleaned)

    # Contact block: combine explicit Contact section with top header lines (LinkedIn places
    # name + headline at the top of the main column, and email/phone/URLs under Contact).
    header_preview = "\n".join(cleaned.splitlines()[:12])
    contact_blob = f"{sections.contact}\n{header_preview}".strip()
    contact = extract_contact(contact_blob)

    education_entries = profile_view.education(extract_education(sections.education))
    experience_entries = profile_view.experience(extract_experience(sections.experience))
    skill_entries = profile_view.skill_entries(
        extract_skills(sections.skills, fallback_text=cleaned)
    )
    project_entries = profile_view.projects(extract_projects(sections.projects))

    summary_text = sections.summary or extract_summary(cleaned)
    extras = extract_extras(sections.certifications, sections.extras, summary_text)

    normalized: dict[str, Any] = {
        "personal": {
            "name": contact.get("name"),
            "email": contact.get("email"),
            "phone": contact.get("phone"),
            "location": contact.get("location"),
            "linkedin_url": contact.get("linkedin_url"),
            "github_url": contact.get("github_url"),
            "portfolio_url": contact.get("portfolio_url"),
        },
        "summary": summary_text or None,
        "education": education_entries,
        "experience": experience_entries,
        "skills": skill_entries,
        "projects": project_entries,
        "certifications": extras.get("certifications") or [],
        "awards": extras.get("awards") or [],
        "languages_spoken": extras.get("languages_spoken") or [],
        "publications": extras.get("publications") or [],
        "volunteer": extras.get("volunteer") or [],
    }
    return normalized
