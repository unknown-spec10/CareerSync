"""DOCX ingestion must refuse a zip bomb before expanding ``word/document.xml``."""

from __future__ import annotations

import zipfile

from app.resume import ingest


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
