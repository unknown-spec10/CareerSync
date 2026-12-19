"""
ingest.py — DETERMINISTIC resume ingestion (rule-based parser boundary).

No LLMs anywhere in this module. No network calls. Pure local heuristics.

Job: turn a resume file (.pdf / .txt / .docx / image) into ordered raw text
plus per-page diagnostics, reusing the existing project's components:

- Detection uses the shared signals in `signals.py` (the same THREE signals and
  ROUTER_THRESHOLDS as the router: chars/page floor → scanned, embedded images
  → visual, whitespace ratio → visual) — see `classify_resume_type`.
- Text extraction runs a layout-aware pass first (column-aware reading
  order + extract_tables for tabular resumes), then falls back to the
  existing PdfTextExtractor chain (pdfplumber → pdfminer → pdftotext).

Adds per-page `encrypted` and `scanned` flags consumed by the OCR
preprocessing stage (preprocess_ocr.py).

Public API:
    result = ingest_resume(file_path)  # -> IngestResult
"""

import io
import logging
import re
import subprocess
import zipfile
import zlib
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import pdfplumber  # type: ignore
from pdfminer.high_level import extract_text
from pdfminer.pdfdocument import PDFPasswordIncorrect
from pdfminer.pdfpage import PDFPage
from pdfminer.pdfparser import PDFSyntaxError

from ..config import (
    MAX_DOCX_UNCOMPRESSED_BYTES,
    MAX_PDF_PAGES,
    MAX_TEXT_RESUME_CHARS,
    PDFTOTEXT_TIMEOUT_SECONDS,
    ROUTER_THRESHOLDS,
)
from ..core.interfaces import TextExtractor
from .signals import ResumeType, classify_resume_type
from .signals import clean_resume_text as _clean

logger = logging.getLogger(__name__)

# The upload and dispatch guards bound text resumes before they reach the engine,
# but golden-set scripts and other offline callers invoke the parser directly.
# Enforce the same cap here, where the text is actually read, so no caller can
# push a multi-megabyte file into the CPU-bound regex/fuzzy-matching stages.
TEXT_RESUME_TOO_LARGE_MESSAGE = (
    f"resume text exceeds the parse limit of {MAX_TEXT_RESUME_CHARS} characters"
)
# UTF-8 is at most four bytes per code point; the small extra headroom covers a
# BOM and a truncated trailing sequence. This many bytes is enough to decide the
# character count without loading the whole file just to reject it.
_TEXT_SAMPLE_BYTES = MAX_TEXT_RESUME_CHARS * 4 + 8


class ResumeTextTooLarge(ValueError):
    """A text resume is longer than the offline engine may safely parse."""

    def __init__(self, chars: int) -> None:
        self.chars = chars
        super().__init__(f"{TEXT_RESUME_TOO_LARGE_MESSAGE} (got {chars})")


def read_text_resume_capped(path: Path) -> str:
    """Decode a text resume, refusing one longer than the engine's character cap.

    Reads at most ``_TEXT_SAMPLE_BYTES`` so an oversized file is never loaded in
    full merely to reject it. The cap counts decoded characters, not bytes, so
    multi-byte resumes are judged the same way as the HTTP upload gate judges
    them.
    """
    with path.open("rb") as handle:
        sample = handle.read(_TEXT_SAMPLE_BYTES)
    decoded = sample.decode("utf-8-sig", errors="ignore")
    if len(decoded) > MAX_TEXT_RESUME_CHARS:
        raise ResumeTextTooLarge(len(decoded))
    # Match Path.read_text's universal-newline translation: without it a CRLF
    # fixture becomes a blank line after clean_text() and golden parses drift.
    return decoded.replace("\r\n", "\n").replace("\r", "\n")


class PdfTooLargeError(ValueError):
    """A PDF resume exceeds the page count or extracted character budget."""

    def __init__(
        self,
        message: str,
        *,
        pages: int | None = None,
        chars: int | None = None,
    ) -> None:
        self.pages = pages
        self.chars = chars
        super().__init__(message)


