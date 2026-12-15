"""PDF open failures are reported as ingest flags, never as an empty success.

The offline parser must still answer with a failed result when the only file in
an applicant directory cannot be read, so a broken PDF cannot masquerade as a
parseable resume with no content.
"""

import sys
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.config import PARSE_STATUS_FAILED  # noqa: E402
from app.resume.ingest import ingest_resume  # noqa: E402
from app.resume.parse_service import ResumeParserService  # noqa: E402


def test_pdf_open_error_yields_empty_text_and_an_open_error_flag(tmp_path):
    path = tmp_path / "broken.pdf"
    path.write_bytes(b"%PDF-1.4 not really a pdf")

    with patch(
        "app.resume.ingest.pdfplumber.open",
        side_effect=RuntimeError("cannot open pdf"),
    ):
        result = ingest_resume(str(path))

    assert result.raw_text == ""
    assert any(flag.startswith("open_error:") for flag in result.flags)
    assert any("cannot open pdf" in flag for flag in result.flags)


def test_parse_of_a_directory_with_no_resume_file_fails(tmp_path):
    result = ResumeParserService().run_parse(str(tmp_path), "app_no_resume")

    assert result["parse_status"] == PARSE_STATUS_FAILED
    assert "no_resume_file" in result["flags"]
    assert result["normalized"] == {}
