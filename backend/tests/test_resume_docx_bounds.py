"""DOCX ingestion and upload validation must bound decompressed bytes via chunked streaming."""

from __future__ import annotations

import io
import struct
import tracemalloc
import zipfile
import zlib

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

import app.core.storage as storage_module
import app.embedding_tasks as embedding_tasks
import app.routers.resume as resume_router
from app.auth import get_current_user
from app.config import MAX_DOCX_UNCOMPRESSED_BYTES, settings
from app.core.storage import LocalFileStorage
from app.db import Applicant, Base, Upload, User
from app.main import app, get_current_user_optional, get_db
from app.resume import ingest
from app.routers.deps import rate_limiting_storage

_DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
_STUDENT_ID = 91


def _build_forged_header_docx(uncompressed_payload_bytes: int, declared_size: int = 100) -> bytes:
    """Build a valid deflate DOCX whose ZIP headers lie about ``file_size``."""
    buf = io.BytesIO()
    xml = b"<w:document>" + (b"A" * uncompressed_payload_bytes) + b"</w:document>"
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("word/document.xml", xml)
    raw = bytearray(buf.getvalue())
    struct.pack_into("<I", raw, 22, declared_size)  # Local File Header file_size
    cd_offset = raw.find(b"PK\x01\x02")
    assert cd_offset != -1
    struct.pack_into("<I", raw, cd_offset + 24, declared_size)  # Central Directory file_size
    return bytes(raw)


def _build_valid_docx(text: str = "Ada Lovelace\nPython, Distributed Systems") -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr(
            "word/document.xml",
            (
                '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
                f"<w:body><w:p><w:r><w:t>{text}</w:t></w:r></w:p></w:body></w:document>"
            ).encode(),
        )
        archive.writestr("[Content_Types].xml", b"<Types/>")
    return buf.getvalue()


@pytest.fixture()
def upload_env(monkeypatch, tmp_path):
    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    session_factory = sessionmaker(autocommit=False, autoflush=False, bind=engine)
    Base.metadata.create_all(bind=engine)
    db = session_factory()
    db.add(
        User(
            id=_STUDENT_ID,
            email="docx-bounds@example.com",
            password_hash="x",
            role="student",
            name="DOCX Bounds Student",
            is_active=True,
            is_verified=True,
        )
    )
    db.commit()

    storage_root = tmp_path / "raw_files"
    monkeypatch.setattr(settings, "STORAGE_BACKEND", "local")
    monkeypatch.setattr(settings, "FILE_STORAGE_PATH", str(storage_root))
    monkeypatch.setattr(settings, "ASYNC_PARSE_ENABLED", True)
    monkeypatch.setattr(
        storage_module, "get_storage_client", lambda: LocalFileStorage(str(storage_root))
    )
    monkeypatch.setattr(resume_router, "DATA_ROOT", storage_root)
    monkeypatch.setattr(
        embedding_tasks,
        "parse_resume_task",
        lambda applicant_id, applicant_dir: {"ok": True, "applicant_id": applicant_id},
    )

    def override_db():
        yield db

    def override_user():
        return db.get(User, _STUDENT_ID)

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user
    app.dependency_overrides[get_current_user_optional] = override_user
    rate_limiting_storage.clear()
    client = TestClient(app)
    try:
        yield {"client": client, "db": db, "storage_root": storage_root}
    finally:
        app.dependency_overrides.clear()
        rate_limiting_storage.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)


def test_docx_ingest_rejects_a_declared_zip_bomb(tmp_path, monkeypatch):
    monkeypatch.setattr(ingest, "MAX_DOCX_UNCOMPRESSED_BYTES", 100)
    path = tmp_path / "bomb.docx"
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr(
            "word/document.xml",
            b"<w:document>" + (b"A" * 1000) + b"</w:document>",
        )

    result = ingest.ingest_resume(str(path))

    assert "docx_too_large" in result.flags
    assert result.raw_text == ""


def test_forged_header_docx_is_rejected_with_bounded_memory_in_sniff_and_ingest(tmp_path):
    forged = _build_forged_header_docx(40 * 1024 * 1024, declared_size=100)

    tracemalloc.start()
    try:
        rejection = resume_router._sniff_resume(forged, ".docx")
        _, sniff_peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()

    assert rejection is not None
    assert sniff_peak <= MAX_DOCX_UNCOMPRESSED_BYTES

    path = tmp_path / "forged.docx"
    path.write_bytes(forged)

    tracemalloc.start()
    try:
        result = ingest.ingest_resume(str(path))
        _, ingest_peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()

    assert result.raw_text == ""
    assert result.flags
    assert ingest_peak <= MAX_DOCX_UNCOMPRESSED_BYTES