def validate_pdf_page_count_bounded(
    source: bytes | Path | str,
    *,
    max_pages: int | None = None,
) -> int | None:
    """Count PDF pages up to ``max_pages + 1`` and raise ``PdfTooLargeError`` if exceeded.

    Uses ``pdfminer.pdfpage.PDFPage.get_pages`` with ``maxpages=limit + 1`` so a
    small compressed PDF declaring hundreds or thousands of pages is rejected
    after inspecting at most ``limit + 1`` pages instead of materializing every
    page object. Returns ``None`` when the PDF is encrypted or cannot be parsed
    by ``pdfminer`` so encrypted and open-error handling remains in ``_ingest_pdf``.
    """
    limit = MAX_PDF_PAGES if max_pages is None else max_pages

    def _count_stream(stream) -> int:
        count = 0
        for _ in PDFPage.get_pages(stream, maxpages=limit + 1, caching=False):
            count += 1
            if count > limit:
                raise PdfTooLargeError(
                    f"PDF exceeds the limit of {limit} pages",
                    pages=count,
                )
        return count

    try:
        if isinstance(source, (bytes, bytearray)):
            return _count_stream(io.BytesIO(source))
        with Path(source).open("rb") as handle:
            return _count_stream(handle)
    except PdfTooLargeError:
        raise
    except (OSError, PDFSyntaxError, PDFPasswordIncorrect):
        # Encrypted or syntactically unreadable PDFs fall through to the
        # caller's existing encrypted/open-error handling. Unexpected errors
        # (bugs, programmer mistakes) are not swallowed.
        return None


class PdfTextExtractor(TextExtractor):
    def _extract_text(
        self,
        path: str,
        *,
        include_pdfplumber: bool,
        validate_pages: bool,
    ) -> tuple[str, bool]:
        if validate_pages:
            validate_pdf_page_count_bounded(path, max_pages=MAX_PDF_PAGES)

        if include_pdfplumber:
            # 1) Try pdfplumber for accurate layout-preserving extraction
            try:
                with pdfplumber.open(path) as pdf:
                    pages_text: list[str] = []
                    total_chars = 0
                    truncated = False
                    for page in pdf.pages[:MAX_PDF_PAGES]:
                        page_text = page.extract_text(x_tolerance=2, y_tolerance=2) or ""
                        remaining = MAX_TEXT_RESUME_CHARS - total_chars
                        if remaining <= 0:
                            truncated = True
                            break
                        if len(page_text) > remaining:
                            pages_text.append(page_text[:remaining])
                            total_chars = MAX_TEXT_RESUME_CHARS
                            truncated = True
                            break
                        pages_text.append(page_text)
                        total_chars += len(page_text)
                    text = "\n\n".join(pages_text)
                    if text and len(text.strip()) > 0:
                        return text[:MAX_TEXT_RESUME_CHARS], truncated
            except PdfTooLargeError:
                raise
            except Exception:
                pass

        # 2) Fallback to pdfminer.six
        try:
            raw_text = extract_text(path, maxpages=MAX_PDF_PAGES) or ""
            if raw_text.strip():
                return raw_text[:MAX_TEXT_RESUME_CHARS], len(raw_text) > MAX_TEXT_RESUME_CHARS
        except Exception:
            pass

        # 3) Fallback to system pdftotext if available
        try:
            out = subprocess.check_output(
                ["pdftotext", path, "-"],
                timeout=PDFTOTEXT_TIMEOUT_SECONDS,
            )
            decoded = out.decode("utf-8", errors="ignore")
            return decoded[:MAX_TEXT_RESUME_CHARS], len(decoded) > MAX_TEXT_RESUME_CHARS
        except Exception:
            return "", False

    def extract_text(self, path: str) -> str:
        text, _ = self._extract_text(path, include_pdfplumber=True, validate_pages=True)
        return text

    def extract_text_fallback(self, path: str) -> tuple[str, bool]:
        """Try pdfminer then pdftotext (already validated; skip pdfplumber re-extraction)."""
        return self._extract_text(path, include_pdfplumber=False, validate_pages=False)


