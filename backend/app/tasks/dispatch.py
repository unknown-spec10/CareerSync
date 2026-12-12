"""Parse-task dispatch for the demo profile: in-process ``BackgroundTasks`` only.

Cloud Tasks was removed with the demo cut. This runtime is a single Cloud Run instance
whose CPU is throttled once a response has been sent, so asynchronous work has to happen
either inside a request or through the explicit ``POST /parse/{applicant_id}`` path.
There is no external queue to fall back to, and no queue to configure.
"""

import json
import logging
from pathlib import Path
from typing import Optional

from fastapi import BackgroundTasks

from ..config import MAX_TEXT_RESUME_CHARS

logger = logging.getLogger(__name__)


class ParseInputTooLarge(Exception):
    """A stored text resume exceeds the offline parser's character cap.

    Raised before work is queued so an oversized file never reaches the CPU-bound
    parse. The upload service treats it as a skipped dispatch; the parse route maps
    it to a 413 instead of falling back to an in-request parse of the same file.
    """

    def __init__(self, applicant_id: str, chars: int) -> None:
        self.applicant_id = applicant_id
        self.chars = chars
        super().__init__(
            f"Resume text for applicant {applicant_id} has {chars} characters; "
            f"the parse limit is {MAX_TEXT_RESUME_CHARS}"
        )


def _pointed_resume(directory: Path) -> Optional[Path]:
    """The file named by metadata.json's resume_file pointer, if it still exists."""
    meta_path = directory / "metadata.json"
    try:
        payload = json.loads(meta_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        logger.warning("Ignoring unreadable resume pointer %s", meta_path)
        return None
    name = payload.get("resume_file") if isinstance(payload, dict) else None
    if not isinstance(name, str) or not name:
        return None
    candidate = directory / Path(name.replace("\\", "/")).name
    if candidate.is_file():
        return candidate
    return None


def text_resume_over_limit(applicant_dir: str) -> Optional[int]:
    """Character count of an oversized stored ``.txt`` resume, or ``None``.

    The offline parser reads a text resume whole (ingest → segment → fuzzy skill
    matching), so an unbounded file can monopolise the single instance. This is a
    second line of defence behind the upload gate: it refuses to queue — or run —
    a parse for a file that predates the cap or came from another caller. At most
    four bytes per allowed character plus one are read (UTF-8's widest encoding),
    so a multi-megabyte file is never loaded just to reject it and a multi-byte
    file cannot slip under the cap by byte counting.

    The metadata pointer decides which file is the resume, matching the parser,
    so a stale oversized file beside a small current one does not block parsing.
    A directory with no usable pointer checks every ``.txt`` file instead, so a
    legacy oversized resume cannot slip through the fallback. An unreadable file
    is logged and skipped: the parser owns the error for files it cannot open.
    """
    directory = Path(applicant_dir)
    if not directory.is_dir():
        return None
    pointed = _pointed_resume(directory)
    if pointed is not None:
        # A pointer to a PDF means the parser will read that PDF; a stale .txt
        # beside it is not the parse input and must not block the upload.
        candidates = [pointed] if pointed.suffix.lower() == ".txt" else []
    else:
        candidates = []
        try:
            entries = list(directory.iterdir())
        except OSError as exc:
            logger.warning("Could not list applicant directory %s: %s", directory, exc)
            return None
        for entry in entries:
            try:
                if entry.suffix.lower() == ".txt" and entry.is_file():
                    candidates.append(entry)
            except OSError as exc:
                logger.warning("Could not inspect stored file %s: %s", entry, exc)
    for path in candidates:
        try:
            with path.open("rb") as handle:
                sample = handle.read(MAX_TEXT_RESUME_CHARS * 4 + 1)
        except OSError as exc:
            logger.warning("Could not read stored resume %s: %s", path, exc)
            continue
        chars = len(sample.decode("utf-8-sig", errors="ignore"))
        if chars > MAX_TEXT_RESUME_CHARS:
            return chars
    return None


def dispatch_parse_task(
    applicant_id: str,
    applicant_dir: str,
    background_tasks: Optional[BackgroundTasks] = None,
) -> str:
    """Schedule a resume parse and return the identifier reported to the client.

    The task runs as a FastAPI background task, which on Cloud Run only completes while
    the request is still being served. That is why the deployed service sets
    ``ASYNC_PARSE_ENABLED=false`` and parses inline instead; the background path is for
    local development, where the process outlives the response. Either way the input is
    bounded before the work starts: an oversized text resume is refused, never queued.
    """
    from ..embedding_tasks import parse_resume_task

    if background_tasks is None:
        raise RuntimeError("no BackgroundTasks available to schedule the parse")
    oversized_chars = text_resume_over_limit(applicant_dir)
    if oversized_chars is not None:
        raise ParseInputTooLarge(applicant_id, oversized_chars)
    background_tasks.add_task(parse_resume_task, applicant_id, applicant_dir)
    logger.info("Queued parse task via BackgroundTasks for applicant %s", applicant_id)
    return applicant_id
