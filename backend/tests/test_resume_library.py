"""Comprehensive tests for the multi-resume document library and protected master profile."""

from __future__ import annotations

import os
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

os.environ.setdefault("CI_SKIP_DB_VALIDATION", "true")
os.environ.setdefault("SECRET_KEY", "test-secret-key-at-least-32-characters-long")

import app.core.storage as storage_module  # noqa: E402
import app.routers.resume as resume_router  # noqa: E402
from app.auth import get_current_user, get_current_user_allow_preview  # noqa: E402
from app.config import MAX_RESUMES_PER_APPLICANT, settings  # noqa: E402
from app.core.storage import LocalFileStorage  # noqa: E402
from app.db import Applicant, Base, Employer, Job, LLMParsedRecord, Upload, User  # noqa: E402
from app.main import app, get_db  # noqa: E402
from app.resume import uploads  # noqa: E402

PDF_PREFIX = b"%PDF-1.4\n1 0 obj <<>> endobj\n%%EOF\n"
STUDENT_A = SimpleNamespace(id=1, email="a@student.test", name="Student A", role="student")
STUDENT_B = SimpleNamespace(id=2, email="b@student.test", name="Student B", role="student")


@pytest.fixture
def env(tmp_path, monkeypatch):
    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)
    SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)
    db = SessionLocal()

    for user in (STUDENT_A, STUDENT_B):
        db.add(
            User(
                id=user.id,
                email=user.email,
                name=user.name,
                password_hash="x",
                role=user.role,
                is_active=True,
                is_verified=True,
            )
        )
    db.add(
        User(
            id=3,
            email="emp@acme.test",
            name="Acme HR",
            password_hash="x",
            role="employer",
            is_active=True,
            is_verified=True,
        )
    )
    db.add(Employer(id=10, user_id=3, company_name="Acme Corp"))
    db.add(
        Job(
            id=100,
            employer_id=10,
            title="Backend Engineer Intern",
            location_city="Bengaluru",
            description="Build APIs",
            status="approved",
        )
    )
    db.add(
        Job(
            id=101,
            employer_id=10,
            title="ML Engineer Intern",
            location_city="Remote",
            description="Train models",
            status="approved",
        )
    )
    db.commit()

    storage_root = tmp_path / "raw_files"
    storage_root.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(settings, "STORAGE_BACKEND", "local")
    monkeypatch.setattr(settings, "FILE_STORAGE_PATH", str(storage_root))
    monkeypatch.setattr(
        storage_module, "get_storage_client", lambda: LocalFileStorage(str(storage_root))
    )
    monkeypatch.setattr(resume_router, "DATA_ROOT", storage_root)
    monkeypatch.setattr(resume_router, "rate_limit", lambda *args, **kwargs: None)
    monkeypatch.setattr(settings, "ASYNC_PARSE_ENABLED", False)

    active_user = {"current": STUDENT_A}

    def override_db():
        yield db

    def override_user():
        return active_user["current"]

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user
    app.dependency_overrides[get_current_user_allow_preview] = override_user

    client = TestClient(app)
    try:
        yield {
            "client": client,
            "db": db,
            "storage_root": storage_root,
            "active_user": active_user,
        }
    finally:
        app.dependency_overrides.clear()
        db.close()
        engine.dispose()


def _as(env, user):
    env["active_user"]["current"] = user


def _upload(env, filename: str, content: bytes, **data):
    return env["client"].post(
        "/api/upload/resume",
        files={"resume": (filename, content, "application/pdf")},
        data=data or None,
    )


