"""
P0.1 security-perimeter regression tests.

Covers:
- /api/applicant/{id}        : authenticated + ownership (student=own, employer=applied-pipeline, admin=any)
- /parse/{id}                : authenticated + ownership (owner student / admin only)
- POST /api/applicant/{id}/generate-recommendations
                             : owner student / admin only (the paid refresh is not employer-scoped)
"""

import datetime
import sys
from pathlib import Path
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

# Ensure package is importable
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.api_deps import get_db as interview_get_db
from app.auth import get_current_user
from app.core.time import utcnow
from app.db import (
    Applicant,
    Base,
    CreditAccount,
    CreditTransaction,
    Employer,
    Job,
    JobApplication,
    JobRecommendation,
    LLMParsedRecord,
    User,
)
from app.main import app, get_current_user_optional, get_db

DATABASE_URL = "sqlite:///:memory:"
engine = create_engine(
    DATABASE_URL,
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)

OWNER_STUDENT_ID = 1  # student who owns applicant A
OTHER_STUDENT_ID = 2  # unrelated student
EMPLOYER_USER_ID = 3  # employer with a job applicant A applied to
UNRELATED_EMPLOYER_ID = 4  # employer with no relationship to applicant A
ADMIN_ID = 5


def _make_users(db):
    specs = [
        (OWNER_STUDENT_ID, "owner@example.com", "student"),
        (OTHER_STUDENT_ID, "other@example.com", "student"),
        (EMPLOYER_USER_ID, "employer@example.com", "employer"),
        (UNRELATED_EMPLOYER_ID, "employer2@example.com", "employer"),
        (ADMIN_ID, "admin@example.com", "admin"),
    ]
    for uid, email, role in specs:
        db.add(
            User(
                id=uid,
                email=email,
                password_hash="fakehash",
                role=role,
                name=f"User {uid}",
                is_active=True,
                is_verified=True,
            )
        )
    db.commit()


@pytest.fixture(name="db_session")
def fixture_db_session():
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()
    try:
        _make_users(db)

        applicant_a = Applicant(
            user_id=OWNER_STUDENT_ID,
            applicant_id="app_owneraaaa",
            display_name="Applicant A",
        )
        applicant_b = Applicant(
            user_id=OTHER_STUDENT_ID,
            applicant_id="app_otherbbbb",
            display_name="Applicant B",
        )
        db.add_all([applicant_a, applicant_b])
        db.flush()

        emp1 = Employer(user_id=EMPLOYER_USER_ID, company_name="Linked Co")
        emp2 = Employer(user_id=UNRELATED_EMPLOYER_ID, company_name="Unrelated Co")
        db.add_all([emp1, emp2])
        db.flush()

        job = Job(employer_id=emp1.id, title="Backend Dev", status="approved")
        db.add(job)
        db.flush()

        # applicant A applied to employer 1's job -> legitimate employer access
        db.add(JobApplication(applicant_id=applicant_a.id, job_id=job.id))
        # recommendation owned by applicant A on that job
        rec = JobRecommendation(
            applicant_id=applicant_a.id, job_id=job.id, score=0.9, status="recommended"
        )
        db.add(rec)
        db.commit()

        yield {
            "db": db,
            "applicant_a_id": applicant_a.id,
            "applicant_b_id": applicant_b.id,
            "rec_id": rec.id,
            "employer_job_id": job.id,
        }
    finally:
        db.close()
        Base.metadata.drop_all(bind=engine)


def _override_get_db(db_session):
    def override():
        try:
            yield db_session["db"]
        finally:
            pass

    return override


@pytest.fixture(name="anon_client")
def fixture_anon_client(db_session):
    app.dependency_overrides[get_db] = _override_get_db(db_session)
    app.dependency_overrides[interview_get_db] = _override_get_db(db_session)
    # NOTE: get_current_user intentionally NOT overridden -> anonymous requests
    yield TestClient(app)
    app.dependency_overrides.clear()


