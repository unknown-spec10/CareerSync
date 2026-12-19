"""Tests for server-rendered PDF resume generation, LinkedIn PDF import, and ATS templates."""

from __future__ import annotations

import io
from unittest.mock import patch

import pdfplumber
import pytest
from fastapi.testclient import TestClient
from reportlab.lib import colors
from reportlab.lib.enums import TA_CENTER, TA_LEFT
from reportlab.lib.pagesizes import LETTER
from reportlab.lib.styles import ParagraphStyle
from reportlab.pdfgen import canvas
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.auth import get_current_user, get_current_user_allow_preview, get_current_user_optional
from app.config import MAX_RESUMES_PER_APPLICANT, PARSE_STATUS_ACCEPTED, settings
from app.core.storage import LocalFileStorage
from app.db import Applicant, Base, LLMParsedRecord, Upload, User
from app.main import app, get_db
from app.resume.ingest import PdfTextExtractor
from app.resume.pdf_generator import VALID_TEMPLATES, _template_styles, generate_resume_pdf
from app.routers.deps import rate_limiting_storage

DATABASE_URL = "sqlite:///:memory:"
engine = create_engine(
    DATABASE_URL,
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


def _build_linkedin_sample_pdf() -> bytes:
    """Create a realistic LinkedIn 'Save to PDF' style document using ReportLab."""
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=LETTER)
    y = 750
    lines = [
        "Priya Nair",
        "Software Engineer | Full-Stack & Distributed Systems",
        "Bengaluru, Karnataka, India",
        "",
        "Contact",
        "priya.nair@example.com",
        "+91 98765 43210",
        "https://www.linkedin.com/in/priyanair",
        "https://github.com/priyanair",
        "",
        "Top Skills",
        "Python, FastAPI, React, PostgreSQL, Docker, Kubernetes",
        "",
        "Summary",
        "Backend and full-stack engineer focused on high-reliability student career platforms.",
        "",
        "Experience",
        "Software Engineer Intern - Acme Cloud Systems",
        "May 2025 - August 2025",
        "- Built REST APIs with FastAPI and PostgreSQL reducing p95 latency by 35%",
        "- Automated CI test pipelines serving 12,000 weekly active users",
        "",
        "Education",
        "B.Tech in Computer Science",
        "National Institute of Technology Karnataka",
        "2022 - 2026",
        "CGPA: 8.9/10",
        "",
        "Certifications",
        "AWS Certified Cloud Practitioner",
        "Page 1 of 1",
    ]
    c.setFont("Helvetica", 10)
    for line in lines:
        c.drawString(54, y, line)
        y -= 16
    c.save()
    return buf.getvalue()


SAMPLE_NORMALIZED = {
    "personal": {
        "name": "Aarav Sharma",
        "email": "aarav.sharma@example.com",
        "phone": "+91 99887 76655",
        "location": "Bengaluru, India",
        "linkedin_url": "https://linkedin.com/in/aaravsharma",
        "github_url": "https://github.com/aaravsharma",
    },
    "summary": "Final-year CS student building scalable Python & React web applications.",
    "skills": [
        {"name": "Python"},
        {"name": "FastAPI"},
        {"name": "React"},
        {"name": "C++"},
        {"name": "PostgreSQL"},
    ],
    "education": [
        {
            "institution": "IIT Bombay",
            "degree": "B.Tech",
            "field": "Computer Science",
            "start_date": "2022",
            "end_date": "2026",
            "cgpa": "9.1",
        }
    ],
    "experience": [
        {
            "title": "Backend Engineering Intern",
            "company": "Acme R&D Labs",
            "start_date": "May 2025",
            "end_date": "Aug 2025",
            "responsibilities": [
                "Reduced API response time by 42% across 15 endpoints.",
                "Built automated PDF export pipeline handling <100ms p50 latency.",
            ],
        }
    ],
    "projects": [
        {
            "name": "CareerSync ATS Builder",
            "description": "Server-rendered resume generator with ATS keyword scoring.",
            "tech_stack": ["Python", "ReportLab", "React"],
            "url": "https://github.com/aaravsharma/careersync",
        }
    ],
    "certifications": ["AWS Certified Developer - Associate"],
}


@pytest.fixture(autouse=True)
def _reset_rate_limits():
    rate_limiting_storage.clear()
    yield
    rate_limiting_storage.clear()