def test_multi_resume_append_preserves_files_and_protects_master_profile(env):
    _as(env, STUDENT_A)
    first = _upload(env, "backend_cv.pdf", PDF_PREFIX + b"v1", label="Backend Intern Resume")
    assert first.status_code == 200, first.text
    first_body = first.json()
    assert first_body["is_primary"] is True
    assert first_body["label"] == "Backend Intern Resume"
    assert first_body["profile_synced"] is True

    db = env["db"]
    applicant = db.scalars(
        select(Applicant).filter_by(applicant_id=first_body["applicant_id"])
    ).one()
    uploads.persist_parse_result(
        applicant,
        {
            "normalized": {"summary": "Hand-edited master summary", "skills": ["Python", "SQL"]},
            "parse_status": "accepted",
            "needs_review": False,
        },
        db,
    )
    record = db.scalars(select(LLMParsedRecord).filter_by(applicant_id=applicant.id)).one()
    record.llm_provenance = {"summary": "user_edited"}
    db.commit()

    # Upload a second resume without sync_profile: must append, keep first file, and protect master profile.
    second = _upload(env, "ml_cv.pdf", PDF_PREFIX + b"v2", label="ML Research CV")
    assert second.status_code == 200, second.text
    second_body = second.json()
    assert second_body["is_primary"] is False
    assert second_body["label"] == "ML Research CV"
    assert second_body["profile_synced"] is False
    assert second_body["upload_id"] != first_body["upload_id"]

    # Both files must exist on disk.
    app_dir = env["storage_root"] / "resumes" / first_body["applicant_id"]
    assert (app_dir / "backend_cv.pdf").exists()
    assert (app_dir / "ml_cv.pdf").exists()

    # Master profile must remain untouched.
    db.expire_all()
    record = db.scalars(select(LLMParsedRecord).filter_by(applicant_id=applicant.id)).one()
    assert record.parse_status == "accepted"
    assert record.normalized["summary"] == "Hand-edited master summary"
    assert record.llm_provenance == {"summary": "user_edited"}

    # Listing returns both resumes with primary first and usage counts.
    listing = env["client"].get("/api/student/resumes")
    assert listing.status_code == 200, listing.text
    body = listing.json()
    assert body["max_resumes"] == MAX_RESUMES_PER_APPLICANT
    assert len(body["resumes"]) == 2
    assert body["resumes"][0]["id"] == first_body["upload_id"]
    assert body["resumes"][0]["is_primary"] is True
    assert body["resumes"][0]["label"] == "Backend Intern Resume"
    assert body["resumes"][1]["id"] == second_body["upload_id"]
    assert body["resumes"][1]["is_primary"] is False

    # Opt-in sync_profile=true marks record processing while keeping both prior files.
    third = _upload(
        env,
        "fullstack_cv.pdf",
        PDF_PREFIX + b"v3",
        label="Fullstack Resume",
        sync_profile="true",
        set_as_primary="true",
    )
    assert third.status_code == 200, third.text
    third_body = third.json()
    assert third_body["profile_synced"] is True
    assert third_body["is_primary"] is True

    db.expire_all()
    record = db.scalars(select(LLMParsedRecord).filter_by(applicant_id=applicant.id)).one()
    assert record.parse_status == "processing"
    assert len(env["client"].get("/api/student/resumes").json()["resumes"]) == 3


def test_same_filename_different_bytes_disambiguates_storage_path(env):
    _as(env, STUDENT_A)
    r1 = _upload(env, "resume.pdf", PDF_PREFIX + b"version-1")
    assert r1.status_code == 200
    r2 = _upload(env, "resume.pdf", PDF_PREFIX + b"version-2")
    assert r2.status_code == 200

    resumes = env["client"].get("/api/student/resumes").json()["resumes"]
    assert len(resumes) == 2

    db = env["db"]
    rows = db.scalars(select(Upload).where(Upload.file_type == "resume")).all()
    paths = {row.storage_path for row in rows}
    assert len(paths) == 2
    for path in paths:
        assert (env["storage_root"] / path).exists()


def test_resume_library_enforces_max_cap(env):
    _as(env, STUDENT_A)
    for i in range(MAX_RESUMES_PER_APPLICANT):
        resp = _upload(env, f"cv_{i}.pdf", PDF_PREFIX + f"body-{i}".encode(), label=f"Resume {i}")
        assert resp.status_code == 200, resp.text

    overflow = _upload(env, "cv_overflow.pdf", PDF_PREFIX + b"overflow")
    assert overflow.status_code == 400
    assert str(MAX_RESUMES_PER_APPLICANT) in overflow.json()["detail"]