@pytest.fixture(name="auth_client")
def fixture_auth_client(db_session):
    """Client whose current-user can be switched per request via header-independent helper."""
    state = {"user_id": OWNER_STUDENT_ID}

    def override_get_current_user():
        return db_session["db"].scalars(select(User).where(User.id == state["user_id"])).first()

    app.dependency_overrides[get_db] = _override_get_db(db_session)
    app.dependency_overrides[interview_get_db] = _override_get_db(db_session)
    app.dependency_overrides[get_current_user] = override_get_current_user
    app.dependency_overrides[get_current_user_optional] = override_get_current_user

    client = TestClient(app)
    client.current_user_state = state  # type: ignore[attr-defined]
    yield client
    app.dependency_overrides.clear()


def login_as(client, user_id):
    client.current_user_state["user_id"] = user_id  # type: ignore[attr-defined]


# ------------------------------------------------------------------
# /api/applicant/{id} — ownership matrix
# ------------------------------------------------------------------


def test_applicant_detail_rejects_anonymous(anon_client, db_session):
    aid = db_session["applicant_a_id"]
    assert anon_client.get(f"/api/applicant/{aid}").status_code == 401


def test_applicant_detail_owner_can_read(auth_client, db_session):
    login_as(auth_client, OWNER_STUDENT_ID)
    aid = db_session["applicant_a_id"]
    resp = auth_client.get(f"/api/applicant/{aid}")
    assert resp.status_code == 200
    assert resp.json()["applicant"]["display_name"] == "Applicant A"


def test_applicant_detail_other_student_denied(auth_client, db_session):
    login_as(auth_client, OTHER_STUDENT_ID)
    aid = db_session["applicant_a_id"]
    assert auth_client.get(f"/api/applicant/{aid}").status_code == 403


def test_applicant_detail_related_employer_allowed(auth_client, db_session):
    login_as(auth_client, EMPLOYER_USER_ID)
    aid = db_session["applicant_a_id"]
    assert auth_client.get(f"/api/applicant/{aid}").status_code == 200


def test_applicant_detail_unrelated_employer_denied(auth_client, db_session):
    login_as(auth_client, UNRELATED_EMPLOYER_ID)
    aid = db_session["applicant_a_id"]
    assert auth_client.get(f"/api/applicant/{aid}").status_code == 403


def test_applicant_detail_admin_allowed(auth_client, db_session):
    login_as(auth_client, ADMIN_ID)
    aid = db_session["applicant_b_id"]
    assert auth_client.get(f"/api/applicant/{aid}").status_code == 200


def test_applicant_detail_missing_returns_404(auth_client):
    login_as(auth_client, ADMIN_ID)
    assert auth_client.get("/api/applicant/999999").status_code == 404


def test_applicant_detail_missing_is_404_before_the_ownership_check(auth_client):
    """A nonexistent id must not be an existence oracle for a non-admin student."""
    login_as(auth_client, OTHER_STUDENT_ID)
    response = auth_client.get("/api/applicant/999999")
    assert response.status_code == 404, response.text
    assert response.json()["detail"] == "Applicant not found"


def test_applicant_detail_external_uuid_lookup_scoped(auth_client, db_session):
    login_as(auth_client, OTHER_STUDENT_ID)
    resp = auth_client.get("/api/applicant/app_owneraaaa")
    assert resp.status_code == 403


# ------------------------------------------------------------------
# /parse/{id} — paid LLM trigger requires ownership
# ------------------------------------------------------------------


def test_parse_rejects_anonymous(anon_client):
    assert anon_client.post("/parse/app_owneraaaa").status_code == 401


def test_parse_non_owner_student_denied(auth_client):
    login_as(auth_client, OTHER_STUDENT_ID)
    resp = auth_client.post("/parse/app_owneraaaa")
    assert resp.status_code == 403


def test_parse_unrelated_employer_denied(auth_client):
    login_as(auth_client, EMPLOYER_USER_ID)
    resp = auth_client.post("/parse/app_owneraaaa")
    assert resp.status_code == 403


def test_parse_owner_passes_guard(auth_client):
    # The guard passes; the private fixture has no applicant directory, so the
    # storage lookup answers the route's historical 404. An exact code matters:
    # "not 401/403" would also accept a guard failure reported some other way.
    login_as(auth_client, OWNER_STUDENT_ID)
    from app.config import settings

    with patch.object(settings, "STORAGE_BACKEND", "local"):
        resp = auth_client.post("/parse/app_owneraaaa")
    assert resp.status_code == 404, resp.text
    assert resp.json()["detail"] == "applicant_id not found"


