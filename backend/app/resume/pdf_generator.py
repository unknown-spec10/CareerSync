"""Server-side ATS-friendly PDF resume generator using ReportLab.

Produces selectable-text, single-column PDFs with standard built-in PDF fonts
so ATS parsers extract every section cleanly across Linux and Windows without
requiring a headless browser or native Cairo/Pango libraries.
"""

from __future__ import annotations

import io
import re
from dataclasses import dataclass
from typing import Any
from xml.sax.saxutils import escape

from reportlab.lib import colors
from reportlab.lib.enums import TA_CENTER, TA_LEFT
from reportlab.lib.pagesizes import LETTER
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import inch
from reportlab.platypus import HRFlowable, Paragraph, SimpleDocTemplate, Spacer

from . import profile_view

VALID_TEMPLATES = ("classic", "technical", "clean_modern")
DEFAULT_TEMPLATE = "classic"

_CONTROL_CHARS_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
_BULLET_PREFIX_RE = re.compile(r"^\s*[-•*·▪◦►»]+\s*")


@dataclass(frozen=True)
class ResumeDataView:
    """Normalized, override-merged resume fields ready for PDF rendering."""

    name: str
    email: str
    phone: str
    location: str
    linkedin_url: str
    github_url: str
    portfolio_url: str
    summary: str
    skills: list[str]
    experience: list[dict[str, Any]]
    education: list[dict[str, Any]]
    projects: list[dict[str, Any]]
    certifications: list[str]


def _clean_text(value: Any) -> str:
    if value is None:
        return ""
    text = _CONTROL_CHARS_RE.sub("", str(value))
    return " ".join(text.split()).strip()


def _xml_safe(value: Any) -> str:
    return escape(_clean_text(value))


def _format_date_range(start: Any, end: Any) -> str:
    s = _clean_text(start)
    e = _clean_text(end)
    if s and e:
        return f"{s} – {e}"
    return s or e


def _extract_bullets(entry: dict[str, Any]) -> list[str]:
    bullets: list[str] = []
    raw_resp = entry.get("responsibilities")
    if isinstance(raw_resp, list):
        for item in raw_resp:
            cleaned = _BULLET_PREFIX_RE.sub("", _clean_text(item))
            if cleaned:
                bullets.append(cleaned)
    elif isinstance(raw_resp, str) and raw_resp.strip():
        for line in raw_resp.splitlines():
            cleaned = _BULLET_PREFIX_RE.sub("", _clean_text(line))
            if cleaned:
                bullets.append(cleaned)

    if not bullets:
        raw_desc = entry.get("description")
        if isinstance(raw_desc, str) and raw_desc.strip():
            for line in raw_desc.splitlines():
                cleaned = _BULLET_PREFIX_RE.sub("", _clean_text(line))
                if cleaned:
                    bullets.append(cleaned)
    return bullets


def _normalize_certifications(raw_certs: Any) -> list[str]:
    if not isinstance(raw_certs, list):
        return []
    out: list[str] = []
    for item in raw_certs:
        if isinstance(item, dict):
            title = _clean_text(item.get("name") or item.get("title") or "")
            issuer = _clean_text(item.get("issuer") or item.get("organization") or "")
            year = _clean_text(item.get("date") or item.get("year") or "")
            parts = [p for p in (title, issuer, year) if p]
            if parts:
                out.append(" — ".join(parts))
        else:
            cleaned = _clean_text(item)
            if cleaned:
                out.append(cleaned)
    return out