def test_rename_set_primary_and_ownership_guards(env):
    _as(env, STUDENT_A)
    _upload(env, "a1.pdf", PDF_PREFIX + b"a1", label="Initial A1").json()
    r2 = _upload(env, "a2.pdf", PDF_PREFIX + b"a2", label="Initial A2").json()

    # Rename r2 and promote to primary.
    patch_resp = env["client"].patch(
        f"/api/student/resumes/{r2['upload_id']}",
        json={"label": "Renamed A2", "is_primary": True},
    )
    assert patch_resp.status_code == 200, patch_resp.text
    patched = patch_resp.json()
    assert patched["label"] == "Renamed A2"
    assert patched["is_primary"] is True

    # Profile should reflect the new primary resume.
    profile = env["client"].get("/api/student/profile").json()
    assert profile["primary_resume_id"] == r2["upload_id"]
    assert profile["resume_filename"] == "a2.pdf"

    # Student B cannot rename, delete, preview, or apply with Student A's resume.
    _as(env, STUDENT_B)
    _upload(env, "b1.pdf", PDF_PREFIX + b"b1", label="Student B Resume")

    assert (
        env["client"]
        .patch(f"/api/student/resumes/{r2['upload_id']}", json={"label": "Hacked"})
        .status_code
        == 403
    )
    assert env["client"].delete(f"/api/student/resumes/{r2['upload_id']}").status_code == 403
    assert (
        env["client"]
        .post("/api/student/resume/preview-token", params={"upload_id": r2["upload_id"]})
        .status_code
        == 403
    )
    assert (
        env["client"]
        .get("/api/student/resume/preview", params={"upload_id": r2["upload_id"]})
        .status_code
        == 403
    )
    assert (
        env["client"].post("/api/jobs/100/apply", json={"upload_id": r2["upload_id"]}).status_code
        == 403
    )

    # Unknown upload_id returns 404.
    assert (
        env["client"].patch("/api/student/resumes/999999", json={"label": "X"}).status_code == 404
    )
    assert env["client"].delete("/api/student/resumes/999999").status_code == 404
    assert env["client"].post("/api/jobs/100/apply", json={"upload_id": 999999}).status_code == 404


def test_apply_with_selected_resume_and_default_primary(env):
    _as(env, STUDENT_A)
    r1 = _upload(env, "primary.pdf", PDF_PREFIX + b"p1", label="Primary CV").json()
    r2 = _upload(env, "ml.pdf", PDF_PREFIX + b"p2", label="ML CV").json()

    # Apply to job 100 omitting upload_id -> defaults to primary (r1).
    app1 = env["client"].post("/api/jobs/100/apply", json={})
    assert app1.status_code == 200, app1.text
    assert app1.json()["upload_id"] == r1["upload_id"]

    # Apply to job 101 explicitly selecting r2.
    app2 = env["client"].post("/api/jobs/101/apply", json={"upload_id": r2["upload_id"]})
    assert app2.status_code == 200, app2.text
    assert app2.json()["upload_id"] == r2["upload_id"]

    # Resume list reports application_count == 1 for each.
    resumes = {r["id"]: r for r in env["client"].get("/api/student/resumes").json()["resumes"]}
    assert resumes[r1["upload_id"]]["application_count"] == 1
    assert resumes[r2["upload_id"]]["application_count"] == 1

    # Applications list includes resume metadata.
    applied_jobs = env["client"].get("/api/student/applications/jobs").json()["applications"]
    by_job = {j["job_id"]: j for j in applied_jobs}
    assert by_job[100]["upload_id"] == r1["upload_id"]
    assert by_job[100]["resume_label"] == "Primary CV"
    assert by_job[101]["upload_id"] == r2["upload_id"]
    assert by_job[101]["resume_label"] == "ML CV"


