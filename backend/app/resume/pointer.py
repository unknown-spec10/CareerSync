"""Shared resume metadata pointer resolution (pure-stdlib leaf module).

Both the offline rule-based parser (``app.resume.rule_parser``) and the
pre-dispatch size guard (``app.tasks.dispatch``) need to resolve the
``resume_file`` pointer written by ``app.resume.uploads`` into
``metadata.json``. Keeping this logic in a stdlib-only leaf module guarantees
identical file selection without pulling heavy parser or PDF libraries into
``app.tasks.dispatch``.
"""

import json
import logging
from pathlib import Path

logger = logging.getLogger(__name__)

# The upload writes these beside the resume; the applicant directory is shared with
# marksheets and with earlier uploads that nothing deletes, so "first parseable file"
# is not the current resume.
METADATA_FILE_NAME = "metadata.json"
PARSEABLE_SUFFIXES = (".pdf", ".docx", ".doc", ".txt", ".png", ".jpg", ".jpeg")
# Matched against the alphanumeric-only lowercased name: `10th_marksheet.pdf`,
# `marks-card.pdf` and `Marksheet_1.pdf` are all marksheets, never the resume.
AUXILIARY_NAME_TOKENS = ("marksheet", "markscard")


def basename(storage_path: object) -> str | None:
    """File name from a storage path or GCS key, in either separator style."""
    if not isinstance(storage_path, str) or not storage_path.strip():
        return None
    return Path(storage_path.replace("\\", "/")).name or None


def is_auxiliary(name: str) -> bool:
    """True for the non-resume files that share an applicant's directory."""
    compact = "".join(ch for ch in name.lower() if ch.isalnum())
    return any(token in compact for token in AUXILIARY_NAME_TOKENS)


def resolve_pointed_resume(directory: Path) -> Path | None:
    """The parseable file ``metadata.json`` points at, if it is still there."""
    meta_path = directory / METADATA_FILE_NAME
    if not meta_path.is_file():
        return None
    try:
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        logger.warning("Ignoring unreadable resume pointer %s", meta_path)
        return None
    name = basename(meta.get("resume_file") if isinstance(meta, dict) else None)
    if not name or is_auxiliary(name):
        return None
    candidate = directory / name
    if candidate.is_file() and candidate.suffix.lower() in PARSEABLE_SUFFIXES:
        return candidate
    return None
