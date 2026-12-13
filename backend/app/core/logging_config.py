"""One-line JSON logging for Cloud Run / Cloud Logging.

The application previously used ``logging.basicConfig``, which emitted plain
text and could not be joined to a request id. This module installs a single
stdout handler whose formatter emits Cloud Logging-compatible JSON. Request and
user ids travel in context variables, so a log call deep inside a service still
carries the request it belongs to.

Nothing here logs headers, bodies, query strings or cookies.

The line is serialised with ``ensure_ascii``: the payload is always pure ASCII,
so a handler writing to a stream the platform cannot encode (a Windows console
or pipe whose code page is cp1252) cannot raise mid-``emit`` and drop the
record. Escapes decode back to the original text in Cloud Logging.
"""
from __future__ import annotations

import datetime
import json
import logging
import re
import sys
from contextvars import ContextVar

request_id_ctx: ContextVar[str] = ContextVar("request_id", default="-")
user_id_ctx: ContextVar[str] = ContextVar("user_id", default="-")

# Only fields the application explicitly attaches; everything else in
# ``record.__dict__`` is omitted so a future caller cannot accidentally log a
# token or a request body.
_EXTRA_FIELDS = ("method", "path", "status", "duration_ms")


class JsonFormatter(logging.Formatter):
    """Format one record as a single JSON object on stdout."""

    def format(self, record: logging.LogRecord) -> str:
        message = record.getMessage()
        if record.name == "uvicorn.access":
            # The abandon-capability token travels in the query string. Access
            # logs must never persist it, even though the app's own log calls
            # already omit query strings.
            message = re.sub(r"\?[^\s\"']+", "?<redacted>", message)
        payload = {
            "timestamp": datetime.datetime.now(
                datetime.timezone.utc
            ).isoformat().replace("+00:00", "Z"),
            "severity": record.levelname,
            "logger": record.name,
            "message": message,
            "request_id": request_id_ctx.get(),
            "user_id": user_id_ctx.get(),
        }
        for field in _EXTRA_FIELDS:
            value = getattr(record, field, None)
            if value is not None:
                payload[field] = value
        if record.exc_info:
            payload["exception"] = self.formatException(record.exc_info)
        # ``ensure_ascii`` is deliberate: status glyphs (``✓``, ``❌``) and the
        # box-drawing used by the env summary are not in cp1252, and a stream
        # handler that cannot encode a record raises inside ``emit`` - which
        # logs a traceback and drops the line. ASCII escapes keep every stream
        # writable and still decode to the original text.
        return json.dumps(payload, ensure_ascii=True, default=str)


def configure_logging() -> None:
    """Replace root handlers with the JSON stdout handler.

    Uvicorn installs its own handlers and formatters; clear them so their lines
    go through the same JSON formatter. ``--no-access-log`` is passed by the
    container so the request middleware's one line is the only access record.
    """
    handler = logging.StreamHandler(sys.stdout)
    handler.setFormatter(JsonFormatter())

    root = logging.getLogger()
    root.handlers.clear()
    root.addHandler(handler)
    root.setLevel(logging.INFO)

    for name in ("uvicorn", "uvicorn.error", "uvicorn.access"):
        uvicorn_logger = logging.getLogger(name)
        uvicorn_logger.handlers.clear()
        uvicorn_logger.propagate = True
