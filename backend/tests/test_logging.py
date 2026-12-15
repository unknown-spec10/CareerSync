"""JSON logs and request/user context.

The middleware must log a request even when the downstream call raises (status
500, no ``UnboundLocalError``), bind and reset both context variables, and never
serialize headers. The formatter must emit one JSON object with the Cloud
Logging fields and an allowlisted set of extras.
"""

from __future__ import annotations

import asyncio
import io
import json
import logging
from contextlib import contextmanager
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from starlette.requests import Request
from starlette.responses import Response

from app.auth import get_current_user
from app.core.logging_config import (
    JsonFormatter,
    request_id_ctx,
    user_id_ctx,
)
from app.main import add_cache_control_header


def _request(headers=None) -> Request:
    raw_headers = [
        (name.lower().encode("latin-1"), value.encode("latin-1"))
        for name, value in (headers or {}).items()
    ]
    return Request(
        {
            "type": "http",
            "method": "GET",
            "path": "/api/jobs",
            "headers": raw_headers,
            "client": ("10.0.0.1", 1234),
            "scheme": "http",
            "server": ("testserver", 80),
            "query_string": b"",
            "root_path": "",
        }
    )


@contextmanager
def _captured_main_log():
    stream = io.StringIO()
    handler = logging.StreamHandler(stream)
    handler.setFormatter(JsonFormatter())
    logger = logging.getLogger("app.main")
    old_handlers = logger.handlers[:]
    old_propagate = logger.propagate
    old_level = logger.level
    logger.handlers = [handler]
    logger.propagate = False
    logger.setLevel(logging.INFO)
    try:
        yield stream
    finally:
        logger.handlers = old_handlers
        logger.propagate = old_propagate
        logger.setLevel(old_level)


def test_json_formatter_includes_request_user_and_allowlisted_extras():
    stream = io.StringIO()
    handler = logging.StreamHandler(stream)
    handler.setFormatter(JsonFormatter())
    logger = logging.getLogger("test.json_logging")
    logger.handlers = [handler]
    logger.propagate = False
    logger.setLevel(logging.INFO)

    request_token = request_id_ctx.set("req-1")
    user_token = user_id_ctx.set("42")
    try:
        logger.info(
            "request",
            extra={
                "method": "POST",
                "path": "/api/interview/start",
                "status": 201,
                "duration_ms": 12.5,
                "authorization": "Bearer should-not-appear",
            },
        )
    finally:
        request_id_ctx.reset(request_token)
        user_id_ctx.reset(user_token)

    payload = json.loads(stream.getvalue().strip())
    assert payload["severity"] == "INFO"
    assert payload["logger"] == "test.json_logging"
    assert payload["message"] == "request"
    assert payload["request_id"] == "req-1"
    assert payload["user_id"] == "42"
    assert payload["method"] == "POST"
    assert payload["path"] == "/api/interview/start"
    assert payload["status"] == 201
    assert payload["duration_ms"] == 12.5
    assert "authorization" not in payload
    assert "should-not-appear" not in stream.getvalue()


def test_access_log_redacts_query_strings():
    stream = io.StringIO()
    handler = logging.StreamHandler(stream)
    handler.setFormatter(JsonFormatter())
    logger = logging.getLogger("uvicorn.access")
    logger.handlers = [handler]
    logger.propagate = False
    logger.setLevel(logging.INFO)
    try:
        logger.info(
            '127.0.0.1:1234 - "POST /api/interview/abandon-beacon/s1?abandon_token=SECRET HTTP/1.1" 204'
        )
    finally:
        logger.handlers = []
        logger.propagate = True

    output = stream.getvalue()
    payload = json.loads(output.strip())
    assert "SECRET" not in output
    assert "abandon_token" not in output
    assert "?<redacted>" in payload["message"]


def test_middleware_logs_a_request_and_resets_both_contexts():
    async def call_next(req):
        req.state.user_id = "9"
        return Response(content=b"ok", status_code=201)

    with _captured_main_log() as stream:
        response = asyncio.run(
            add_cache_control_header(
                _request({"x-request-id": "req-abc"}),
                call_next,
            )
        )
        payload = json.loads(stream.getvalue().strip())

    assert response.status_code == 201
    assert response.headers["X-Request-ID"] == "req-abc"
    assert payload["request_id"] == "req-abc"
    assert payload["user_id"] == "9"
    assert payload["method"] == "GET"
    assert payload["path"] == "/api/jobs"
    assert payload["status"] == 201
    assert isinstance(payload["duration_ms"], (int, float))
    assert request_id_ctx.get() == "-"
    assert user_id_ctx.get() == "-"


def test_an_unauthenticated_request_does_not_inherit_the_previous_user():
    async def private(req):
        req.state.user_id = "9"
        return Response(status_code=200)

    async def public(_request):
        return Response(status_code=200)

    with _captured_main_log() as stream:
        asyncio.run(add_cache_control_header(_request(), private))
        first = json.loads(stream.getvalue().strip().splitlines()[-1])
        asyncio.run(add_cache_control_header(_request(), public))
        second = json.loads(stream.getvalue().strip().splitlines()[-1])

    assert first["user_id"] == "9"
    assert second["user_id"] == "-"


def test_a_downstream_exception_logs_status_500_without_unbound_local():
    async def boom(_request):
        raise RuntimeError("downstream failed")

    with _captured_main_log() as stream:
        with pytest.raises(RuntimeError, match="downstream failed"):
            asyncio.run(add_cache_control_header(_request(), boom))
        payload = json.loads(stream.getvalue().strip())

    assert payload["status"] == 500
    assert payload["user_id"] == "-"


def test_authorization_header_is_never_serialized():
    async def call_next(_request):
        return Response(status_code=200)

    with _captured_main_log() as stream:
        asyncio.run(
            add_cache_control_header(
                _request({"authorization": "Bearer top-secret-token"}),
                call_next,
            )
        )

    assert "top-secret-token" not in stream.getvalue()


def test_get_current_user_binds_the_user_context(monkeypatch):
    import app.auth as auth_module

    monkeypatch.setattr(
        auth_module,
        "_active_user",
        lambda db, token: SimpleNamespace(id=7),
    )
    db = MagicMock()
    request = _request()

    async def call():
        await get_current_user(request=request, token="jwt", db=db)
        # The dependency runs in the request task; this is the context the
        # middleware's finally block reads.
        assert user_id_ctx.get() == "7"
        assert request.state.user_id == "7"

    asyncio.run(call())
    db.close.assert_called_once()


def test_a_json_line_is_ascii_so_an_ansi_code_page_cannot_break_the_handler():
    """A Windows console or pipe falls back to cp1252.

    The environment summary logs box-drawing and status glyphs. A stream
    handler that cannot encode a record raises inside ``emit``, which prints a
    traceback and drops the line - the boot-time failure this guards.
    """
    record = logging.LogRecord(
        "app.routers.deps",
        logging.INFO,
        __file__,
        258,
        "✓ Environment validation passed\n  • PG_HOST: ****",
        None,
        None,
    )

    line = JsonFormatter().format(record)

    # The failure mode is the encode step, so assert on bytes.
    line.encode("cp1252")
    assert json.loads(line)["message"].startswith("✓ Environment validation passed")