# ------------------------------------------------------------------
# H5: employer scoping on recommendations (only applicants tied to
# their jobs), auth required on upload
# ------------------------------------------------------------------


def test_recommendations_related_employer_allowed(auth_client, db_session):
    login_as(auth_client, EMPLOYER_USER_ID)
    aid = db_session["applicant_a_id"]
    resp = auth_client.get(f"/api/recommendations/{aid}")
    assert resp.status_code == 200


def test_recommendations_employer_hides_competitor_application_status(auth_client, db_session):
    """M: an employer's read scope must not expose another employer's pipeline.

    `application_status` is built from every application of the applicant. The
    competitor job below has one, but the calling employer only owns the first
    job, so the competitor status must be emitted as null.
    """
    login_as(auth_client, EMPLOYER_USER_ID)
    db = db_session["db"]
    aid = db_session["applicant_a_id"]
    own_job_id = db_session["employer_job_id"]

    competitor = Employer(user_id=UNRELATED_EMPLOYER_ID, company_name="Competitor Co")
    db.add(competitor)
    db.flush()
    competitor_job = Job(
        employer_id=competitor.id,
        title="Competitor Role",
        status="approved",
        expires_at=utcnow() + datetime.timedelta(days=30),
    )
    db.add(competitor_job)
    db.flush()
    db.add(JobApplication(applicant_id=aid, job_id=competitor_job.id, status="interviewing"))
    db.add(
        JobRecommendation(
            applicant_id=aid, job_id=competitor_job.id, score=0.8, status="recommended"
        )
    )
    db.commit()
    db.expire_all()

    resp = auth_client.get(f"/api/recommendations/{aid}")
    assert resp.status_code == 200
    served = resp.json()["recommended"] + resp.json()["more_matches"]
    statuses = {entry["job"]["id"]: entry["application_status"] for entry in served}
    assert own_job_id in statuses and statuses[own_job_id] is not None
    assert competitor_job.id in statuses
    assert statuses[competitor_job.id] is None


def test_recommendations_unrelated_employer_denied(auth_client, db_session):
    login_as(auth_client, UNRELATED_EMPLOYER_ID)
    aid = db_session["applicant_a_id"]
    assert auth_client.get(f"/api/recommendations/{aid}").status_code == 403
    # Same policy on the regenerate route (no parsed record needed: the
    # scope check runs before the parsed-data check).
    assert auth_client.post(f"/api/applicant/{aid}/generate-recommendations").status_code == 403


def _seed_paid_refresh_state(db, applicant_id):
    """Give the applicant a credit balance and a parsed record.

    The fixture's recommendation row is stamped `computed_at=utcnow()` by its column
    default, so the applicant is inside the 24-hour cooldown and the only way through
    the route is the paid `bypass_cooldown=true` path.
    """
    db.add(
        CreditAccount(
            applicant_id=applicant_id,
            current_credits=42,
            total_earned=60,
            next_refill_at=utcnow() + datetime.timedelta(days=7),
            weekly_credit_limit=60,
        )
    )
    db.add(LLMParsedRecord(applicant_id=applicant_id, raw_llm_output={}, normalized={}))
    db.commit()


class _FakeRecommendationService:
    def __init__(self, db):
        pass

    def get_recommendations(self, applicant_id):
        return {"total": 0, "recommended": [], "more_matches": []}


def test_recommendations_employer_cannot_charge_applicant_credits(
    auth_client, db_session, monkeypatch
):
    """C2: the paid refresh is owner-only; the employer read scope must not spend.

    Pre-fix this POST answered 200 through the read-scope policy, spent the
    applicant's 5-credit bypass and rewrote their recommendations.
    """
    login_as(auth_client, EMPLOYER_USER_ID)
    db = db_session["db"]
    aid = db_session["applicant_a_id"]
    _seed_paid_refresh_state(db, aid)

    rec_ids_before = sorted(
        r.id
        for r in db.scalars(
            select(JobRecommendation).where(JobRecommendation.applicant_id == aid)
        ).all()
    )
    ledger_before = db.scalar(select(func.count()).select_from(CreditTransaction))

    import app.recommendation.service as rec_service_module

    monkeypatch.setattr(rec_service_module, "RecommendationService", _FakeRecommendationService)

    resp = auth_client.post(f"/api/applicant/{aid}/generate-recommendations?bypass_cooldown=true")
    assert resp.status_code == 403

    db.expire_all()
    account = db.scalars(select(CreditAccount).where(CreditAccount.applicant_id == aid)).one()
    assert account.current_credits == 42
    assert db.scalar(select(func.count()).select_from(CreditTransaction)) == ledger_before
    assert (
        sorted(
            r.id
            for r in db.scalars(
                select(JobRecommendation).where(JobRecommendation.applicant_id == aid)
            ).all()
        )
        == rec_ids_before
    )


