"""Config constants must have a reader, and the parse status vocabulary has one owner (H12).

`app/config.py` had accumulated module-level constants that nothing outside it named —
`QUESTION_TYPES`, `PROFICIENCY_MAPPING`, `ALLOWED_MIME_TYPES` and nine more — sitting beside
live knobs, so the next reader tuned a value that changed nothing. Two guards keep that shut:

1. `scripts/code_health.py::unused_constants()` and `::unused_settings()` must both report
   zero. The audit runs the same functions by hand; asserting them here is what makes the
   class of dead constant (and dead setting) fail the gate instead of waiting for the next
   audit.
2. `embedding_tasks` writes the shared `PARSE_STATUS_PROCESSING` value rather than a literal,
   so `processing` is spelled once and `failed`/`accepted`/`pending_review` keep their owner.
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BACKEND))
sys.path.insert(0, str(BACKEND / "scripts"))

from code_health import unused_constants, unused_settings  # noqa: E402

from app.config import PARSE_STATUS_PROCESSING  # noqa: E402


def test_config_has_no_module_constant_without_a_reader():
    assert unused_constants() == []


def test_config_has_no_settings_field_without_a_reader():
    """The same guard for the other half of ``config.py``.

    P1-17 deleted eleven dead fields; ``SEMANTIC_SIMILARITY_THRESHOLD`` was the last,
    kept only because the manual semantic probe read it as an argparse default. The
    probe now owns its constant, so both collectors must report zero: a field an
    operator can change while a run stays identical is a documentation bug with an
    `/api` prefix.
    """
    assert unused_settings() == []


def test_the_parse_task_writes_the_shared_processing_status():
    source = (BACKEND / "app" / "embedding_tasks.py").read_text(encoding="utf-8")
    assert "PARSE_STATUS_PROCESSING" in source
    assert not re.search(r"""parse_status\s*=\s*["']processing["']""", source), (
        "embedding_tasks must import PARSE_STATUS_PROCESSING, not spell the value itself"
    )
    assert PARSE_STATUS_PROCESSING == "processing"
