"""
rule_parser.py — DETERMINISTIC rule-based resume parser (module boundary).

████████████████████████████████████████████████████████████████████████
█  NO LLMs ANYWHERE IN THIS MODULE. No Groq, no Gemini, no Vision,     █
█  no embeddings, no network calls. Local regex + rapidfuzz only.      █
████████████████████████████████████████████████████████████████████████

Wires the four single-job stages together:

    ingest.py → preprocess_ocr.py (scanned pages only) → segmenter.py
        → extractors.py → ConfidenceScorer → state machine

Reused as-is: rapidfuzz normalization (Pass-1 semantics), ConfidenceScorer,
parse state-machine shapes (AUTO_ACCEPT / NEEDS_REVIEW / RE_PARSE), skill
taxonomy builder output (skill_taxonomy.json), extract_numeric_snippets.

RETUNED CONFIDENCE THRESHOLDS (rule-based output is sparser than LLM
output — the LLM infills plausible values, rules return null — so the
LLM bars would fail every honest parse):
    RULE_AUTO_ACCEPT_THRESHOLD = 0.75   (LLM equivalent: 0.85)
    RULE_REVIEW_THRESHOLD      = 0.50   (LLM equivalent: 0.60)
    RULE_SECTION_RETRY_THRESHOLD: n/a — rules are deterministic; a second
        pass over the same text yields the same result, so retry is
        replaced by the OCR-fallback leg (scanned pages get OCR text and
        are re-segmented once).
OCR BLEND: when the OCR leg ran, overall = 0.85 * scorer + 0.15 * OCR
    mean confidence, so weak scans cannot report high confidence.
    Per-page OCR confidence comes from preprocess_ocr.py.

Public API (mirrors ResumeParserService result shape):
    parser = RuleBasedParserService()
    result = parser.run_parse(applicant_root, applicant_id)
"""

import json
import logging
from pathlib import Path
from typing import List, Optional, Tuple

from ..config import (
    MAX_TEXT_RESUME_CHARS,
    PARSE_STATUS_ACCEPTED,
    PARSE_STATUS_FAILED,
    PARSE_STATUS_PENDING_REVIEW,
)
from .confidence_scorer import ConfidenceScorer
from .extractors import (
    extract_contact,
    extract_education,
    extract_experience,
    extract_extras,
    extract_numeric_snippets_ext,
    extract_projects,
    extract_skills,
    extract_summary,
)
from .ingest import (
    IngestResult,
    ResumeTextTooLarge,
    ingest_resume,
    read_text_resume_capped,
)
from .segmenter import split_sections

logger = logging.getLogger(__name__)

# ── Retuned thresholds for rule-based output (documented above) ──
RULE_AUTO_ACCEPT_THRESHOLD = 0.75
RULE_REVIEW_THRESHOLD = 0.50
OCR_BLEND_WEIGHT = 0.15

# The upload writes these beside the resume; the applicant directory is shared with
# marksheets and with earlier uploads that nothing deletes, so "first parseable file"
# is not the current resume.
METADATA_FILE_NAME = "metadata.json"
PARSEABLE_SUFFIXES = (".pdf", ".docx", ".doc", ".txt",
                      ".png", ".jpg", ".jpeg")
# Matched against the alphanumeric-only lowercased name: `10th_marksheet.pdf`,
# `marks-card.pdf` and `Marksheet_1.pdf` are all marksheets, never the resume.
AUXILIARY_NAME_TOKENS = ("marksheet", "markscard")

# In-engine guard for direct callers (golden scripts, offline jobs) that bypass
# the upload/dispatch HTTP guards. Only whole-text reads are bounded here: PDFs
# are page-bounded and DOCX is bounded by MAX_DOCX_UNCOMPRESSED_BYTES in ingest.
TEXT_TOO_LARGE_FLAG = "text_resume_too_large"
_TEXT_READ_SUFFIXES = {".txt", ".doc"}


