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
VALID_SECTION_KEYS = (
    "summary",
    "skills",
    "experience",
    "projects",
    "education",
    "certifications",
)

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


@dataclass(frozen=True)
class _TemplateStyleConfig:
    prefix: str
    accent_hex: str
    heading_hex: str
    muted_hex: str
    rule_hex: str
    rule_thickness: float
    header_alignment: int
    bold_font: str
    body_font: str
    contact_font: str
    meta_font: str
    name_size: float
    name_leading: float
    name_space_after: float
    contact_size: float
    contact_leading: float
    contact_space_after: float
    section_size: float
    section_leading: float
    section_space_before: float
    item_title_size: float
    item_title_leading: float
    item_meta_size: float
    item_meta_leading: float
    body_size: float
    body_leading: float
    bullet_size: float
    bullet_leading: float
    bullet_space_after: float
    section_order: tuple[str, ...]


_TEMPLATE_CONFIGS: dict[str, _TemplateStyleConfig] = {
    "classic": _TemplateStyleConfig(
        prefix="Classic",
        accent_hex="#111827",
        heading_hex="#111827",
        muted_hex="#4B5563",
        rule_hex="#111827",
        rule_thickness=0.75,
        header_alignment=TA_CENTER,
        bold_font="Times-Bold",
        body_font="Times-Roman",
        contact_font="Times-Roman",
        meta_font="Times-Italic",
        name_size=19,
        name_leading=23,
        name_space_after=3,
        contact_size=9.5,
        contact_leading=13,
        contact_space_after=8,
        section_size=11,
        section_leading=14,
        section_space_before=10,
        item_title_size=10.5,
        item_title_leading=13.5,
        item_meta_size=9.5,
        item_meta_leading=12.5,
        body_size=10,
        body_leading=13.5,
        bullet_size=9.8,
        bullet_leading=13.2,
        bullet_space_after=2,
        section_order=(
            "summary",
            "education",
            "experience",
            "projects",
            "skills",
            "certifications",
        ),
    ),
    "technical": _TemplateStyleConfig(
        prefix="Tech",
        accent_hex="#0F172A",
        heading_hex="#1E3A8A",
        muted_hex="#475569",
        rule_hex="#CBD5E1",
        rule_thickness=0.6,
        header_alignment=TA_LEFT,
        bold_font="Helvetica-Bold",
        body_font="Helvetica",
        contact_font="Courier",
        meta_font="Helvetica-Oblique",
        name_size=17,
        name_leading=21,
        name_space_after=2,
        contact_size=8.5,
        contact_leading=12,
        contact_space_after=8,
        section_size=10.5,
        section_leading=13,
        section_space_before=9,
        item_title_size=10,
        item_title_leading=13,
        item_meta_size=9,
        item_meta_leading=12,
        body_size=9.5,
        body_leading=13,
        bullet_size=9.3,
        bullet_leading=12.8,
        bullet_space_after=2,
        section_order=(
            "summary",
            "skills",
            "experience",
            "projects",
            "education",
            "certifications",
        ),
    ),
    "clean_modern": _TemplateStyleConfig(
        prefix="Modern",
        accent_hex="#111827",
        heading_hex="#0F766E",
        muted_hex="#4B5563",
        rule_hex="#99F6E4",
        rule_thickness=1.0,
        header_alignment=TA_LEFT,
        bold_font="Helvetica-Bold",
        body_font="Helvetica",
        contact_font="Helvetica",
        meta_font="Helvetica",
        name_size=19,
        name_leading=23,
        name_space_after=3,
        contact_size=9.2,
        contact_leading=13,
        contact_space_after=9,
        section_size=10.5,
        section_leading=14,
        section_space_before=11,
        item_title_size=10.2,
        item_title_leading=13.5,
        item_meta_size=9.2,
        item_meta_leading=12.5,
        body_size=9.8,
        body_leading=13.8,
        bullet_size=9.6,
        bullet_leading=13.4,
        bullet_space_after=2.5,
        section_order=(
            "summary",
            "experience",
            "projects",
            "skills",
            "education",
            "certifications",
        ),
    ),
}