def test_delete_soft_archives_referenced_resume_and_hard_deletes_unreferenced(env):
    _as(env, STUDENT_A)
    r1 = _upload(env, "used.pdf", PDF_PREFIX + b"used", label="Used Primary").json()
    r2 = _upload(env, "unused.pdf", PDF_PREFIX + b"unused", label="Unused Secondary").json()

    # Reference r1 in an application.
    assert (
        env["client"].post("/api/jobs/100/apply", json={"upload_id": r1["upload_id"]}).status_code
        == 200
    )

    # Delete r1 (referenced + primary): must soft-archive, keep file on disk, and promote r2.
    del_r1 = env["client"].delete(f"/api/student/resumes/{r1['upload_id']}")
    assert del_r1.status_code == 200, del_r1.text
    del_r1_body = del_r1.json()
    assert del_r1_body["archived"] is True
    assert del_r1_body["new_primary_id"] == r2["upload_id"]

    db = env["db"]
    db.expire_all()
    row1 = db.scalars(select(Upload).filter_by(id=r1["upload_id"])).one()
    assert row1.archived_at is not None
    assert row1.is_primary is False
    assert (env["storage_root"] / row1.storage_path).exists()

    # Archived resume cannot be used for new applications.
    assert (
        env["client"].post("/api/jobs/101/apply", json={"upload_id": r1["upload_id"]}).status_code
        == 400
    )

    # r2 is now primary and sole active resume.
    resumes = env["client"].get("/api/student/resumes").json()["resumes"]
    assert len(resumes) == 1
    assert resumes[0]["id"] == r2["upload_id"]
    assert resumes[0]["is_primary"] is True

    # Delete r2 (unreferenced): must hard-delete DB row and storage file.
    row2_path = db.scalars(select(Upload).filter_by(id=r2["upload_id"])).one().storage_path
    del_r2 = env["client"].delete(f"/api/student/resumes/{r2['upload_id']}")
    assert del_r2.status_code == 200, del_r2.text
    assert del_r2.json()["archived"] is False
    assert del_r2.json()["new_primary_id"] is None

    db.expire_all()
    assert db.scalars(select(Upload).filter_by(id=r2["upload_id"])).first() is None
    assert not (env["storage_root"] / row2_path).exists()


def test_preview_and_download_by_upload_id_and_fallback_to_primary(env):
    _as(env, STUDENT_A)
    r1_bytes = PDF_PREFIX + b"primary-content"
    r2_bytes = PDF_PREFIX + b"secondary-content"
    _upload(env, "primary.pdf", r1_bytes, label="Primary").json()
    r2 = _upload(env, "secondary.pdf", r2_bytes, label="Secondary").json()

    # Default preview (no upload_id) serves primary.
    resp_default = env["client"].get("/api/student/resume/preview")
    assert resp_default.status_code == 200
    assert resp_default.content == r1_bytes

    # Specific upload_id serves secondary.
    resp_r2 = env["client"].get(
        "/api/student/resume/preview", params={"upload_id": r2["upload_id"], "download": "true"}
    )
    assert resp_r2.status_code == 200
    assert resp_r2.content == r2_bytes
    assert "secondary.pdf" in resp_r2.headers.get("content-disposition", "")

    # Preview token works with upload_id.
    tok = env["client"].post(
        "/api/student/resume/preview-token", params={"upload_id": r2["upload_id"]}
    )
    assert tok.status_code == 200
    resp_tok = env["client"].get(
        "/api/student/resume/preview",
        params={"token": tok.json()["preview_token"], "upload_id": r2["upload_id"]},
    )
    assert resp_tok.status_code == 200
    assert resp_tok.content == r2_bytes


