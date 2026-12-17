"""Tests for server-rendered PDF resume generation, LinkedIn PDF import, and ATS templates."""

from __future__ import annotations

import io
from unittest.mock import patch

import pdfplumber
import pytest
from fastapi.testclient import TestClient
from reportlab.lib.pagesizes import LETTER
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
from app.resume.pdf_generator import VALID_TEMPLATES, generate_resume_pdf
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