def _basename(storage_path: object) -> Optional[str]:
    """File name from a storage path or GCS key, in either separator style."""
    if not isinstance(storage_path, str) or not storage_path.strip():
        return None
    return Path(storage_path.replace("\\", "/")).name or None


def _is_auxiliary(name: str) -> bool:
    """True for the non-resume files that share an applicant's directory."""
    compact = "".join(ch for ch in name.lower() if ch.isalnum())
    return any(token in compact for token in AUXILIARY_NAME_TOKENS)



# Unrecognized skills feed taxonomy growth: the parser logs them and returns
# them in ``result["unrecognized_skills"]``. The persistence layer
# (``uploads.persist_parse_result``) writes the durable queue row, so the
# offline parser never imports the database.


def _count_words(text: str) -> int:
    return len(text.split()) if text else 0


class RuleBasedParserService:
    """Deterministic, offline resume parser. Same result shape as the LLM service."""

    def __init__(self):
        self.scorer = ConfidenceScorer()
        self._last_path: str = ""

    # ── in-engine input guard ─────────────────────────────────
    @staticmethod
    def _oversized_text_chars(resume_path: str) -> Optional[int]:
        """Decoded character count over the cap, or None for a safe/PDF input."""
        if Path(resume_path).suffix.lower() not in _TEXT_READ_SUFFIXES:
            return None
        try:
            read_text_resume_capped(Path(resume_path))
        except ResumeTextTooLarge as exc:
            return exc.chars
        return None

    @staticmethod
    def _fail_oversized(result: dict, chars: int) -> dict:
        """Return the standard failed shape for an oversized text resume."""
        result["flags"].append(
            f"{TEXT_TOO_LARGE_FLAG}:{chars}>{MAX_TEXT_RESUME_CHARS}"
        )
        result["parse_status"] = PARSE_STATUS_FAILED
        logger.warning(
            "rule_parser: refusing oversized text resume (%d chars, limit %d)",
            chars, MAX_TEXT_RESUME_CHARS,
        )
        return result

    # ── primary pipeline ──────────────────────────────────────
    def run_parse(self, applicant_root: str, applicant_id: str) -> dict:
        result: dict = {
            "applicant_id": applicant_id,
            "normalized": {},
            "flags": [],
            "needs_review": False,
            "parse_status": PARSE_STATUS_ACCEPTED,
            "per_section_confidence": {},
            "overall_confidence": 0.0,
            "unrecognized_skills": [],
            "provenance": {"parser": "rule_based_v1", "llm_calls": 0},
            "llm_provenance": {"parser": "rule_based_v1", "llm_calls": 0},
            "resume_type": "unknown",
            "retry_used": False,
        }

        resume_path = self._find_resume_file(Path(applicant_root))
        if not resume_path:
            result["flags"].append("no_resume_file")
            result["parse_status"] = PARSE_STATUS_FAILED
            return result
        self._last_path = resume_path

        # Stage 0 (pre-flight): refuse an oversized text resume *before* any
        # segmentation, fuzzy skill matching or scoring can monopolise the
        # single worker. Uploads are guarded in the router/dispatch layer;
        # direct engine callers land here instead.
        oversized = self._oversized_text_chars(resume_path)
        if oversized is not None:
            return self._fail_oversized(result, oversized)

        # Stage 1: ingest (deterministic; no LLM). The catch covers a file
        # swapped between the pre-flight check and the read.
        try:
            ingested = ingest_resume(resume_path)
        except ResumeTextTooLarge as exc:
            return self._fail_oversized(result, exc.chars)
        result["resume_type"] = ingested.resume_type.value
        result["flags"].extend(ingested.flags)

        raw_text = ingested.raw_text
        ocr_conf: Optional[float] = None

        # Stage 2: OCR leg for scanned pages (offline RapidOCR/Tesseract).
        if self._needs_ocr(ingested):
            raw_text, ocr_conf = self._ocr_leg(resume_path, ingested, result)

        if not raw_text or len(raw_text.strip()) < 50:
            result["flags"].append("empty_extracted_text")
            result["parse_status"] = PARSE_STATUS_FAILED
            return result

        # Stage 3: segment + extract (regex/rapidfuzz only).
        sections = split_sections(raw_text)
        contact = extract_contact(sections["contact"])
        education = extract_education(sections["education"])
        experience = extract_experience(sections["experience"])
        skills = extract_skills(sections["skills"], fallback_text=raw_text)
        projects = extract_projects(sections["projects"])
        summary = extract_summary(raw_text)
        extras = extract_extras(
            sections["certifications"], sections["extras"], summary
        )

        # Stage 4: score with the existing scorer; blend OCR confidence.
        word_count = _count_words(raw_text)
        scores = self.scorer.score_all(
            {"name": contact["name"], "email": contact["email"],
             "phone": contact["phone"], "location": contact["location"],
             "linkedin_url": contact["linkedin_url"],
             "github_url": contact["github_url"],
             "portfolio_url": contact["portfolio_url"]},
            education, experience, skills, projects, extras,
            resume_text=raw_text, resume_word_count=word_count,
        )
        if ocr_conf is not None:
            scores["overall"] = round(
                (1 - OCR_BLEND_WEIGHT) * scores["overall"]
                + OCR_BLEND_WEIGHT * ocr_conf, 4)
            result["provenance"]["ocr_mean_confidence"] = ocr_conf
        result["per_section_confidence"] = scores
        result["overall_confidence"] = scores["overall"]
        # Alias kept for embedding_tasks / routers/resume consumers.
        result["llm_provenance"] = result["provenance"]

        # Stage 5: merge + numeric snippets.
        normalized = {
            "personal": contact,
            "summary": extras["summary"],
            "education": education["education"],
            "experience": experience["experience"],
            "skills": skills["skills"],
            "projects": projects["projects"],
            "certifications": extras["certifications"],
            "awards": extras["awards"],
            "languages_spoken": extras["languages_spoken"],
            "publications": extras["publications"],
            "volunteer": extras["volunteer"],
            "jee_rank": extract_numeric_snippets_ext(raw_text).get("jee_rank"),
        }
        result["normalized"] = normalized
        result["unrecognized_skills"] = [
            s["name"] for s in skills["skills"]
            if s.get("match_type") == "unrecognized"]
        if result["unrecognized_skills"]:
            logger.warning(
                "rule_parser: %d unrecognized skills for %s: %s",
                len(result["unrecognized_skills"]), applicant_id,
                ", ".join(result["unrecognized_skills"][:20]))

        # Stage 6: state machine with retuned thresholds.
        parse_status, needs_review = self._state_machine(
            scores["overall"], result)
        result["parse_status"] = parse_status
        result["needs_review"] = needs_review
        return result

    # ── helpers ───────────────────────────────────────────────
    def _find_resume_file(self, p: Path) -> Optional[str]:
        """The resume this parse must read, or ``None`` when the directory has none.

        ``uploads.store_upload`` writes ``metadata.json`` next to the files and names
        the current upload in ``resume_file``; that pointer is authoritative because
        the directory keeps earlier uploads (nothing deletes them) and marksheets.
        Without a usable pointer — a folder from before the sidecar existed, or a file
        that has since moved — the newest parseable file wins, so the choice cannot
        depend on directory order. Marksheets are never candidates either way.
        """
        if not p.is_dir():
            return None
        pointed = self._pointed_resume(p)
        if pointed:
            return pointed
        return self._newest_parseable(p)

    def _pointed_resume(self, p: Path) -> Optional[str]:
        """The parseable file ``metadata.json`` points at, if it is still there."""
        meta_path = p / METADATA_FILE_NAME
        if not meta_path.is_file():
            return None
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            logger.warning("rule_parser: ignoring unreadable %s", meta_path)
            return None
        name = _basename(meta.get("resume_file") if isinstance(meta, dict) else None)
        if not name or _is_auxiliary(name):
            return None
        candidate = p / name
        if candidate.is_file() and candidate.suffix.lower() in PARSEABLE_SUFFIXES:
            return str(candidate)
        return None

    def _newest_parseable(self, p: Path) -> Optional[str]:
        """Legacy fallback: the newest parseable, non-auxiliary file, ties by name."""
        candidates: List[Tuple[float, str, Path]] = []
        for entry in p.iterdir():
            if entry.suffix.lower() not in PARSEABLE_SUFFIXES:
                continue
            if _is_auxiliary(entry.name):
                continue
            try:
                if not entry.is_file():
                    continue
                candidates.append((entry.stat().st_mtime, entry.name, entry))
            except OSError:
                continue
        if not candidates:
            return None
        candidates.sort(key=lambda item: (item[0], item[1]), reverse=True)
        return str(candidates[0][2])

    def _needs_ocr(self, ingested: IngestResult) -> bool:
        ext = Path(self._last_path).suffix.lower()
        if ext in (".png", ".jpg", ".jpeg", ".tiff", ".bmp"):
            return True
        if ext != ".pdf":
            return False  # txt/docx have no pages to render
        return any(p.scanned for p in ingested.pages) \
            or len(ingested.raw_text.strip()) < 100

    def _ocr_leg(self, resume_path: str, ingested: IngestResult,
                 result: dict) -> tuple:
        from .preprocess_ocr import ocr_image_file, ocr_scanned_pages
        self._last_path = resume_path
        ext = Path(resume_path).suffix.lower()
        if ext in (".png", ".jpg", ".jpeg", ".tiff", ".bmp"):
            text, conf, engine = ocr_image_file(resume_path)
            result["flags"].append(f"ocr_engine:{engine}")
            return text, conf
        scanned = [p.page_no for p in ingested.pages if p.scanned] or None
        ocr = ocr_scanned_pages(resume_path, page_nos=scanned)
        if not ocr.pages:
            result["flags"].append("ocr_failed")
            return ingested.raw_text, None
        result["flags"].append(
            f"ocr_engine:{next(iter(ocr.pages.values())).engine}")
        merged = ingested.raw_text.strip()
        ocr_text = "\n\n".join(p.text for _, p in sorted(ocr.pages.items())
                               if p.text.strip())
        # Re-segment on OCR text when ingest found almost nothing.
        if len(merged) < 100 and ocr_text.strip():
            return ocr_text, ocr.mean_confidence
        if ocr_text.strip():
            merged = (merged + "\n\n" + ocr_text).strip()
        return merged, ocr.mean_confidence

    def run_parse_file(self, file_path: str,
                       applicant_id: str = "golden") -> dict:
        """Parse a single file directly (golden-set / debugging helper)."""
        self._last_path = file_path
        import tempfile
        with tempfile.TemporaryDirectory() as tmpdir:
            dest = Path(tmpdir) / Path(file_path).name
            import shutil
            shutil.copy(file_path, dest)
            self._last_path = str(dest)
            res = self.run_parse(tmpdir, applicant_id)
            self._last_path = file_path
            return res

    def _state_machine(self, overall: float,
                       result: dict) -> tuple:
        if overall >= RULE_AUTO_ACCEPT_THRESHOLD:
            logger.info(f"rule_parser: AUTO_ACCEPT ({overall:.3f})")
            return PARSE_STATUS_ACCEPTED, False
        if overall >= RULE_REVIEW_THRESHOLD:
            logger.info(f"rule_parser: NEEDS_REVIEW ({overall:.3f})")
            result["flags"].append(f"low_confidence:{overall:.3f}")
            return PARSE_STATUS_PENDING_REVIEW, True
        logger.warning(f"rule_parser: RE_PARSE ({overall:.3f})")
        result["flags"].append(f"very_low_confidence:{overall:.3f}")
        return PARSE_STATUS_FAILED, True