def clean_text(text: str) -> str:
    s = text.replace("\r", "\n")
    s = re.sub(r"\n{2,}", "\n\n", s)
    s = re.sub(r"[^\x00-\x7F]+", " ", s)
    return s.strip()


_FALLBACK_EXTRACTOR = PdfTextExtractor()

_LINE_TOL = 3  # vertical tolerance (pt) for grouping words into lines
_COLUMN_GAP_RATIO = 0.12  # min x-gap as a fraction of page width to count as a column split
_COLUMN_MIN_SHARE = 0.15  # each column must hold at least this share of words


@dataclass
class PageIngest:
    page_no: int
    text: str
    chars: int
    scanned: bool  # True when the page holds almost no embedded text
    has_images: bool  # embedded image objects present
    table_count: int  # tables found via extract_tables
    encrypted: bool = False


@dataclass
class IngestResult:
    raw_text: str
    resume_type: ResumeType
    pages: list[PageIngest] = field(default_factory=list)
    tables: list[list[list[str | None]]] = field(default_factory=list)
    flags: list[str] = field(default_factory=list)
    diagnostics: dict[str, Any] = field(default_factory=dict)


# ─────────────────────────────────────────────────────────────
# Column-aware reading order: sort words on x-position
# ─────────────────────────────────────────────────────────────


def _split_columns(words: list[dict], page_width: float) -> list[list[dict]]:
    """Split words into 1–2 columns by the largest x-gap. Single job: columns."""
    if len(words) < 4 or not page_width:
        return [words]
    by_x = sorted(words, key=lambda w: w["x0"])
    gaps = [by_x[i + 1]["x0"] - by_x[i]["x1"] for i in range(len(by_x) - 1)]
    if not gaps:
        return [words]
    best = max(range(len(gaps)), key=lambda i: gaps[i])
    if gaps[best] < page_width * _COLUMN_GAP_RATIO:
        return [words]
    left, right = by_x[: best + 1], by_x[best + 1 :]
    share = min(len(left), len(right)) / len(words)
    if share < _COLUMN_MIN_SHARE:
        return [words]
    return [left, right]


def _column_to_lines(words: list[dict]) -> list[str]:
    """Group one column's words into lines (top order, x order within a line)."""
    lines: dict[int, list[dict]] = {}
    for w in words:
        key = round(w["top"] / _LINE_TOL)
        lines.setdefault(key, []).append(w)
    out = []
    for key in sorted(lines):
        ordered = sorted(lines[key], key=lambda w: w["x0"])
        out.append(" ".join(w["text"] for w in ordered if w["text"].strip()))
    return [line for line in out if line]


def _column_aware_text(page) -> str:
    """Extract a page's text in column-aware reading order (left col, then right)."""
    try:
        words = page.extract_words(x_tolerance=3, y_tolerance=3, keep_blank_chars=False)
    except Exception:
        return page.extract_text(x_tolerance=3, y_tolerance=3) or ""
    if not words:
        return ""
    width = getattr(page, "width", 0) or 0
    return "\n".join(line for col in _split_columns(words, width) for line in _column_to_lines(col))


def _format_tables_text(tables: list[list[list[str | None]]]) -> str:
    """Format extracted pdfplumber tables into pipe-delimited text."""
    chunks = []
    for table in tables:
        for row in table:
            cells = [(c or "").strip() for c in row if (c or "").strip()]
            if cells:
                chunks.append(" | ".join(cells))
    return "\n".join(chunks)


def _tables_text(page) -> tuple[str, int]:
    """Extract tables for tabular resumes; returns (joined_text, table_count)."""
    try:
        tables = page.extract_tables() or []
    except Exception:
        return "", 0
    return _format_tables_text(tables), len(tables)


# ─────────────────────────────────────────────────────────────
# Main entry point
# ─────────────────────────────────────────────────────────────


def _is_encrypted_error(exc: Exception) -> bool:
    msg = str(exc).lower()
    return "password" in msg or "encrypt" in msg