def test_recommendations_owner_student_bypass_charges_own_credits(
    auth_client, db_session, monkeypatch
):
    """The owning student keeps the paid path: 42 - 5 = 37, one spend row."""
    login_as(auth_client, OWNER_STUDENT_ID)
    db = db_session["db"]
    aid = db_session["applicant_a_id"]
    _seed_paid_refresh_state(db, aid)

    rec_ids_before = sorted(
        r.id
        for r in db.scalars(
            select(JobRecommendation).where(JobRecommendation.applicant_id == aid)
        ).all()
    )

    import app.recommendation.service as rec_service_module

    monkeypatch.setattr(rec_service_module, "RecommendationService", _FakeRecommendationService)

    resp = auth_client.post(f"/api/applicant/{aid}/generate-recommendations?bypass_cooldown=true")
    assert resp.status_code == 200
    assert resp.json()["credits_spent"] == 5

    db.expire_all()
    account = db.scalars(select(CreditAccount).where(CreditAccount.applicant_id == aid)).one()
    assert account.current_credits == 37
    spends = db.scalars(
        select(CreditTransaction).where(CreditTransaction.activity_type == "recommendation_refresh")
    ).all()
    assert [(t.transaction_type, t.amount) for t in spends] == [("spend", -5)]
    # The route no longer clears rows before generating: the stand-in persists nothing,
    # so the pre-existing row must be untouched. The actual rewrite is
    # `persist_recommendations` inside the facade, pinned by the recommendation suites.
    assert (
        sorted(
            r.id
            for r in db.scalars(
                select(JobRecommendation).where(JobRecommendation.applicant_id == aid)
            ).all()
        )
        == rec_ids_before
    )


def test_recommendations_owner_student_allowed(auth_client, db_session):
    login_as(auth_client, OWNER_STUDENT_ID)
    aid = db_session["applicant_a_id"]
    assert auth_client.get(f"/api/recommendations/{aid}").status_code == 200


def test_recommendations_other_student_denied(auth_client, db_session):
    login_as(auth_client, OTHER_STUDENT_ID)
    aid = db_session["applicant_a_id"]
    assert auth_client.get(f"/api/recommendations/{aid}").status_code == 403


def test_upload_rejects_anonymous(anon_client):
    resp = anon_client.post(
        "/api/upload/resume",
        files={"resume": ("resume.pdf", b"%PDF-1.4 fake", "application/pdf")},
    )
    assert resp.status_code == 401


def test_gcs_get_file_url_uses_explicit_signing_credentials(monkeypatch):
    """H9: never fall back to a public bucket URL for a private resume object."""
    import google.auth as google_auth

    from app.core import storage as storage_module

    client = storage_module.GCSFileStorage.__new__(storage_module.GCSFileStorage)
    client.bucket_name = "private-bucket"
    seen = {}

    class Blob:
        def __init__(self, fail: bool):
            self.fail = fail

        def exists(self):
            return True

        def generate_signed_url(self, **kwargs):
            seen.clear()
            seen.update(kwargs)
            if self.fail:
                raise RuntimeError("signing failed")
            return "https://signed.example/url"

    class Bucket:
        def __init__(self, fail: bool):
            self.fail = fail

        def blob(self, path):
            return Blob(self.fail)

    class Creds:
        token = "test-token"
        service_account_email = "svc@example.iam.gserviceaccount.com"

    monkeypatch.setattr(google_auth, "default", lambda: (Creds(), None))

    client.bucket = Bucket(False)
    assert client.get_file_url("resumes/1/cv.pdf") == "https://signed.example/url"
    assert seen["version"] == "v4"
    assert seen["service_account_email"] == Creds.service_account_email
    assert seen["access_token"] == "test-token"

    client.bucket = Bucket(True)
    assert client.get_file_url("resumes/1/cv.pdf") is None


