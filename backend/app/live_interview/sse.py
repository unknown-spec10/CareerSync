"""SSE plumbing for live interviewer/copilot streams.

Named-event dialect (``event: state_sync|token|sentence|turn_complete|
complete|error``) and a heartbeat/hard-cut wrapper — the same hygiene as the
old interview SSE streams, re-expressed for the Cadence event shapes.

Disconnect semantics (barge-in guard): when the consumer stops early —
client abort, heartbeat cut, or an upstream error — the wrapper's ``finally``
cancels and settles the in-flight ``__anext__`` task, then closes the inner
async generator so the upstream ``httpx`` stream closes immediately and the
per-session async turn lock is released before the response ends.
"""

import asyncio
import json
import logging
from collections.abc import AsyncGenerator
from typing import Any

import anyio
from fastapi.responses import StreamingResponse

from ..config import LIVE_INTERVIEW_CONFIG

logger = logging.getLogger(__name__)


def sse_event(name: str, data: dict[str, Any]) -> str:
    return f"event: {name}\ndata: {json.dumps(data)}\n\n"


class ClosingStreamingResponse(StreamingResponse):
    """StreamingResponse that explicitly closes its async body iterator on exit.

    Starlette's ``StreamingResponse.stream_response`` cancels on client
    disconnect without calling ``aclose()`` on ``body_iterator``. Shielding
    ``aclose()`` here ensures the wrapped SSE generator, upstream ``httpx``
    stream, and per-session async turn lock finish cleanup inside the request
    lifecycle.
    """

    async def stream_response(self, send) -> None:
        try:
            await super().stream_response(send)
        finally:
            aclose = getattr(self.body_iterator, "aclose", None)
            if aclose is not None:
                with anyio.CancelScope(shield=True):
                    await aclose()


SSE_STREAM_TIMEOUT_SECONDS = int(LIVE_INTERVIEW_CONFIG["SSE_STREAM_TIMEOUT_SECONDS"])
SSE_HEARTBEAT_INTERVAL_SECONDS = int(LIVE_INTERVIEW_CONFIG["SSE_HEARTBEAT_INTERVAL_SECONDS"])


async def wrap_named_sse(
    stream: AsyncGenerator[str, None],
    *,
    timeout_seconds: int = SSE_STREAM_TIMEOUT_SECONDS,
    heartbeat_seconds: int = SSE_HEARTBEAT_INTERVAL_SECONDS,
) -> AsyncGenerator[str, None]:
    """Heartbeat comments + hard cut for a named-event stream.

    Emits ``: ping`` after ``heartbeat_seconds`` idle (a no-op for fetch
    readers, keeps proxies from closing the connection) and cuts at
    ``timeout_seconds`` total with a terminal ``error`` event so a client
    waiting on ``turn_complete``/``complete`` can never hang.
    """
    iterator = stream.__aiter__()
    pending = None
    try:
        elapsed = 0.0
        while True:
            if elapsed >= timeout_seconds:
                logger.warning("Live SSE stream cut after %ss", timeout_seconds)
                yield sse_event("error", {"message": "The stream timed out. Please try again."})
                return
            if pending is None:
                pending = asyncio.ensure_future(iterator.__anext__())
            try:
                item = await asyncio.wait_for(asyncio.shield(pending), timeout=heartbeat_seconds)
            except asyncio.TimeoutError:
                elapsed += heartbeat_seconds
                yield ": ping\n\n"
                continue
            pending = None
            elapsed = heartbeat_seconds  # activity resets the idle budget
            yield item
    except (StopAsyncIteration, StopIteration):
        return
    except Exception as exc:
        logger.error("Live SSE stream failed: %s", exc)
        yield sse_event("error", {"message": "Streaming failed. Please try again."})
    finally:
        with anyio.CancelScope(shield=True):
            if pending is not None and not pending.done():
                pending.cancel()
                try:
                    await pending
                except (asyncio.CancelledError, StopAsyncIteration, Exception):
                    pass
            # Closing the inner generator runs its finally blocks promptly
            # (httpx stream closure + turn-lock release) instead of relying on GC.
            aclose = getattr(stream, "aclose", None)
            if aclose is not None:
                try:
                    await aclose()
                except Exception as exc:
                    logger.warning("Error closing live SSE stream: %s", exc)