_UNSAFE_XML_RE = re.compile(rb"<!\s*(?:DOCTYPE|ENTITY)\b", re.IGNORECASE)
_DOCX_READ_CHUNK_BYTES = 64 * 1024


class DocxTooLargeError(ValueError):
    """A DOCX archive exceeds the uncompressed byte budget."""

    def __init__(self, actual_bytes: int, limit_bytes: int, member: str | None = None) -> None:
        self.actual_bytes = actual_bytes
        self.limit_bytes = limit_bytes
        self.member = member
        if member:
            message = f"DOCX {member} expands to {actual_bytes} bytes (limit {limit_bytes})"
        else:
            message = f"DOCX parts expand to {actual_bytes} bytes (limit {limit_bytes})"
        super().__init__(message)


def _stream_zip_member_bounded(
    zf: zipfile.ZipFile,
    info: zipfile.ZipInfo,
    remaining_bytes: int,
    *,
    chunk_size: int,
    retain: bool,
    limit_bytes: int,
    member_label: str | None = None,
    total_before: int = 0,
) -> tuple[bytes, int]:
    """Stream one ZIP member in fixed chunks, stopping as soon as the budget is exceeded."""
    chunks: list[bytes] = []
    bytes_read = 0
    with zf.open(info) as stream:
        while True:
            budget_left = remaining_bytes - bytes_read
            to_read = min(chunk_size, budget_left + 1)
            chunk = stream.read(to_read)
            if not chunk:
                break
            bytes_read += len(chunk)
            if bytes_read > remaining_bytes:
                raise DocxTooLargeError(total_before + bytes_read, limit_bytes, member_label)
            if retain:
                chunks.append(chunk)
    return (b"".join(chunks) if retain else b""), bytes_read


def read_docx_document_xml_bounded(
    zf: zipfile.ZipFile,
    *,
    max_bytes: int | None = None,
    chunk_size: int = _DOCX_READ_CHUNK_BYTES,
    retain_document_xml: bool = True,
) -> bytes:
    """Validate and read ``word/document.xml`` using bounded chunked streaming.

    Checks central-directory ``ZipInfo.file_size`` values as a fast pre-check,
    then streams ``word/document.xml`` and all other archive members in small
    chunks against a shared uncompressed byte budget. This prevents crafted ZIP
    headers with forged ``file_size`` values from triggering an unbounded
    ``zlib`` decompression in ``ZipExtFile.read()``.
    """
    limit = MAX_DOCX_UNCOMPRESSED_BYTES if max_bytes is None else max_bytes
    document = zf.getinfo("word/document.xml")
    if document.file_size > limit:
        raise DocxTooLargeError(document.file_size, limit, "document.xml")

    infos = zf.infolist()
    declared_total = sum(info.file_size for info in infos)
    if declared_total > limit:
        raise DocxTooLargeError(declared_total, limit)

    xml_bytes, total_read = _stream_zip_member_bounded(
        zf,
        document,
        limit,
        chunk_size=chunk_size,
        retain=retain_document_xml,
        limit_bytes=limit,
        member_label="document.xml",
    )

    for info in infos:
        if info is document:
            continue
        _, member_bytes = _stream_zip_member_bounded(
            zf,
            info,
            limit - total_read,
            chunk_size=chunk_size,
            retain=False,
            limit_bytes=limit,
            total_before=total_read,
        )
        total_read += member_bytes

    return xml_bytes


def validate_docx_archive_bounded(
    zf: zipfile.ZipFile,
    *,
    max_bytes: int | None = None,
    chunk_size: int = _DOCX_READ_CHUNK_BYTES,
) -> None:
    """Stream-validate a DOCX archive without retaining decompressed XML in memory."""
    read_docx_document_xml_bounded(
        zf,
        max_bytes=max_bytes,
        chunk_size=chunk_size,
        retain_document_xml=False,
    )