def build_resume_view(
    record: Any,
    *,
    fallback_personal: dict[str, Any] | None = None,
    overrides: Any | None = None,
) -> ResumeDataView:
    """Merge ``LLMParsedRecord.normalized`` with fallback user info and optional overrides."""
    base_personal = dict(profile_view.personal(record))
    if fallback_personal:
        for field in (
            "name",
            "email",
            "phone",
            "location",
            "linkedin_url",
            "github_url",
            "portfolio_url",
        ):
            if not base_personal.get(field) and fallback_personal.get(field):
                base_personal[field] = fallback_personal[field]

    override_personal = getattr(overrides, "personal", None) if overrides is not None else None
    if override_personal is not None:
        for field in ("name", "email", "phone", "location"):
            val = getattr(override_personal, field, None)
            if val is not None:
                base_personal[field] = val

    normalized = profile_view.normalized_of(record)
    summary_val = normalized.get("summary")
    if overrides is not None and getattr(overrides, "summary", None) is not None:
        summary_val = overrides.summary

    override_skills = getattr(overrides, "skills", None) if overrides is not None else None
    if override_skills is not None:
        skills_list = profile_view.skill_names(override_skills)
    else:
        skills_list = profile_view.skills(record)

    override_exp = getattr(overrides, "experience", None) if overrides is not None else None
    if override_exp is not None:
        experience_list = [
            item.model_dump(exclude_none=True) if hasattr(item, "model_dump") else dict(item)
            for item in override_exp
        ]
    else:
        experience_list = profile_view.experience(record)

    override_edu = getattr(overrides, "education", None) if overrides is not None else None
    if override_edu is not None:
        education_list = [
            item.model_dump(exclude_none=True) if hasattr(item, "model_dump") else dict(item)
            for item in override_edu
        ]
    else:
        education_list = profile_view.education(record)

    override_proj = getattr(overrides, "projects", None) if overrides is not None else None
    if override_proj is not None:
        projects_list = [dict(item) for item in override_proj if isinstance(item, dict)]
    else:
        projects_list = profile_view.projects(record)

    override_certs = getattr(overrides, "certifications", None) if overrides is not None else None
    raw_certs = override_certs if override_certs is not None else normalized.get("certifications")
    certifications_list = _normalize_certifications(raw_certs)

    return ResumeDataView(
        name=_clean_text(base_personal.get("name")) or "Candidate Resume",
        email=_clean_text(base_personal.get("email")),
        phone=_clean_text(base_personal.get("phone")),
        location=_clean_text(base_personal.get("location") or profile_view.location(record)),
        linkedin_url=_clean_text(base_personal.get("linkedin_url")),
        github_url=_clean_text(base_personal.get("github_url")),
        portfolio_url=_clean_text(base_personal.get("portfolio_url")),
        summary=_clean_text(summary_val),
        skills=skills_list,
        experience=experience_list,
        education=education_list,
        projects=projects_list,
        certifications=certifications_list,
    )