@pytest.fixture(name="db_session")
def fixture_db_session():
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()
    try:
        student = User(
            id=4101,
            email="student_pdf@example.com",
            password_hash="fakehash",
            role="student",
            name="Aarav Sharma",
            is_active=True,
            is_verified=True,
        )
        other_student = User(
            id=4102,
            email="other_student@example.com",
            password_hash="fakehash",
            role="student",
            name="Other Student",
            is_active=True,
            is_verified=True,
        )
        employer = User(
            id=4103,
            email="employer_pdf@example.com",
            password_hash="fakehash",
            role="employer",
            name="Hiring Manager",
            is_active=True,
            is_verified=True,
        )
        db.add_all([student, other_student, employer])
        db.flush()

        applicant = Applicant(
            id=5101,
            user_id=student.id,
            applicant_id="app_pdf_builder_test_001",
            display_name="Aarav Sharma",
            location_city="Bengaluru",
            location_state="Karnataka",
        )
        db.add(applicant)
        db.flush()

        db.add(
            LLMParsedRecord(
                applicant_id=applicant.id,
                raw_llm_output={"source": "manual"},
                normalized=SAMPLE_NORMALIZED,
                parse_status=PARSE_STATUS_ACCEPTED,
                needs_review=False,
            )
        )
        db.commit()
        yield db
    finally:
        db.close()
        Base.metadata.drop_all(bind=engine)


@pytest.fixture(name="make_client")
def fixture_make_client(db_session, tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "STORAGE_BACKEND", "local")
    monkeypatch.setattr(settings, "FILE_STORAGE_PATH", str(tmp_path))
    monkeypatch.setattr("app.routers.profile.DATA_ROOT", tmp_path)
    monkeypatch.setattr("app.routers.resume.DATA_ROOT", tmp_path)
    monkeypatch.setattr("app.core.storage.get_storage_client", lambda: LocalFileStorage(tmp_path))

    def _override_db():
        try:
            yield db_session
        finally:
            pass

    def _make(user_id: int | None):
        user = (
            db_session.scalars(select(User).where(User.id == user_id)).first() if user_id else None
        )
        app.dependency_overrides[get_db] = _override_db
        if user is not None:
            app.dependency_overrides[get_current_user] = lambda: user
            app.dependency_overrides[get_current_user_optional] = lambda: user
            app.dependency_overrides[get_current_user_allow_preview] = lambda: user
        else:
            app.dependency_overrides.pop(get_current_user, None)
            app.dependency_overrides.pop(get_current_user_optional, None)
            app.dependency_overrides.pop(get_current_user_allow_preview, None)
        return TestClient(app)

    yield _make
    app.dependency_overrides.clear()


_EXPECTED_TEMPLATE_STYLES = {
    "classic": {
        "prefix": "Classic",
        "accent": colors.HexColor("#111827"),
        "heading": colors.HexColor("#111827"),
        "muted": colors.HexColor("#4B5563"),
        "rule_color": colors.HexColor("#111827"),
        "rule_thickness": 0.75,
        "header_alignment": TA_CENTER,
        "fonts": {
            "name": "Times-Bold",
            "contact": "Times-Roman",
            "section": "Times-Bold",
            "item_title": "Times-Bold",
            "item_meta": "Times-Italic",
            "body": "Times-Roman",
            "bullet": "Times-Roman",
        },
        "sizes": {
            "name": (19, 23, 0, 3),
            "contact": (9.5, 13, 0, 8),
            "section": (11, 14, 10, 3),
            "item_title": (10.5, 13.5, 5, 1),
            "item_meta": (9.5, 12.5, 0, 2),
            "body": (10, 13.5, 0, 3),
            "bullet": (9.8, 13.2, 0, 2),
        },
        "section_order": (
            "summary",
            "education",
            "experience",
            "projects",
            "skills",
            "certifications",
        ),
    },
    "technical": {
        "prefix": "Tech",
        "accent": colors.HexColor("#0F172A"),
        "heading": colors.HexColor("#1E3A8A"),
        "muted": colors.HexColor("#475569"),
        "rule_color": colors.HexColor("#CBD5E1"),
        "rule_thickness": 0.6,
        "header_alignment": TA_LEFT,
        "fonts": {
            "name": "Helvetica-Bold",
            "contact": "Courier",
            "section": "Helvetica-Bold",
            "item_title": "Helvetica-Bold",
            "item_meta": "Helvetica-Oblique",
            "body": "Helvetica",
            "bullet": "Helvetica",
        },
        "sizes": {
            "name": (17, 21, 0, 2),
            "contact": (8.5, 12, 0, 8),
            "section": (10.5, 13, 9, 3),
            "item_title": (10, 13, 5, 1),
            "item_meta": (9, 12, 0, 2),
            "body": (9.5, 13, 0, 3),
            "bullet": (9.3, 12.8, 0, 2),
        },
        "section_order": (
            "summary",
            "skills",
            "experience",
            "projects",
            "education",
            "certifications",
        ),
    },
    "clean_modern": {
        "prefix": "Modern",
        "accent": colors.HexColor("#111827"),
        "heading": colors.HexColor("#0F766E"),
        "muted": colors.HexColor("#4B5563"),
        "rule_color": colors.HexColor("#99F6E4"),
        "rule_thickness": 1.0,
        "header_alignment": TA_LEFT,
        "fonts": {
            "name": "Helvetica-Bold",
            "contact": "Helvetica",
            "section": "Helvetica-Bold",
            "item_title": "Helvetica-Bold",
            "item_meta": "Helvetica",
            "body": "Helvetica",
            "bullet": "Helvetica",
        },
        "sizes": {
            "name": (19, 23, 0, 3),
            "contact": (9.2, 13, 0, 9),
            "section": (10.5, 14, 11, 3),
            "item_title": (10.2, 13.5, 5, 1),
            "item_meta": (9.2, 12.5, 0, 2),
            "body": (9.8, 13.8, 0, 3),
            "bullet": (9.6, 13.4, 0, 2.5),
        },
        "section_order": (
            "summary",
            "experience",
            "projects",
            "skills",
            "education",
            "certifications",
        ),
    },
}