def test_library_only_upload_skips_marksheets_and_preserves_master_metadata(env):
    _as(env, STUDENT_A)
    first = _upload(env, "master.pdf", PDF_PREFIX + b"master")
    assert first.status_code == 200, first.text
    first_body = first.json()
    db = env["db"]
    applicant = db.scalars(
        select(Applicant).filter_by(applicant_id=first_body["applicant_id"])
    ).one()
    uploads.persist_parse_result(
        applicant,
        {
            "normalized": {"summary": "Master summary", "skills": ["Python"]},
            "parse_status": "accepted",
            "needs_review": False,
        },
        db,
    )
    app_dir = env["storage_root"] / "resumes" / first_body["applicant_id"]
    meta_before = (app_dir / "metadata.json").read_bytes()

    # Maintain a marksheet from the master upload.
    env["client"].post(
        "/api/upload/resume",
        files=[("resume", ("extra.pdf", PDF_PREFIX + b"extra", "application/pdf"))],
        data={"label": "Extra", "sync_profile": "false"},
    )
    # Now attempt a library-only upload that also sends a marksheet; it must be ignored
    # and must not overwrite the master metadata or existing marksheet bytes.
    marksheet_before = b"%PDF-1.4\n% original marksheet\n%%EOF\n"
    (app_dir / "marksheet.pdf").write_bytes(marksheet_before)
    resp = env["client"].post(
        "/api/upload/resume",
        files=[
            ("resume", ("library.pdf", PDF_PREFIX + b"library", "application/pdf")),
            ("marksheets", ("marksheet.pdf", PDF_PREFIX + b"attacker", "application/pdf")),
        ],
        data={"label": "Library CV", "sync_profile": "false"},
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["profile_synced"] is False
    assert (app_dir / "marksheet.pdf").read_bytes() == marksheet_before
    assert (app_dir / "metadata.json").read_bytes() == meta_before


def test_failed_parse_retry_defaults_to_syncing_profile(env):
    _as(env, STUDENT_A)
    first = _upload(env, "attempt.pdf", PDF_PREFIX + b"attempt")
    assert first.status_code == 200, first.text
    first_body = first.json()
    db = env["db"]
    applicant = db.scalars(
        select(Applicant).filter_by(applicant_id=first_body["applicant_id"])
    ).one()
    record = db.scalars(select(LLMParsedRecord).filter_by(applicant_id=applicant.id)).first()
    if record is None:
        record = LLMParsedRecord(
            applicant_id=applicant.id,
            raw_llm_output={},
            normalized={},
            parse_status="failed",
            needs_review=False,
        )
        db.add(record)
    else:
        record.parse_status = "failed"
        record.normalized = {}
    db.commit()

    # Re-uploading a replacement without explicit sync_profile should re-parse because
    # the previous record has no usable profile data.
    retry = _upload(env, "fixed.pdf", PDF_PREFIX + b"fixed", label="Fixed CV")
    assert retry.status_code == 200, retry.text
    body = retry.json()
    assert body["profile_synced"] is True
    db.expire_all()
    record = db.scalars(select(LLMParsedRecord).filter_by(applicant_id=applicant.id)).one()
    assert record.parse_status == "processing"


def test_reupload_of_archived_resume_creates_new_row_and_keeps_history(env):
    _as(env, STUDENT_A)
    first = _upload(env, "used.pdf", PDF_PREFIX + b"same-bytes", label="Original Label")
    assert first.status_code == 200, first.text
    first_body = first.json()
    applied = env["client"].post("/api/jobs/100/apply", json={"upload_id": first_body["upload_id"]})
    assert applied.status_code == 200, applied.text
    deleted = env["client"].delete(f"/api/student/resumes/{first_body['upload_id']}")
    assert deleted.status_code == 200, deleted.text
    assert deleted.json()["archived"] is True

    db = env["db"]
    db.expire_all()
    archived_row = db.scalars(select(Upload).filter_by(id=first_body["upload_id"])).one()
    original_created_at = archived_row.created_at
    original_label = archived_row.label

    again = _upload(env, "used-again.pdf", PDF_PREFIX + b"same-bytes", label="New Label")
    assert again.status_code == 200, again.text
    again_body = again.json()
    assert again_body["upload_id"] != first_body["upload_id"]
    assert again_body["is_primary"] is True
    assert again_body["label"] == "New Label"

    db.expire_all()
    old_row = db.scalars(select(Upload).filter_by(id=first_body["upload_id"])).one()
    assert old_row.archived_at is not None
    assert old_row.label == original_label
    assert old_row.created_at == original_created_at

    applications = env["client"].get("/api/student/applications/jobs").json()["applications"]
    by_job = {item["job_id"]: item for item in applications}
    assert by_job[100]["upload_id"] == first_body["upload_id"]
    assert by_job[100]["resume_label"] == original_label


def test_missing_applicant_manage_and_preview_preserve_exact_errors(env):
    """Profile-less students must receive the exact 403/404 status codes and details."""
    _as(env, STUDENT_A)
    archived = _upload(env, "archived.pdf", PDF_PREFIX + b"archived", label="Archived").json()
    active = _upload(env, "active.pdf", PDF_PREFIX + b"active", label="Active").json()

    assert (
        env["client"]
        .post("/api/jobs/100/apply", json={"upload_id": archived["upload_id"]})
        .status_code
        == 200
    )
    del_resp = env["client"].delete(f"/api/student/resumes/{archived['upload_id']}")
    assert del_resp.status_code == 200
    assert del_resp.json()["archived"] is True

    # Student B has no Applicant row at all.
    _as(env, STUDENT_B)
    client = env["client"]

    # Manage endpoints (allow_archived=False, missing_applicant_detail=None).
    for method, url, kwargs in (
        ("patch", f"/api/student/resumes/{active['upload_id']}", {"json": {"label": "X"}}),
        ("delete", f"/api/student/resumes/{active['upload_id']}", {}),
    ):
        resp = getattr(client, method)(url, **kwargs)
        assert resp.status_code == 403
        assert resp.json()["detail"] == "Access denied. You can only manage your own resumes."

    for target_id in (archived["upload_id"], 999999):
        patch_resp = client.patch(f"/api/student/resumes/{target_id}", json={"label": "X"})
        assert patch_resp.status_code == 404
        assert patch_resp.json()["detail"] == "Resume not found"

        del_missing = client.delete(f"/api/student/resumes/{target_id}")
        assert del_missing.status_code == 404
        assert del_missing.json()["detail"] == "Resume not found"

    # Preview-token endpoint (allow_archived=True, missing_applicant_detail="No resume uploaded yet").
    tok_none = client.post("/api/student/resume/preview-token")
    assert tok_none.status_code == 404
    assert tok_none.json()["detail"] == "No resume uploaded yet"

    tok_unknown = client.post("/api/student/resume/preview-token", params={"upload_id": 999999})
    assert tok_unknown.status_code == 404
    assert tok_unknown.json()["detail"] == "No resume uploaded yet"

    for other_id in (active["upload_id"], archived["upload_id"]):
        tok_other = client.post("/api/student/resume/preview-token", params={"upload_id": other_id})
        assert tok_other.status_code == 403
        assert tok_other.json()["detail"] == "Access denied. You can only access your own resumes."

    # Preview endpoint (allow_archived=True, missing_applicant_detail="Applicant profile not found").
    prev_none = client.get("/api/student/resume/preview")
    assert prev_none.status_code == 404
    assert prev_none.json()["detail"] == "Applicant profile not found"

    prev_unknown = client.get("/api/student/resume/preview", params={"upload_id": 999999})
    assert prev_unknown.status_code == 404
    assert prev_unknown.json()["detail"] == "Applicant profile not found"

    for other_id in (active["upload_id"], archived["upload_id"]):
        prev_other = client.get("/api/student/resume/preview", params={"upload_id": other_id})
        assert prev_other.status_code == 403
        assert prev_other.json()["detail"] == "Access denied. You can only access your own resumes."


def test_active_resume_db_helpers_order_and_filter(env):
    """Shared db helpers filter out archived/non-resume rows and order primary-first then newest."""
    import datetime as dt

    from app.db.helpers import active_resumes_for_applicant, primary_active_resume_for_applicant

    db = env["db"]
    applicant = Applicant(user_id=STUDENT_A.id, applicant_id="app_" + "1" * 32, display_name="A")
    db.add(applicant)
    db.commit()
    db.refresh(applicant)

    assert active_resumes_for_applicant(db, applicant.id) == []
    assert primary_active_resume_for_applicant(db, applicant.id) is None

    t1 = dt.datetime(2026, 1, 1, tzinfo=dt.UTC)
    t2 = dt.datetime(2026, 1, 2, tzinfo=dt.UTC)
    older_primary = Upload(
        applicant_id=applicant.id,
        file_name="older_primary.pdf",
        file_type="resume",
        storage_path="older_primary.pdf",
        file_hash="1" * 64,
        is_primary=True,
        created_at=t1,
    )
    newer_secondary = Upload(
        applicant_id=applicant.id,
        file_name="newer_secondary.pdf",
        file_type="resume",
        storage_path="newer_secondary.pdf",
        file_hash="2" * 64,
        is_primary=False,
        created_at=t2,
    )
    archived_primary = Upload(
        applicant_id=applicant.id,
        file_name="archived.pdf",
        file_type="resume",
        storage_path="archived.pdf",
        file_hash="3" * 64,
        is_primary=True,
        archived_at=t2,
        created_at=t2,
    )
    marksheet = Upload(
        applicant_id=applicant.id,
        file_name="marks.pdf",
        file_type="marksheet",
        storage_path="marks.pdf",
        file_hash="4" * 64,
        is_primary=True,
        created_at=t2,
    )
    db.add_all([older_primary, newer_secondary, archived_primary, marksheet])
    db.commit()

    active = active_resumes_for_applicant(db, applicant.id)
    assert [row.id for row in active] == [older_primary.id, newer_secondary.id]
    primary = primary_active_resume_for_applicant(db, applicant.id)
    assert primary is not None and primary.id == older_primary.id