# ------------------------------------------------------------------
# PDF resume ingestion bounds (page cap, char cap, pdftotext timeout)
# ------------------------------------------------------------------


def _build_multipage_pdf(
    num_pages: int, line_text: str = "Python FastAPI PostgreSQL " * 14
) -> bytes:
    """Build a small syntactically valid PDF with ``num_pages`` sharing one FlateDecode stream."""
    import zlib

    stream_source = f"BT\n/F1 10 Tf\n50 750 Td\n({line_text}) Tj\nET\n".encode("latin-1")
    compressed = zlib.compress(stream_source)

    objects: list[bytes] = []
    # 1: Catalog, 2: Pages, 3: Font, 4: Shared content stream, 5..: Page objects
    page_refs = " ".join(f"{5 + i} 0 R" for i in range(num_pages))
    objects.append(b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n")
    objects.append(
        f"2 0 obj\n<< /Type /Pages /Kids [{page_refs}] /Count {num_pages} >>\nendobj\n".encode()
    )
    objects.append(b"3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n")
    objects.append(
        f"4 0 obj\n<< /Length {len(compressed)} /Filter /FlateDecode >>\nstream\n".encode()
        + compressed
        + b"\nendstream\nendobj\n"
    )
    for i in range(num_pages):
        obj_num = 5 + i
        objects.append(
            (
                f"{obj_num} 0 obj\n"
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
                "/Resources << /Font << /F1 3 0 R >> >> /Contents 4 0 R >>\n"
                "endobj\n"
            ).encode()
        )

    out = bytearray(b"%PDF-1.4\n")
    offsets: list[int] = [0]
    for obj in objects:
        offsets.append(len(out))
        out.extend(obj)
    xref_pos = len(out)
    out.extend(f"xref\n0 {len(objects) + 1}\n".encode())
    out.extend(b"0000000000 65535 f \n")
    for off in offsets[1:]:
        out.extend(f"{off:010d} 00000 n \n".encode())
    out.extend(
        f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode()
    )
    return bytes(out)


def test_oversized_multipage_pdf_rejected_by_import_linkedin_and_upload(auth_client):
    """A small 120-page PDF sharing one compressed stream is rejected before storage/parsing."""
    from app.routers.deps import rate_limiting_storage

    rate_limiting_storage.clear()
    login_as(auth_client, OWNER_STUDENT_ID)
    pdf_120 = _build_multipage_pdf(120)
    assert len(pdf_120) < 30_000  # tiny compressed payload

    resp_linkedin = auth_client.post(
        "/api/student/resumes/import-linkedin",
        files={"file": ("multipage_120p.pdf", pdf_120, "application/pdf")},
    )
    resp_upload = auth_client.post(
        "/api/upload/resume",
        files={"resume": ("multipage_120p.pdf", pdf_120, "application/pdf")},
    )

    assert resp_linkedin.status_code == 413, resp_linkedin.text
    assert resp_upload.status_code == 413, resp_upload.text
    assert "20 pages" in resp_linkedin.json()["detail"].lower()
    assert "20 pages" in resp_upload.json()["detail"].lower()


def test_pdf_page_limit_boundary_is_twenty_pages(auth_client, tmp_path):
    """20 pages is accepted by validation; 21 pages is rejected before storage."""
    from app.config import MAX_PDF_PAGES
    from app.resume import ingest
    from app.resume.ingest import validate_pdf_page_count_bounded
    from app.routers.deps import rate_limiting_storage

    exact_path = tmp_path / "exact_20p.pdf"
    exact_path.write_bytes(_build_multipage_pdf(MAX_PDF_PAGES))
    validate_pdf_page_count_bounded(exact_path, max_pages=MAX_PDF_PAGES)

    over_path = tmp_path / "over_21p.pdf"
    over_path.write_bytes(_build_multipage_pdf(MAX_PDF_PAGES + 1))
    with pytest.raises(ingest.PdfTooLargeError):
        validate_pdf_page_count_bounded(over_path, max_pages=MAX_PDF_PAGES)

    rate_limiting_storage.clear()
    login_as(auth_client, OWNER_STUDENT_ID)
    resp = auth_client.post(
        "/api/upload/resume",
        files={"resume": ("over_21p.pdf", over_path.read_bytes(), "application/pdf")},
    )
    assert resp.status_code == 413, resp.text
    assert "20 pages" in resp.json()["detail"].lower()


@pytest.mark.parametrize("async_enabled", [True, False])
def test_parse_endpoint_rejects_preexisting_oversized_stored_pdf(
    auth_client, tmp_path, monkeypatch, async_enabled
):
    """POST /parse/{applicant_id} refuses pre-existing stored PDFs over MAX_PDF_PAGES."""
    import json

    from app.config import settings
    from app.routers import resume as resume_router
    from app.routers.deps import rate_limiting_storage

    rate_limiting_storage.clear()
    login_as(auth_client, OWNER_STUDENT_ID)

    storage_root = tmp_path / "raw_files"
    applicant_dir = storage_root / "resumes" / "app_owneraaaa"
    applicant_dir.mkdir(parents=True)
    pdf_path = applicant_dir / "legacy_120p.pdf"
    pdf_path.write_bytes(_build_multipage_pdf(120))
    (applicant_dir / "metadata.json").write_text(
        json.dumps({"resume_file": str(pdf_path)}), encoding="utf-8"
    )

    monkeypatch.setattr(settings, "STORAGE_BACKEND", "local")
    monkeypatch.setattr(settings, "ASYNC_PARSE_ENABLED", async_enabled)
    monkeypatch.setattr(resume_router, "DATA_ROOT", storage_root)

    resp = auth_client.post("/parse/app_owneraaaa")
    assert resp.status_code == 413, resp.text
    assert "pages" in resp.json()["detail"].lower()


def test_pdf_text_extractor_passes_timeout_to_pdftotext_and_handles_timeout(tmp_path, monkeypatch):
    """PdfTextExtractor.extract_text passes timeout=PDFTOTEXT_TIMEOUT_SECONDS to subprocess."""
    import subprocess

    from app.config import MAX_PDF_PAGES, MAX_TEXT_RESUME_CHARS, PDFTOTEXT_TIMEOUT_SECONDS
    from app.resume import ingest

    dummy_pdf = tmp_path / "fallback.pdf"
    dummy_pdf.write_bytes(_build_multipage_pdf(1))

    # Force pdfplumber and pdfminer legs to fail/return empty so pdftotext fallback runs.
    monkeypatch.setattr(
        ingest.pdfplumber,
        "open",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(RuntimeError("pdfplumber failed")),
    )
    seen_pdfminer: dict = {}

    def fake_pdfminer_extract_text(path, **kwargs):
        seen_pdfminer.update(kwargs)
        return ""

    monkeypatch.setattr(ingest, "extract_text", fake_pdfminer_extract_text)

    seen_subprocess: dict = {}

    def fake_check_output(cmd, **kwargs):
        seen_subprocess["cmd"] = cmd
        seen_subprocess["kwargs"] = kwargs
        return b"A" * (MAX_TEXT_RESUME_CHARS + 500)

    monkeypatch.setattr(ingest.subprocess, "check_output", fake_check_output)

    extracted = ingest.PdfTextExtractor().extract_text(str(dummy_pdf))
    assert seen_pdfminer.get("maxpages") == MAX_PDF_PAGES
    assert seen_subprocess["cmd"] == ["pdftotext", str(dummy_pdf), "-"]
    assert seen_subprocess["kwargs"].get("timeout") == PDFTOTEXT_TIMEOUT_SECONDS
    assert len(extracted) == MAX_TEXT_RESUME_CHARS

    # TimeoutExpired must return an empty string cleanly without hanging or crashing.
    def raise_timeout(cmd, **kwargs):
        raise subprocess.TimeoutExpired(cmd=cmd, timeout=kwargs.get("timeout", 1))

    monkeypatch.setattr(ingest.subprocess, "check_output", raise_timeout)
    assert ingest.PdfTextExtractor().extract_text(str(dummy_pdf)) == ""


def test_ingest_pdf_bounds_pages_chars_deduplicates_tables_and_preserves_encrypted(
    tmp_path, monkeypatch
):
    """_ingest_pdf rejects >MAX_PDF_PAGES, caps chars, calls extract_tables once, keeps encrypted."""
    from app.config import MAX_TEXT_RESUME_CHARS
    from app.resume import ingest
    from app.resume.rule_parser import RuleBasedParserService
    from app.routers.resume import _sniff_resume

    # 1. Oversized 120-page PDF raises PdfTooLargeError in ingest_resume and fails cleanly in parser.
    pdf_120_path = tmp_path / "too_many.pdf"
    pdf_120_path.write_bytes(_build_multipage_pdf(120))
    with pytest.raises(ingest.PdfTooLargeError):
        ingest.ingest_resume(str(pdf_120_path))

    parser_dir = tmp_path / "app_pdf_cap"
    parser_dir.mkdir()
    (parser_dir / "resume.pdf").write_bytes(pdf_120_path.read_bytes())
    parse_result = RuleBasedParserService().run_parse(str(parser_dir), "app_pdf_cap")
    assert parse_result["parse_status"] == "failed"
    assert any(flag.startswith("pdf_too_large:") for flag in parse_result["flags"])

    # 2. Single extract_tables() call per page + cumulative character cap.
    table_calls = 0

    class FakePage:
        width = 612
        images: list = []

        def extract_words(self, **_kwargs):
            return [{"x0": 10, "x1": 100, "top": 10, "text": "X" * 12_000}]

        def extract_tables(self):
            nonlocal table_calls
            table_calls += 1
            return [[["Skill", "Python"]]]

    class FakePdf:
        pages = [FakePage(), FakePage(), FakePage(), FakePage()]

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

    small_pdf = tmp_path / "dense.pdf"
    small_pdf.write_bytes(_build_multipage_pdf(4))
    with patch("app.resume.ingest.pdfplumber.open", return_value=FakePdf()):
        ingested = ingest.ingest_resume(str(small_pdf))

    assert "pdf_text_truncated" in ingested.flags
    assert len(ingested.raw_text) <= MAX_TEXT_RESUME_CHARS
    assert table_calls == len(ingested.pages)  # exactly once per processed page, never twice

    # 3. Encrypted PDFs must not raise 500 in _sniff_resume and keep `encrypted` flag in _ingest_pdf.
    assert _sniff_resume(b"%PDF-1.4\n% encrypted fixture\n%%EOF\n", ".pdf") is None
    with patch(
        "app.resume.ingest.pdfplumber.open",
        side_effect=RuntimeError("PDFPasswordIncorrect: password required"),
    ):
        encrypted_res = ingest.ingest_resume(str(small_pdf))
    assert "encrypted" in encrypted_res.flags
    assert encrypted_res.diagnostics.get("encrypted") is True


def test_ingest_pdf_thin_text_fallback_truncation_sets_flag(tmp_path):
    """The pdfminer fallback path reports truncation without re-running pdfplumber."""
    from app.config import MAX_TEXT_RESUME_CHARS
    from app.resume import ingest

    pdf_path = tmp_path / "thin_fallback.pdf"
    pdf_path.write_bytes(_build_multipage_pdf(1))

    class ThinPdf:
        pages = [
            type(
                "ThinPage",
                (),
                {
                    "width": 612,
                    "images": [],
                    "extract_words": lambda self, **_kw: [
                        {"x0": 10, "x1": 40, "top": 10, "text": "Hi"}
                    ],
                    "extract_tables": lambda self: [],
                },
            )()
        ]

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

    fallback_text = "A" * (MAX_TEXT_RESUME_CHARS + 500)
    with (
        patch("app.resume.ingest.pdfplumber.open", return_value=ThinPdf()),
        patch.object(
            ingest.PdfTextExtractor,
            "extract_text_fallback",
            return_value=(fallback_text, True),
        ) as fallback_mock,
    ):
        result = ingest.ingest_resume(str(pdf_path))

    fallback_mock.assert_called_once()
    assert "thin_text_fallback" in result.flags
    assert "pdf_text_truncated" in result.flags
    assert len(result.raw_text) <= MAX_TEXT_RESUME_CHARS