def test_forged_header_docx_upload_returns_400_with_bounded_memory(upload_env):
    forged = _build_forged_header_docx(40 * 1024 * 1024, declared_size=100)

    tracemalloc.start()
    try:
        response = upload_env["client"].post(
            "/api/upload/resume",
            files={"resume": ("forged.docx", forged, _DOCX_MIME)},
        )
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()

    assert response.status_code == 400, response.text
    assert peak <= MAX_DOCX_UNCOMPRESSED_BYTES
    assert upload_env["db"].scalar(select(func.count()).select_from(Upload)) == 0
    assert upload_env["db"].scalar(select(func.count()).select_from(Applicant)) == 0


def test_streamed_bytes_exceeding_cap_returns_docx_too_large_even_with_small_header(
    tmp_path, monkeypatch
):
    """If a stream yields more bytes than declared/allowed, streaming enforces the cap."""
    monkeypatch.setattr(ingest, "MAX_DOCX_UNCOMPRESSED_BYTES", 200)
    monkeypatch.setattr(resume_router, "MAX_DOCX_UNCOMPRESSED_BYTES", 200)
    path = tmp_path / "stream_overflow.docx"
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("word/document.xml", b"<w:document><w:t>ok</w:t></w:document>")

    monkeypatch.setattr(
        zipfile.ZipFile,
        "open",
        lambda self, name, mode="r", pwd=None: io.BytesIO(b"B" * 500),
    )

    result = ingest.ingest_resume(str(path))
    assert result.raw_text == ""
    assert result.flags == ["docx_too_large"]

    rejection = resume_router._sniff_resume(path.read_bytes(), ".docx")
    assert rejection is not None
    assert "expands" in rejection


def test_many_small_entries_exceeding_combined_cap_are_rejected(tmp_path, monkeypatch):
    monkeypatch.setattr(ingest, "MAX_DOCX_UNCOMPRESSED_BYTES", 500)
    monkeypatch.setattr(resume_router, "MAX_DOCX_UNCOMPRESSED_BYTES", 500)

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("word/document.xml", b"<w:document><w:t>ok</w:t></w:document>")
        for i in range(20):
            archive.writestr(f"word/extra_{i}.xml", b"X" * 40)

    payload = buf.getvalue()
    rejection = resume_router._sniff_resume(payload, ".docx")
    assert rejection is not None
    assert "expand" in rejection

    path = tmp_path / "many_entries.docx"
    path.write_bytes(payload)
    result = ingest.ingest_resume(str(path))
    assert result.raw_text == ""
    assert result.flags == ["docx_too_large"]


def test_corrupt_deflate_stream_raising_zlib_error_is_rejected(tmp_path, monkeypatch):
    payload = _build_valid_docx("Valid Text")
    path = tmp_path / "corrupt.docx"
    path.write_bytes(payload)

    def raise_zlib_error(self, *args, **kwargs):
        raise zlib.error("Error -3 while decompressing data: invalid block type")

    monkeypatch.setattr(zipfile.ZipExtFile, "read", raise_zlib_error)

    rejection = resume_router._sniff_resume(payload, ".docx")
    assert rejection == "invalid DOCX archive"

    result = ingest.ingest_resume(str(path))
    assert result.raw_text == ""
    assert any(flag.startswith("docx_error:") for flag in result.flags)


def test_valid_docx_under_cap_uploads_and_parses_identically(tmp_path, upload_env):
    payload = _build_valid_docx("Ada Lovelace Python Engineer")
    assert resume_router._sniff_resume(payload, ".docx") is None

    response = upload_env["client"].post(
        "/api/upload/resume",
        files={"resume": ("valid.docx", payload, _DOCX_MIME)},
    )
    assert response.status_code == 200, response.text
    assert response.json()["status"] == "ok"

    path = tmp_path / "valid.docx"
    path.write_bytes(payload)
    result = ingest.ingest_resume(str(path))
    assert "Ada Lovelace Python Engineer" in result.raw_text
    assert result.flags == []