def reject_unsafe_docx_xml(xml_bytes: bytes) -> None:
    """Reject a DOCX part declaring a DTD or entity before ElementTree parses it.

    ``xml.etree.ElementTree.fromstring`` is not hardened against entity
    declarations; a crafted ``word/document.xml`` can expand entities or pull
    in a DTD. Uploads are untrusted, so both DOCX readers refuse those bytes
    outright rather than relying on the parser's defaults.
    """
    if _UNSAFE_XML_RE.search(xml_bytes or b""):
        raise ValueError("DOCX document.xml contains a DTD or entity declaration")


def _ingest_pdf(path: Path) -> IngestResult:
    pages: list[PageIngest] = []
    all_tables: list[list[list[str | None]]] = []
    flags: list[str] = []

    validate_pdf_page_count_bounded(path, max_pages=MAX_PDF_PAGES)

    try:
        pdf = pdfplumber.open(str(path))
    except Exception as e:
        if _is_encrypted_error(e):
            logger.warning(f"ingest: {path.name} is encrypted/password-protected")
            return IngestResult(
                raw_text="",
                resume_type=ResumeType.SCANNED,
                flags=["encrypted"],
                diagnostics={"encrypted": True},
            )
        logger.error(f"ingest: pdfplumber open failed for {path.name}: {e}")
        return IngestResult(
            raw_text="",
            resume_type=ResumeType.TEXT,
            flags=[f"open_error:{e!s}"],
        )

    with pdf:
        if len(pdf.pages) > MAX_PDF_PAGES:
            raise PdfTooLargeError(
                f"PDF has {len(pdf.pages)} pages (limit {MAX_PDF_PAGES})",
                pages=len(pdf.pages),
            )
        cumulative_chars = 0
        for i, page in enumerate(pdf.pages[:MAX_PDF_PAGES], start=1):
            page_flags = {"scanned": False, "has_images": False, "encrypted": False}
            try:
                col_text = _column_aware_text(page)
                try:
                    page_tables = page.extract_tables() or []
                except Exception:
                    page_tables = []
                all_tables.extend(page_tables)
                tbl_text = _format_tables_text(page_tables)
                tbl_count = len(page_tables)
                text = col_text + ("\n" + tbl_text if tbl_text else "")
                has_images = bool(page.images)
            except Exception as e:
                logger.warning(f"ingest: page {i} of {path.name} failed: {e}")
                text, tbl_count, has_images = "", 0, False

            truncated = False
            remaining = MAX_TEXT_RESUME_CHARS - cumulative_chars
            if len(text) > remaining:
                text = text[: max(remaining, 0)]
                truncated = True
                if "pdf_text_truncated" not in flags:
                    flags.append("pdf_text_truncated")

            chars = len(text)
            cumulative_chars += chars
            scanned = chars < ROUTER_THRESHOLDS.get("min_chars_per_page", 200)
            page_flags.update(scanned=scanned, has_images=has_images)
            pages.append(
                PageIngest(
                    page_no=i,
                    text=text.strip(),
                    chars=chars,
                    scanned=scanned,
                    has_images=has_images,
                    table_count=tbl_count,
                )
            )
            if truncated or cumulative_chars >= MAX_TEXT_RESUME_CHARS:
                break

    if not pages:
        return IngestResult(raw_text="", resume_type=ResumeType.TEXT, flags=["no_pages"])

    total_chars = sum(p.chars for p in pages)
    total_ws = sum(sum(1 for c in p.text if c in " \t\n\r") for p in pages)
    avg_chars = total_chars / len(pages)
    ws_ratio = total_ws / total_chars if total_chars else 0.0
    has_images = any(p.has_images for p in pages)
    resume_type = classify_resume_type(avg_chars, has_images, ws_ratio)

    raw_text = "\n\n".join(p.text for p in pages if p.text).strip()[:MAX_TEXT_RESUME_CHARS]

    # Fallback leg: reuse PdfTextExtractor's pdfplumber → pdfminer → pdftotext
    # chain when the layout-aware pass yields thin text.
    if len(raw_text) < 100:
        flags.append("thin_text_fallback")
        try:
            fallback, fallback_truncated = _FALLBACK_EXTRACTOR.extract_text_fallback(str(path))
        except PdfTooLargeError:
            raise
        except Exception as e:
            logger.warning(f"ingest: fallback chain failed for {path.name}: {e}")
            fallback, fallback_truncated = "", False
        if len(fallback.strip()) > len(raw_text):
            raw_text = fallback.strip()[:MAX_TEXT_RESUME_CHARS]
            if fallback_truncated and "pdf_text_truncated" not in flags:
                flags.append("pdf_text_truncated")
            # Re-check: recovered text changes the scanned verdict, not images.
            avg_chars = len(raw_text) / len(pages)
            resume_type = classify_resume_type(avg_chars, has_images, ws_ratio)

    if all(p.scanned for p in pages):
        flags.append("all_pages_scanned")

    diagnostics = {
        "pages_checked": len(pages),
        "avg_chars_per_page": round(avg_chars, 1),
        "whitespace_ratio": round(ws_ratio, 3),
        "has_images": has_images,
        "detected_type": resume_type.value,
        "tables_found": len(all_tables),
    }
    logger.info(f"ingest: {path.name} → {resume_type.value} ({diagnostics})")
    return IngestResult(
        raw_text=_clean(raw_text),
        resume_type=resume_type,
        pages=pages,
        tables=all_tables,
        flags=flags,
        diagnostics=diagnostics,
    )