_STYLE_NAME_SUFFIXES = {
    "name": "Name",
    "contact": "Contact",
    "section": "Section",
    "item_title": "ItemTitle",
    "item_meta": "ItemMeta",
    "body": "Body",
    "bullet": "Bullet",
}


@pytest.mark.parametrize("template_id", VALID_TEMPLATES)
def test_template_styles_returns_expected_properties_for_all_templates(template_id):
    styles = _template_styles(template_id)
    expected = _EXPECTED_TEMPLATE_STYLES[template_id]

    assert set(styles.keys()) == {
        "name",
        "contact",
        "section",
        "item_title",
        "item_meta",
        "body",
        "bullet",
        "rule_color",
        "rule_thickness",
        "section_order",
    }

    expected_colors = {
        "name": expected["accent"],
        "contact": expected["muted"],
        "section": expected["heading"],
        "item_title": expected["accent"],
        "item_meta": expected["muted"],
        "body": expected["accent"],
        "bullet": expected["accent"],
    }

    for key, suffix in _STYLE_NAME_SUFFIXES.items():
        style = styles[key]
        assert isinstance(style, ParagraphStyle)
        assert style.name == f"{expected['prefix']}{suffix}"
        assert style.fontName == expected["fonts"][key]
        font_size, leading, space_before, space_after = expected["sizes"][key]
        assert style.fontSize == font_size
        assert style.leading == leading
        assert style.spaceBefore == space_before
        assert style.spaceAfter == space_after
        assert style.textColor == expected_colors[key]

    assert styles["name"].alignment == expected["header_alignment"]
    assert styles["contact"].alignment == expected["header_alignment"]
    assert styles["bullet"].leftIndent == 14
    assert styles["bullet"].firstLineIndent == -8
    assert styles["rule_color"] == expected["rule_color"]
    assert styles["rule_thickness"] == expected["rule_thickness"]
    assert styles["section_order"] == expected["section_order"]


def test_template_styles_falls_back_to_clean_modern_for_unknown_template():
    fallback = _template_styles("nonexistent_template")
    modern = _template_styles("clean_modern")

    assert set(fallback.keys()) == set(modern.keys())
    for key in _STYLE_NAME_SUFFIXES:
        assert fallback[key].__dict__ == modern[key].__dict__
    assert fallback["rule_color"] == modern["rule_color"]
    assert fallback["rule_thickness"] == modern["rule_thickness"]
    assert fallback["section_order"] == modern["section_order"]


@pytest.mark.parametrize("template_id", VALID_TEMPLATES)
def test_pdf_generator_renders_all_templates_with_extractable_text(template_id, tmp_path):
    pdf_bytes = generate_resume_pdf(SAMPLE_NORMALIZED, template=template_id)
    assert pdf_bytes.startswith(b"%PDF-")

    out_path = tmp_path / f"{template_id}.pdf"
    out_path.write_bytes(pdf_bytes)

    extracted = PdfTextExtractor().extract_text(str(out_path))
    assert "Aarav Sharma" in extracted
    assert "Acme R&D Labs" in extracted
    assert "IIT Bombay" in extracted
    assert "C++" in extracted
    assert "<100ms" in extracted


def test_pdf_generator_handles_multipage_wrapping(tmp_path):
    long_experience = [
        {
            "title": f"Software Engineer Role {idx}",
            "company": f"Global Tech Corp {idx}",
            "start_date": f"20{10 + (idx % 12)}",
            "end_date": f"20{11 + (idx % 12)}",
            "responsibilities": [
                (
                    f"Delivered distributed backend milestone #{idx} improving throughput by 25% "
                    "across multi-region Kubernetes clusters while maintaining 99.99% uptime "
                    "and comprehensive observability across 40+ microservices."
                ),
                (
                    f"Mentored {idx + 2} junior engineers and authored architecture design docs "
                    "for zero-downtime PostgreSQL schema migrations."
                ),
            ],
        }
        for idx in range(1, 18)
    ]
    heavy_profile = {**SAMPLE_NORMALIZED, "experience": long_experience}
    pdf_bytes = generate_resume_pdf(heavy_profile, template="technical")
    assert pdf_bytes.startswith(b"%PDF-")

    out_path = tmp_path / "multipage.pdf"
    out_path.write_bytes(pdf_bytes)

    with pdfplumber.open(str(out_path)) as pdf:
        assert len(pdf.pages) >= 2
        full_text = "\n".join(page.extract_text() or "" for page in pdf.pages)
    assert "Software Engineer Role 1" in full_text
    assert "Software Engineer Role 17" in full_text


