"""Engine-level guard: a direct parse caller cannot wedge the worker with a huge .txt.

The upload and dispatch guards reject a 4 MB text resume, but golden-set scripts
and other offline callers invoke ``RuleBasedParserService.run_parse`` directly.
These tests pin the in-engine cap and assert that no extraction/scoring stage is
reached for an oversized file.
"""
from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.config import MAX_TEXT_RESUME_CHARS  # noqa: E402
from app.resume import rule_parser  # noqa: E402
from app.resume.ingest import (  # noqa: E402
    TEXT_RESUME_TOO_LARGE_MESSAGE,
    ResumeTextTooLarge,
    ingest_resume,
    read_text_resume_capped,
)


def _write_text(tmp_path: Path, chars: int, name: str = "resume.txt") -> Path:
    path = tmp_path / name
    path.write_text("x" * chars, encoding="utf-8")
    return path


@pytest.mark.parametrize("chars", [MAX_TEXT_RESUME_CHARS + 1, 4 * 1024 * 1024])
def test_engine_refuses_oversized_text_before_extraction(tmp_path, monkeypatch, chars):
    """Direct run_parse returns `failed` and never enters stage 3."""
    _write_text(tmp_path, chars)

    def forbidden(*args, **kwargs):
        raise AssertionError("extraction/scoring ran on an oversized resume")

    for stage in ("split_sections", "extract_contact", "extract_skills",
                  "extract_numeric_snippets_ext"):
        monkeypatch.setattr(rule_parser, stage, forbidden)

    result = rule_parser.RuleBasedParserService().run_parse(
        str(tmp_path), "app_oversized"
    )

    assert result["parse_status"] == "failed"
    assert result["needs_review"] is False
    assert result["normalized"] == {}
    assert result["overall_confidence"] == 0.0
    flags = result["flags"]
    assert any(f.startswith("text_resume_too_large:") for f in flags), flags
    assert str(MAX_TEXT_RESUME_CHARS) in " ".join(flags), flags


def test_reader_raises_a_stable_value_error_one_over_the_cap(tmp_path):
    """The low-level reader refuses with a clean, matchable ValueError."""
    path = _write_text(tmp_path, MAX_TEXT_RESUME_CHARS + 1)

    with pytest.raises(ResumeTextTooLarge) as excinfo:
        read_text_resume_capped(path)

    assert isinstance(excinfo.value, ValueError)
    assert excinfo.value.chars == MAX_TEXT_RESUME_CHARS + 1
    assert TEXT_RESUME_TOO_LARGE_MESSAGE in str(excinfo.value)
    assert str(MAX_TEXT_RESUME_CHARS) in str(excinfo.value)


def test_reader_accepts_exactly_at_the_cap(tmp_path):
    """The cap is inclusive: a resume at the boundary parses normally."""
    path = _write_text(tmp_path, MAX_TEXT_RESUME_CHARS)
    assert read_text_resume_capped(path) == "x" * MAX_TEXT_RESUME_CHARS


def test_ingest_refuses_oversized_text_directly(tmp_path):
    """A direct ingest caller gets the same ValueError, not silent work."""
    path = _write_text(tmp_path, 4 * 1024 * 1024)
    with pytest.raises(ResumeTextTooLarge):
        ingest_resume(str(path))


def test_facade_run_parse_inherits_the_cap(tmp_path):
    """ResumeParserService, the historic facade, is guarded through run_parse."""
    from app.resume.parse_service import ResumeParserService

    _write_text(tmp_path, 4 * 1024 * 1024)
    result = ResumeParserService().run_parse(str(tmp_path), "app_facade")

    assert result["parse_status"] == "failed"
    assert any(f.startswith("text_resume_too_large:") for f in result["flags"])


def test_engine_still_parses_a_normal_resume(tmp_path):
    """An ordinary fixture passes the cap and reaches extraction."""
    sample = Path(__file__).parent / "sample_resume_1.txt"
    (tmp_path / "resume.txt").write_bytes(sample.read_bytes())

    result = rule_parser.RuleBasedParserService().run_parse(
        str(tmp_path), "app_normal"
    )

    assert result["parse_status"] == "accepted"
    assert not any(f.startswith("text_resume_too_large") for f in result["flags"])