def _ingest_docx(path: Path) -> IngestResult:
    """Minimal stdlib .docx reader (same visible-text approach as the router)."""
    import xml.etree.ElementTree as ET

    try:
        with zipfile.ZipFile(path) as zf:
            xml_bytes = read_docx_document_xml_bounded(zf, max_bytes=MAX_DOCX_UNCOMPRESSED_BYTES)
            reject_unsafe_docx_xml(xml_bytes)
        root = ET.fromstring(xml_bytes)
        texts = [n.text for n in root.iter() if n.tag.endswith("}t") and n.text]
        raw = "\n".join(texts)
    except DocxTooLargeError as exc:
        logger.warning(
            "ingest: DOCX %s exceeds the uncompressed cap (%s > %s bytes)",
            path.name,
            exc.actual_bytes,
            exc.limit_bytes,
        )
        return IngestResult(
            raw_text="",
            resume_type=ResumeType.TEXT,
            flags=["docx_too_large"],
        )
    except (zipfile.BadZipFile, zlib.error, Exception) as e:
        logger.warning(f"ingest: DOCX read failed for {path.name}: {e}")
        return IngestResult(raw_text="", resume_type=ResumeType.TEXT, flags=[f"docx_error:{e!s}"])
    return IngestResult(
        raw_text=_clean(raw),
        resume_type=ResumeType.TEXT,
        pages=[
            PageIngest(
                page_no=1,
                text=_clean(raw),
                chars=len(raw),
                scanned=not raw.strip(),
                has_images=False,
                table_count=0,
            )
        ],
    )


def ingest_resume(file_path: str) -> IngestResult:
    """
    Deterministic entry point. Returns (text, type, per-page flags).
    Image files are returned as SCANNED with no text — OCR them via
    preprocess_ocr.py. No LLM calls on any path.
    """
    path = Path(file_path)
    if not path.exists():
        return IngestResult(raw_text="", resume_type=ResumeType.TEXT, flags=["file_not_found"])
    ext = path.suffix.lower()
    if ext == ".pdf":
        return _ingest_pdf(path)
    if ext == ".txt":
        raw = read_text_resume_capped(path)
        return IngestResult(raw_text=_clean(raw), resume_type=ResumeType.TEXT)
    if ext == ".docx":
        return _ingest_docx(path)
    if ext in (".png", ".jpg", ".jpeg", ".tiff", ".bmp"):
        return IngestResult(raw_text="", resume_type=ResumeType.SCANNED, flags=["image_needs_ocr"])
    try:
        return IngestResult(
            raw_text=_clean(read_text_resume_capped(path)), resume_type=ResumeType.TEXT
        )
    except ResumeTextTooLarge:
        raise  # the cap is a refusal, not a readable-file error
    except Exception as e:
        return IngestResult(raw_text="", resume_type=ResumeType.TEXT, flags=[f"read_error:{e!s}"])