def test_generate_resume_endpoint_stores_pdf_and_supports_preview(make_client, db_session):
    client = make_client(4101)
    resp = client.post(
        "/api/student/resumes/generate",
        json={
            "template": "clean_modern",
            "label": "Backend Intern Tailored",
            "set_as_primary": True,
            "overrides": {
                "summary": "Tailored summary targeting distributed systems internships.",
                "skills": ["Python", "FastAPI", "Kubernetes"],
            },
        },
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["id"] is not None
    assert body["label"] == "Backend Intern Tailored"
    assert body["file_name"].endswith(".pdf")
    assert body["is_primary"] is True

    # Master profile must remain untouched by per-version overrides
    parsed = db_session.scalars(
        select(LLMParsedRecord).where(LLMParsedRecord.applicant_id == 5101)
    ).first()
    assert parsed is not None
    assert parsed.normalized["summary"] == SAMPLE_NORMALIZED["summary"]

    # Mint preview token and verify GET /api/student/resume/preview returns the %PDF- file
    token_resp = client.post(f"/api/student/resume/preview-token?upload_id={body['id']}")
    assert token_resp.status_code == 200
    preview_token = token_resp.json()["preview_token"]

    preview_resp = client.get(
        f"/api/student/resume/preview?upload_id={body['id']}&token={preview_token}"
    )
    assert preview_resp.status_code == 200
    assert preview_resp.headers["content-type"].startswith("application/pdf")
    assert preview_resp.content.startswith(b"%PDF-")

    # Verify tailored override text is inside the generated PDF
    with pdfplumber.open(io.BytesIO(preview_resp.content)) as pdf:
        text = "\n".join(page.extract_text() or "" for page in pdf.pages)
    assert "Tailored summary targeting distributed systems internships." in text
    assert "Kubernetes" in text


def test_generate_resume_enforces_10_resume_cap(make_client, db_session, tmp_path):
    # Pre-seed 10 active resumes
    for idx in range(MAX_RESUMES_PER_APPLICANT):
        p = tmp_path / f"resumes/app_pdf_builder_test_001/existing_{idx}.pdf"
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(b"%PDF-1.4\n%existing\n")
        db_session.add(
            Upload(
                applicant_id=5101,
                file_name=f"existing_{idx}.pdf",
                file_type="resume",
                storage_path=str(p),
                file_hash=f"hash_{idx:059d}",
                label=f"Resume {idx + 1}",
                is_primary=(idx == 0),
            )
        )
    db_session.commit()

    client = make_client(4101)
    resp = client.post(
        "/api/student/resumes/generate",
        json={"template": "classic", "label": "Overflow Resume"},
    )
    assert resp.status_code == 400
    assert str(MAX_RESUMES_PER_APPLICANT) in resp.json()["detail"]


def test_generate_resume_rejects_invalid_template_and_unauthorized_roles(make_client):
    student_client = make_client(4101)
    bad_template = student_client.post(
        "/api/student/resumes/generate",
        json={"template": "neon_two_column"},
    )
    assert bad_template.status_code == 422

    employer_client = make_client(4103)
    denied = employer_client.post(
        "/api/student/resumes/generate",
        json={"template": "classic"},
    )
    assert denied.status_code == 403

    # Verify cross-student ownership: another student cannot preview student 4101's generated PDF
    student_client = make_client(4101)
    gen = student_client.post(
        "/api/student/resumes/generate",
        json={"template": "classic", "label": "Private CV"},
    )
    assert gen.status_code == 200
    upload_id = gen.json()["id"]

    other_client = make_client(4102)
    preview_denied = other_client.get(f"/api/student/resume/preview?upload_id={upload_id}")
    assert preview_denied.status_code == 403


def test_import_linkedin_pdf_populates_normalized_profile_and_generates_pdf(
    make_client, db_session
):
    client = make_client(4102)  # Brand-new student with no Applicant or LLMParsedRecord yet
    linkedin_pdf = _build_linkedin_sample_pdf()

    with patch("app.recommendation.precompute.ensure_applicant_embeddings", return_value=None):
        resp = client.post(
            "/api/student/resumes/import-linkedin",
            files={"file": ("Profile.pdf", linkedin_pdf, "application/pdf")},
            data={"generate_pdf": "true", "template": "technical", "label": "LinkedIn ATS CV"},
        )

    assert resp.status_code == 200, resp.text
    payload = resp.json()
    assert payload["status"] == "ok"
    assert "personal" in payload["imported_sections"]
    assert "education" in payload["imported_sections"]
    assert "experience" in payload["imported_sections"]
    assert "skills" in payload["imported_sections"]
    assert payload["generated_resume"] is not None
    assert payload["generated_resume"]["is_primary"] is True
    assert payload["generated_resume"]["label"] == "LinkedIn ATS CV"

    applicant = db_session.scalars(select(Applicant).where(Applicant.user_id == 4102)).first()
    assert applicant is not None
    parsed = db_session.scalars(
        select(LLMParsedRecord).where(LLMParsedRecord.applicant_id == applicant.id)
    ).first()
    assert parsed is not None
    assert parsed.parse_status == PARSE_STATUS_ACCEPTED
    assert parsed.normalized["personal"]["name"] == "Priya Nair"
    assert parsed.normalized["personal"]["email"] == "priya.nair@example.com"
    assert len(parsed.normalized["education"]) >= 1
    assert len(parsed.normalized["experience"]) >= 1
    skill_names = {
        (s["name"] if isinstance(s, dict) else str(s)).lower() for s in parsed.normalized["skills"]
    }
    assert "python" in skill_names
    assert "fastapi" in skill_names


def test_import_linkedin_merges_into_existing_profile_without_replacing_fields(
    make_client, db_session
):
    client = make_client(4101)  # Existing applicant 5101 with SAMPLE_NORMALIZED profile
    linkedin_pdf = _build_linkedin_sample_pdf()

    with patch("app.recommendation.precompute.ensure_applicant_embeddings", return_value=None):
        resp = client.post(
            "/api/student/resumes/import-linkedin",
            files={"file": ("Profile.pdf", linkedin_pdf, "application/pdf")},
        )

    assert resp.status_code == 200, resp.text
    applicant = db_session.scalars(select(Applicant).where(Applicant.id == 5101)).first()
    assert applicant is not None
    assert applicant.display_name == "Aarav Sharma"
    assert applicant.location_city == "Bengaluru"
    parsed = db_session.scalars(
        select(LLMParsedRecord).where(LLMParsedRecord.applicant_id == 5101)
    ).first()
    assert parsed is not None
    # Existing curated values win; new imported entries are added.
    assert parsed.normalized["summary"] == SAMPLE_NORMALIZED["summary"]
    assert parsed.normalized["personal"]["name"] == "Aarav Sharma"
    assert parsed.normalized["personal"]["email"] == "aarav.sharma@example.com"
    assert len(parsed.normalized["education"]) >= len(SAMPLE_NORMALIZED["education"])
    assert parsed.normalized["education"][0]["institution"] == "IIT Bombay"
    skill_names = {
        (s["name"] if isinstance(s, dict) else str(s)).lower() for s in parsed.normalized["skills"]
    }
    assert {"python", "fastapi", "react", "c++", "postgresql"}.issubset(skill_names)
    assert len(skill_names) > len(SAMPLE_NORMALIZED["skills"])
    assert parsed.llm_provenance["merged_into_existing"] is True


def test_generate_resume_rejects_unbounded_or_deeply_nested_overrides(make_client):
    client = make_client(4101)
    too_many = client.post(
        "/api/student/resumes/generate",
        json={"template": "classic", "overrides": {"skills": ["x"] * 101}},
    )
    assert too_many.status_code == 422

    too_long = client.post(
        "/api/student/resumes/generate",
        json={"template": "classic", "overrides": {"skills": ["x" * 2001]}},
    )
    assert too_long.status_code == 422

    nested = {"a": {"b": {"c": {"d": {"e": {"f": 1}}}}}}
    too_deep = client.post(
        "/api/student/resumes/generate",
        json={"template": "classic", "overrides": {"projects": [nested]}},
    )
    assert too_deep.status_code == 422

    nested_education = {
        "institution": "State University",
        "degree": "B.S.",
        "notes": {"a": {"b": {"c": {"d": {"e": {"f": 1}}}}}},
    }
    too_deep_education = client.post(
        "/api/student/resumes/generate",
        json={"template": "classic", "overrides": {"education": [nested_education]}},
    )
    assert too_deep_education.status_code == 422

    long_nested_experience = client.post(
        "/api/student/resumes/generate",
        json={
            "template": "classic",
            "overrides": {
                "experience": [
                    {
                        "title": "Backend Engineer",
                        "company": "Acme",
                        "responsibilities": ["x" * 2001],
                    }
                ]
            },
        },
    )
    assert long_nested_experience.status_code == 422

    too_many_personal_fields = client.post(
        "/api/student/resumes/generate",
        json={
            "template": "classic",
            "overrides": {"personal": {f"field{i}": "v" for i in range(51)}},
        },
    )
    assert too_many_personal_fields.status_code == 422


def test_import_linkedin_rejects_non_pdf_and_employer(make_client):
    student_client = make_client(4102)
    bad_ext = student_client.post(
        "/api/student/resumes/import-linkedin",
        files={"file": ("profile.txt", b"Plain text", "text/plain")},
    )
    assert bad_ext.status_code == 400

    bad_magic = student_client.post(
        "/api/student/resumes/import-linkedin",
        files={"file": ("fake.pdf", b"NOT A PDF", "application/pdf")},
    )
    assert bad_magic.status_code == 400

    employer_client = make_client(4103)
    denied = employer_client.post(
        "/api/student/resumes/import-linkedin",
        files={"file": ("Profile.pdf", _build_linkedin_sample_pdf(), "application/pdf")},
    )
    assert denied.status_code == 403


def test_preview_resume_returns_pdf_with_page_count_without_saving_upload(
    make_client, db_session, tmp_path
):
    client = make_client(4101)
    before_count = len(db_session.scalars(select(Upload)).all())

    with patch("app.routers.profile.store_generated_resume") as mock_store:
        resp = client.post(
            "/api/student/resumes/preview",
            json={
                "template": "technical",
                "overrides": {
                    "summary": "Preview-only tailored backend summary.",
                    "experience": [
                        {
                            "title": "Backend Engineering Intern",
                            "company": "Acme R&D Labs",
                            "start_date": "May 2025",
                            "end_date": "Aug 2025",
                            "responsibilities": [
                                "Built tailored Go microservices cutting p95 latency by 38%."
                            ],
                        }
                    ],
                    "projects": [],
                    "section_order": [
                        "experience",
                        "skills",
                        "summary",
                        "education",
                        "projects",
                        "certifications",
                    ],
                },
            },
        )

    assert resp.status_code == 200, resp.text
    assert resp.headers["content-type"].startswith("application/pdf")
    assert resp.content.startswith(b"%PDF-")
    assert int(resp.headers["x-resume-page-count"]) == 1
    mock_store.assert_not_called()

    # No Upload rows created and no files written to storage
    after_count = len(db_session.scalars(select(Upload)).all())
    assert after_count == before_count
    assert list(tmp_path.rglob("*.pdf")) == []

    # Master profile remains untouched
    parsed = db_session.scalars(
        select(LLMParsedRecord).where(LLMParsedRecord.applicant_id == 5101)
    ).first()
    assert parsed is not None
    assert parsed.normalized["summary"] == SAMPLE_NORMALIZED["summary"]

    # Verify tailored content, omitted projects, and custom section_order in rendered PDF
    with pdfplumber.open(io.BytesIO(resp.content)) as pdf:
        assert len(pdf.pages) == 1
        text = "\n".join(page.extract_text() or "" for page in pdf.pages)
    assert "Preview-only tailored backend summary." in text
    assert "Built tailored Go microservices cutting p95 latency by 38%." in text
    assert "CareerSync ATS Builder" not in text
    assert text.index("EXPERIENCE") < text.index("SKILLS") < text.index("SUMMARY")


def test_preview_resume_succeeds_at_10_resume_cap_and_reports_multipage_count(
    make_client, db_session, tmp_path
):
    for idx in range(MAX_RESUMES_PER_APPLICANT):
        p = tmp_path / f"resumes/app_pdf_builder_test_001/cap_{idx}.pdf"
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(b"%PDF-1.4\n%existing\n")
        db_session.add(
            Upload(
                applicant_id=5101,
                file_name=f"cap_{idx}.pdf",
                file_type="resume",
                storage_path=str(p),
                file_hash=f"caphash_{idx:056d}",
                label=f"Resume {idx + 1}",
                is_primary=(idx == 0),
            )
        )
    db_session.commit()

    long_experience = [
        {
            "title": f"Backend Engineer Role {idx}",
            "company": f"Scale Systems {idx}",
            "start_date": "2023",
            "end_date": "2025",
            "responsibilities": [
                f"Scaled API gateway #{idx} to 50k RPS with sub-20ms p95 latency across regions.",
                f"Automated zero-downtime database migrations for {idx + 5} core services.",
            ],
        }
        for idx in range(1, 16)
    ]

    client = make_client(4101)
    resp = client.post(
        "/api/student/resumes/preview",
        json={"template": "technical", "overrides": {"experience": long_experience}},
    )
    assert resp.status_code == 200, resp.text
    page_count = int(resp.headers["x-resume-page-count"])
    with pdfplumber.open(io.BytesIO(resp.content)) as pdf:
        assert len(pdf.pages) == page_count
        assert page_count >= 2

    # Active resume count stays at 10
    assert len(db_session.scalars(select(Upload)).all()) == MAX_RESUMES_PER_APPLICANT


def test_preview_and_generate_validate_section_order_and_honor_item_reordering(make_client):
    client = make_client(4101)

    # Reject unknown section key
    bad_key = client.post(
        "/api/student/resumes/preview",
        json={"template": "classic", "overrides": {"section_order": ["summary", "hobbies"]}},
    )
    assert bad_key.status_code == 422

    # Reject duplicate section key
    dup_key = client.post(
        "/api/student/resumes/preview",
        json={"template": "classic", "overrides": {"section_order": ["summary", "summary"]}},
    )
    assert dup_key.status_code == 422

    # Reject non-student role
    employer_client = make_client(4103)
    denied = employer_client.post("/api/student/resumes/preview", json={"template": "classic"})
    assert denied.status_code == 403

    # Verify custom section_order and reordered projects in generate output
    client = make_client(4101)
    gen_resp = client.post(
        "/api/student/resumes/generate",
        json={
            "template": "classic",
            "label": "Projects First CV",
            "overrides": {
                "section_order": [
                    "projects",
                    "experience",
                    "skills",
                    "education",
                    "summary",
                    "certifications",
                ],
                "projects": [
                    {
                        "name": "Distributed KV Store",
                        "description": "Implemented Raft consensus in Go.",
                    },
                    {
                        "name": "CareerSync ATS Builder",
                        "description": "Server-rendered resume generator.",
                    },
                ],
            },
        },
    )
    assert gen_resp.status_code == 200, gen_resp.text
    upload_id = gen_resp.json()["id"]
    token_resp = client.post(f"/api/student/resume/preview-token?upload_id={upload_id}")
    preview_token = token_resp.json()["preview_token"]
    saved_pdf = client.get(
        f"/api/student/resume/preview?upload_id={upload_id}&token={preview_token}"
    )
    assert saved_pdf.status_code == 200
    with pdfplumber.open(io.BytesIO(saved_pdf.content)) as pdf:
        text = "\n".join(page.extract_text() or "" for page in pdf.pages)
    assert text.index("PROJECTS") < text.index("EXPERIENCE") < text.index("EDUCATION")
    assert text.index("Distributed KV Store") < text.index("CareerSync ATS Builder")


def test_preview_resume_enforces_dedicated_rate_limit_separate_from_generate(make_client):
    client = make_client(4101)
    for _ in range(30):
        resp = client.post("/api/student/resumes/preview", json={"template": "classic"})
        assert resp.status_code == 200

    throttled = client.post("/api/student/resumes/preview", json={"template": "classic"})
    assert throttled.status_code == 429

    # Generate endpoint has its own separate rate-limit bucket and still succeeds
    gen = client.post(
        "/api/student/resumes/generate",
        json={"template": "classic", "label": "After Preview Burst"},
    )
    assert gen.status_code == 200, gen.text


def test_generate_student_resume_releases_db_tx_before_pdf_and_storage_io(
    make_client, db_session, tmp_path, monkeypatch
):
    """DB transaction must be closed during PDF rendering, snapshot, and object upload."""
    import app.resume.uploads as uploads_mod
    import app.routers.profile as profile_router

    observed: dict[str, list[bool]] = {
        "generate_resume_pdf_with_meta": [],
        "_snapshot_objects": [],
        "upload_fileobj": [],
    }

    real_generate = profile_router.generate_resume_pdf_with_meta
    real_snapshot = uploads_mod._snapshot_objects
    real_storage = LocalFileStorage(tmp_path)
    real_upload_fileobj = real_storage.upload_fileobj

    def _wrapped_generate(*args, **kwargs):
        observed["generate_resume_pdf_with_meta"].append(db_session.in_transaction())
        return real_generate(*args, **kwargs)

    def _wrapped_snapshot(*args, **kwargs):
        observed["_snapshot_objects"].append(db_session.in_transaction())
        return real_snapshot(*args, **kwargs)

    def _wrapped_upload_fileobj(*args, **kwargs):
        observed["upload_fileobj"].append(db_session.in_transaction())
        return real_upload_fileobj(*args, **kwargs)

    monkeypatch.setattr(profile_router, "generate_resume_pdf_with_meta", _wrapped_generate)
    monkeypatch.setattr(uploads_mod, "_snapshot_objects", _wrapped_snapshot)
    monkeypatch.setattr(real_storage, "upload_fileobj", _wrapped_upload_fileobj)
    monkeypatch.setattr("app.core.storage.get_storage_client", lambda: real_storage)

    client = make_client(4101)
    resp = client.post(
        "/api/student/resumes/generate",
        json={"template": "classic", "label": "Pool Safe Resume"},
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["label"] == "Pool Safe Resume"

    assert observed["generate_resume_pdf_with_meta"] == [False]
    assert observed["_snapshot_objects"] == [False]
    assert observed["upload_fileobj"] == [False]


def test_concurrent_resume_generation_does_not_exhaust_bounded_pool(tmp_path, monkeypatch):
    """A 1-connection pool must not time out while another request renders PDF or uploads."""
    import threading

    from sqlalchemy.pool import QueuePool

    import app.routers.profile as profile_router
    from app.schemas import ResumeGenerateRequest

    db_path = tmp_path / "bounded_pdf_pool.db"
    bounded_engine = create_engine(
        f"sqlite:///{db_path}",
        connect_args={"check_same_thread": False, "timeout": 10},
        poolclass=QueuePool,
        pool_size=1,
        max_overflow=0,
        pool_timeout=1.5,
    )
    BoundedSession = sessionmaker(autocommit=False, autoflush=False, bind=bounded_engine)
    Base.metadata.create_all(bind=bounded_engine)

    storage_root = tmp_path / "storage"
    monkeypatch.setattr(settings, "STORAGE_BACKEND", "local")
    monkeypatch.setattr(settings, "FILE_STORAGE_PATH", str(storage_root))
    monkeypatch.setattr(profile_router, "DATA_ROOT", storage_root)

    with BoundedSession() as seed_db:
        for idx, (uid, aid, email) in enumerate(
            (
                (6101, 7101, "pool_student_1@example.com"),
                (6102, 7102, "pool_student_2@example.com"),
            ),
            start=1,
        ):
            seed_db.add(
                User(
                    id=uid,
                    email=email,
                    password_hash="fakehash",
                    role="student",
                    name=f"Pool Student {idx}",
                    is_active=True,
                    is_verified=True,
                )
            )
            seed_db.flush()
            seed_db.add(
                Applicant(
                    id=aid,
                    user_id=uid,
                    applicant_id=f"app_pool_pdf_{idx}",
                    display_name=f"Pool Student {idx}",
                    location_city="Bengaluru",
                    location_state="Karnataka",
                )
            )
            seed_db.flush()
            seed_db.add(
                LLMParsedRecord(
                    applicant_id=aid,
                    raw_llm_output={"source": "manual"},
                    normalized=SAMPLE_NORMALIZED,
                    parse_status=PARSE_STATUS_ACCEPTED,
                    needs_review=False,
                )
            )
        seed_db.commit()

    entered_render = threading.Event()
    allow_render_finish = threading.Event()
    entered_upload = threading.Event()
    allow_upload_finish = threading.Event()

    real_generate = profile_router.generate_resume_pdf_with_meta
    real_storage = LocalFileStorage(storage_root)
    real_upload_fileobj = real_storage.upload_fileobj

    def _blocking_generate(*args, **kwargs):
        if kwargs.get("fallback_personal", {}).get("email") == "pool_student_1@example.com":
            entered_render.set()
            assert allow_render_finish.wait(timeout=5.0), "timed out waiting for render gate"
        return real_generate(*args, **kwargs)

    def _blocking_upload_fileobj(fileobj, key):
        if "app_pool_pdf_1/" in key:
            entered_upload.set()
            assert allow_upload_finish.wait(timeout=5.0), "timed out waiting for upload gate"
        return real_upload_fileobj(fileobj, key)

    monkeypatch.setattr(profile_router, "generate_resume_pdf_with_meta", _blocking_generate)
    monkeypatch.setattr(real_storage, "upload_fileobj", _blocking_upload_fileobj)
    monkeypatch.setattr("app.core.storage.get_storage_client", lambda: real_storage)
    monkeypatch.setattr(profile_router, "rate_limit", lambda *args, **kwargs: None)

    class _FakeRequest:
        headers: dict[str, str] = {}
        client = None

    def _run_generate(user_id: int, label: str):
        with BoundedSession() as db:
            user = db.get(User, user_id)
            assert user is not None
            return profile_router.generate_student_resume(
                request=_FakeRequest(),
                payload=ResumeGenerateRequest(template="classic", label=label),
                current_user=user,
                db=db,
            )

    errors: list[BaseException] = []
    results: dict[int, object] = {}

    def _worker_one():
        try:
            results[6101] = _run_generate(6101, "Student 1 PDF")
        except BaseException as exc:  # noqa: BLE001
            errors.append(exc)

    t1 = threading.Thread(target=_worker_one)
    t1.start()
    try:
        # While worker 1 is blocked inside PDF rendering, worker 2 must be able to
        # check out the sole pooled connection and complete a full generation.
        assert entered_render.wait(timeout=5.0)
        results[6102] = _run_generate(6102, "Student 2 During Render")
        allow_render_finish.set()

        # While worker 1 is blocked inside storage upload, worker 2 must still be
        # able to check out the sole pooled connection without pool exhaustion.
        assert entered_upload.wait(timeout=5.0)
        results[6103] = _run_generate(6102, "Student 2 During Upload")
    finally:
        allow_render_finish.set()
        allow_upload_finish.set()
        t1.join(timeout=5.0)
        bounded_engine.dispose()

    assert not errors, f"Worker 1 failed: {errors!r}"
    assert results[6101].label == "Student 1 PDF"
    assert results[6102].label == "Student 2 During Render"
    assert results[6103].label == "Student 2 During Upload"