def _template_styles(template: str) -> dict[str, Any]:
    cfg = _TEMPLATE_CONFIGS.get(template, _TEMPLATE_CONFIGS["clean_modern"])
    accent = colors.HexColor(cfg.accent_hex)
    heading = colors.HexColor(cfg.heading_hex)
    muted = colors.HexColor(cfg.muted_hex)
    return {
        "name": ParagraphStyle(
            f"{cfg.prefix}Name",
            fontName=cfg.bold_font,
            fontSize=cfg.name_size,
            leading=cfg.name_leading,
            alignment=cfg.header_alignment,
            textColor=accent,
            spaceAfter=cfg.name_space_after,
        ),
        "contact": ParagraphStyle(
            f"{cfg.prefix}Contact",
            fontName=cfg.contact_font,
            fontSize=cfg.contact_size,
            leading=cfg.contact_leading,
            alignment=cfg.header_alignment,
            textColor=muted,
            spaceAfter=cfg.contact_space_after,
        ),
        "section": ParagraphStyle(
            f"{cfg.prefix}Section",
            fontName=cfg.bold_font,
            fontSize=cfg.section_size,
            leading=cfg.section_leading,
            textColor=heading,
            spaceBefore=cfg.section_space_before,
            spaceAfter=3,
        ),
        "item_title": ParagraphStyle(
            f"{cfg.prefix}ItemTitle",
            fontName=cfg.bold_font,
            fontSize=cfg.item_title_size,
            leading=cfg.item_title_leading,
            textColor=accent,
            spaceBefore=5,
            spaceAfter=1,
        ),
        "item_meta": ParagraphStyle(
            f"{cfg.prefix}ItemMeta",
            fontName=cfg.meta_font,
            fontSize=cfg.item_meta_size,
            leading=cfg.item_meta_leading,
            textColor=muted,
            spaceAfter=2,
        ),
        "body": ParagraphStyle(
            f"{cfg.prefix}Body",
            fontName=cfg.body_font,
            fontSize=cfg.body_size,
            leading=cfg.body_leading,
            textColor=accent,
            spaceAfter=3,
        ),
        "bullet": ParagraphStyle(
            f"{cfg.prefix}Bullet",
            fontName=cfg.body_font,
            fontSize=cfg.bullet_size,
            leading=cfg.bullet_leading,
            leftIndent=14,
            firstLineIndent=-8,
            textColor=accent,
            spaceAfter=cfg.bullet_space_after,
        ),
        "rule_color": colors.HexColor(cfg.rule_hex),
        "rule_thickness": cfg.rule_thickness,
        "section_order": cfg.section_order,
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


def _resolve_section_order(
    default_order: tuple[str, ...],
    overrides: Any | None,
) -> tuple[str, ...]:
    raw_order = getattr(overrides, "section_order", None) if overrides is not None else None
    if not raw_order:
        return default_order

    allowed = set(VALID_SECTION_KEYS)
    resolved: list[str] = []
    seen: set[str] = set()
    for raw_key in raw_order:
        key = str(raw_key or "").strip().lower()
        if key not in allowed:
            raise ValueError(
                f"Unsupported section '{raw_key}'. Choose from: {', '.join(VALID_SECTION_KEYS)}."
            )
        if key not in seen:
            seen.add(key)
            resolved.append(key)

    for key in default_order:
        if key not in seen:
            resolved.append(key)
    return tuple(resolved)


def generate_resume_pdf_with_meta(
    record: Any,
    *,
    template: str = DEFAULT_TEMPLATE,
    fallback_personal: dict[str, Any] | None = None,
    overrides: Any | None = None,
) -> tuple[bytes, int]:
    """Render structured profile data into a selectable-text ATS PDF and return ``(pdf_bytes, page_count)``."""
    resolved_template = (template or DEFAULT_TEMPLATE).strip().lower()
    if resolved_template not in VALID_TEMPLATES:
        raise ValueError(
            f"Unsupported template '{template}'. Choose from: {', '.join(VALID_TEMPLATES)}."
        )

    view = build_resume_view(record, fallback_personal=fallback_personal, overrides=overrides)
    styles = _template_styles(resolved_template)
    section_order = _resolve_section_order(styles["section_order"], overrides)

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

    # Sections in template or custom override order
    for section_key in section_order:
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
                for bullet in _extract_bullets(proj):
                    story.append(Paragraph(f"•  {_xml_safe(bullet)}", styles["bullet"]))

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
    page_count = max(1, int(getattr(doc, "page", 1) or 1))
    return buffer.getvalue(), page_count


def generate_resume_pdf(
    record: Any,
    *,
    template: str = DEFAULT_TEMPLATE,
    fallback_personal: dict[str, Any] | None = None,
    overrides: Any | None = None,
) -> bytes:
    """Render structured profile data into a selectable-text ATS PDF."""
    pdf_bytes, _ = generate_resume_pdf_with_meta(
        record,
        template=template,
        fallback_personal=fallback_personal,
        overrides=overrides,
    )
    return pdf_bytes