def _template_styles(template: str) -> dict[str, Any]:
    if template == "classic":
        accent = colors.HexColor("#111827")
        muted = colors.HexColor("#4B5563")
        rule = colors.HexColor("#111827")
        return {
            "name": ParagraphStyle(
                "ClassicName",
                fontName="Times-Bold",
                fontSize=19,
                leading=23,
                alignment=TA_CENTER,
                textColor=accent,
                spaceAfter=3,
            ),
            "contact": ParagraphStyle(
                "ClassicContact",
                fontName="Times-Roman",
                fontSize=9.5,
                leading=13,
                alignment=TA_CENTER,
                textColor=muted,
                spaceAfter=8,
            ),
            "section": ParagraphStyle(
                "ClassicSection",
                fontName="Times-Bold",
                fontSize=11,
                leading=14,
                textColor=accent,
                spaceBefore=10,
                spaceAfter=3,
            ),
            "item_title": ParagraphStyle(
                "ClassicItemTitle",
                fontName="Times-Bold",
                fontSize=10.5,
                leading=13.5,
                textColor=accent,
                spaceBefore=5,
                spaceAfter=1,
            ),
            "item_meta": ParagraphStyle(
                "ClassicItemMeta",
                fontName="Times-Italic",
                fontSize=9.5,
                leading=12.5,
                textColor=muted,
                spaceAfter=2,
            ),
            "body": ParagraphStyle(
                "ClassicBody",
                fontName="Times-Roman",
                fontSize=10,
                leading=13.5,
                textColor=accent,
                spaceAfter=3,
            ),
            "bullet": ParagraphStyle(
                "ClassicBullet",
                fontName="Times-Roman",
                fontSize=9.8,
                leading=13.2,
                leftIndent=14,
                firstLineIndent=-8,
                textColor=accent,
                spaceAfter=2,
            ),
            "rule_color": rule,
            "rule_thickness": 0.75,
            "section_order": (
                "summary",
                "education",
                "experience",
                "projects",
                "skills",
                "certifications",
            ),
        }

    if template == "technical":
        accent = colors.HexColor("#0F172A")
        heading = colors.HexColor("#1E3A8A")
        muted = colors.HexColor("#475569")
        return {
            "name": ParagraphStyle(
                "TechName",
                fontName="Helvetica-Bold",
                fontSize=17,
                leading=21,
                alignment=TA_LEFT,
                textColor=accent,
                spaceAfter=2,
            ),
            "contact": ParagraphStyle(
                "TechContact",
                fontName="Courier",
                fontSize=8.5,
                leading=12,
                alignment=TA_LEFT,
                textColor=muted,
                spaceAfter=8,
            ),
            "section": ParagraphStyle(
                "TechSection",
                fontName="Helvetica-Bold",
                fontSize=10.5,
                leading=13,
                textColor=heading,
                spaceBefore=9,
                spaceAfter=3,
            ),
            "item_title": ParagraphStyle(
                "TechItemTitle",
                fontName="Helvetica-Bold",
                fontSize=10,
                leading=13,
                textColor=accent,
                spaceBefore=5,
                spaceAfter=1,
            ),
            "item_meta": ParagraphStyle(
                "TechItemMeta",
                fontName="Helvetica-Oblique",
                fontSize=9,
                leading=12,
                textColor=muted,
                spaceAfter=2,
            ),
            "body": ParagraphStyle(
                "TechBody",
                fontName="Helvetica",
                fontSize=9.5,
                leading=13,
                textColor=accent,
                spaceAfter=3,
            ),
            "bullet": ParagraphStyle(
                "TechBullet",
                fontName="Helvetica",
                fontSize=9.3,
                leading=12.8,
                leftIndent=14,
                firstLineIndent=-8,
                textColor=accent,
                spaceAfter=2,
            ),
            "rule_color": colors.HexColor("#CBD5E1"),
            "rule_thickness": 0.6,
            "section_order": (
                "summary",
                "skills",
                "experience",
                "projects",
                "education",
                "certifications",
            ),
        }

    # clean_modern
    accent = colors.HexColor("#111827")
    heading = colors.HexColor("#0F766E")
    muted = colors.HexColor("#4B5563")
    return {
        "name": ParagraphStyle(
            "ModernName",
            fontName="Helvetica-Bold",
            fontSize=19,
            leading=23,
            alignment=TA_LEFT,
            textColor=accent,
            spaceAfter=3,
        ),
        "contact": ParagraphStyle(
            "ModernContact",
            fontName="Helvetica",
            fontSize=9.2,
            leading=13,
            alignment=TA_LEFT,
            textColor=muted,
            spaceAfter=9,
        ),
        "section": ParagraphStyle(
            "ModernSection",
            fontName="Helvetica-Bold",
            fontSize=10.5,
            leading=14,
            textColor=heading,
            spaceBefore=11,
            spaceAfter=3,
        ),
        "item_title": ParagraphStyle(
            "ModernItemTitle",
            fontName="Helvetica-Bold",
            fontSize=10.2,
            leading=13.5,
            textColor=accent,
            spaceBefore=5,
            spaceAfter=1,
        ),
        "item_meta": ParagraphStyle(
            "ModernItemMeta",
            fontName="Helvetica",
            fontSize=9.2,
            leading=12.5,
            textColor=muted,
            spaceAfter=2,
        ),
        "body": ParagraphStyle(
            "ModernBody",
            fontName="Helvetica",
            fontSize=9.8,
            leading=13.8,
            textColor=accent,
            spaceAfter=3,
        ),
        "bullet": ParagraphStyle(
            "ModernBullet",
            fontName="Helvetica",
            fontSize=9.6,
            leading=13.4,
            leftIndent=14,
            firstLineIndent=-8,
            textColor=accent,
            spaceAfter=2.5,
        ),
        "rule_color": colors.HexColor("#99F6E4"),
        "rule_thickness": 1.0,
        "section_order": (
            "summary",
            "experience",
            "projects",
            "skills",
            "education",
            "certifications",
        ),
    }


def _append_section_header(story: list[Any], title: str, styles: dict[str, Any]) -> None:
    story.append(Paragraph(_xml_safe(title.upper()), styles["section"]))
    story.append(
        HRFlowable(
            width="100%",
            thickness=styles["rule_thickness"],
            color=styles["rule_color"],
            spaceBefore=0,
            spaceAfter=4,
        )
    )


def generate_resume_pdf(
    record: Any,
    *,
    template: str = DEFAULT_TEMPLATE,
    fallback_personal: dict[str, Any] | None = None,
    overrides: Any | None = None,
) -> bytes:
    """Render structured profile data into a selectable-text ATS PDF."""
    resolved_template = (template or DEFAULT_TEMPLATE).strip().lower()
    if resolved_template not in VALID_TEMPLATES:
        raise ValueError(
            f"Unsupported template '{template}'. Choose from: {', '.join(VALID_TEMPLATES)}."
        )

    view = build_resume_view(record, fallback_personal=fallback_personal, overrides=overrides)
    styles = _template_styles(resolved_template)

    buffer = io.BytesIO()
    doc = SimpleDocTemplate(
        buffer,
        pagesize=LETTER,
        leftMargin=0.65 * inch,
        rightMargin=0.65 * inch,
        topMargin=0.6 * inch,
        bottomMargin=0.6 * inch,
        title=f"{view.name} - Resume",
        author=view.name,
    )

    story: list[Any] = []

    # Header block
    story.append(Paragraph(_xml_safe(view.name), styles["name"]))
    contact_parts = [
        p
        for p in (
            view.email,
            view.phone,
            view.location,
            view.linkedin_url,
            view.github_url,
            view.portfolio_url,
        )
        if p
    ]
    if contact_parts:
        story.append(Paragraph(_xml_safe("  |  ".join(contact_parts)), styles["contact"]))

    # Sections in template order
    for section_key in styles["section_order"]:
        if section_key == "summary" and view.summary:
            _append_section_header(story, "Summary", styles)
            story.append(Paragraph(_xml_safe(view.summary), styles["body"]))

        elif section_key == "skills" and view.skills:
            _append_section_header(story, "Skills", styles)
            story.append(Paragraph(_xml_safe(", ".join(view.skills)), styles["body"]))

        elif section_key == "experience" and view.experience:
            _append_section_header(story, "Experience", styles)
            for exp in view.experience:
                title = _clean_text(exp.get("title"))
                company = _clean_text(exp.get("company"))
                headline = " — ".join(p for p in (title, company) if p)
                if headline:
                    story.append(Paragraph(_xml_safe(headline), styles["item_title"]))
                dates = _format_date_range(exp.get("start_date"), exp.get("end_date"))
                loc = _clean_text(exp.get("location"))
                meta = "  |  ".join(p for p in (dates, loc) if p)
                if meta:
                    story.append(Paragraph(_xml_safe(meta), styles["item_meta"]))
                for bullet in _extract_bullets(exp):
                    story.append(Paragraph(f"•  {_xml_safe(bullet)}", styles["bullet"]))

        elif section_key == "education" and view.education:
            _append_section_header(story, "Education", styles)
            for edu in view.education:
                institution = _clean_text(edu.get("institution"))
                degree = _clean_text(edu.get("degree"))
                field = _clean_text(edu.get("field"))
                degree_line = " in ".join(p for p in (degree, field) if p)
                headline = " — ".join(p for p in (institution, degree_line) if p)
                if headline:
                    story.append(Paragraph(_xml_safe(headline), styles["item_title"]))
                dates = _format_date_range(
                    edu.get("start_date") or edu.get("start_year"),
                    edu.get("end_date") or edu.get("end_year"),
                )
                grade = _clean_text(edu.get("cgpa") or edu.get("grade"))
                grade_str = f"GPA/Grade: {grade}" if grade else ""
                meta = "  |  ".join(p for p in (dates, grade_str) if p)
                if meta:
                    story.append(Paragraph(_xml_safe(meta), styles["item_meta"]))
                desc = _clean_text(edu.get("description"))
                if desc:
                    story.append(Paragraph(_xml_safe(desc), styles["body"]))

        elif section_key == "projects" and view.projects:
            _append_section_header(story, "Projects", styles)
            for proj in view.projects:
                proj_name = _clean_text(proj.get("name"))
                proj_url = _clean_text(proj.get("url") or proj.get("link"))
                headline = "  |  ".join(p for p in (proj_name, proj_url) if p)
                if headline:
                    story.append(Paragraph(_xml_safe(headline), styles["item_title"]))
                tech = proj.get("tech_stack")
                tech_str = (
                    f"Tech: {', '.join(_clean_text(t) for t in tech if _clean_text(t))}"
                    if isinstance(tech, list) and tech
                    else ""
                )
                dates = _format_date_range(proj.get("start_date"), proj.get("end_date"))
                meta = "  |  ".join(p for p in (dates, tech_str) if p)
                if meta:
                    story.append(Paragraph(_xml_safe(meta), styles["item_meta"]))
                desc = _clean_text(proj.get("description"))
                if desc:
                    story.append(Paragraph(f"•  {_xml_safe(desc)}", styles["bullet"]))

        elif section_key == "certifications" and view.certifications:
            _append_section_header(story, "Certifications", styles)
            for cert in view.certifications:
                story.append(Paragraph(f"•  {_xml_safe(cert)}", styles["bullet"]))

    if len(story) <= 2:
        story.append(Spacer(1, 8))
        story.append(
            Paragraph(
                _xml_safe("Profile details are being updated in CareerSync."),
                styles["body"],
            )
        )

    doc.build(story)
    return buffer.getvalue()
