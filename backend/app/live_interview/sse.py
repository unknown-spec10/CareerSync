"""SSE plumbing for live interviewer/copilot streams.

Named-event dialect (``event: state_sync|token|sentence|turn_complete|
complete|error``), a sync→async bridge for llm_router's blocking stream
iterator, and a heartbeat/hard-cut wrapper — the same hygiene as the old
interview SSE streams, re-expressed for the Cadence event shapes.

Disconnect semantics (barge-in guard): when the consumer stops early —
client abort, heartbeat cut, or an upstream error — the bridge's ``finally``
sets the stop flag, closes the provider iterator, and waits a bounded time
for the producer thread, so no producer is left draining a queue nobody
reads and the per-session turn lock (released by the route's ``finally``)
is never held hostage by an abandoned stream.
"""
import asyncio
import json
import logging
import queue
import threading
from typing import Any
from collections.abc import AsyncGenerator, Iterator

from ..config import LIVE_INTERVIEW_CONFIG

logger = logging.getLogger(__name__)


def sse_event(name: str, data: dict[str, Any]) -> str:
    return f"event: {name}\ndata: {json.dumps(data)}\n\n"


SSE_STREAM_TIMEOUT_SECONDS = int(LIVE_INTERVIEW_CONFIG["SSE_STREAM_TIMEOUT_SECONDS"])
SSE_HEARTBEAT_INTERVAL_SECONDS = int(LIVE_INTERVIEW_CONFIG["SSE_HEARTBEAT_INTERVAL_SECONDS"])
SSE_PRODUCER_STOP_SECONDS = float(LIVE_INTERVIEW_CONFIG["SSE_PRODUCER_STOP_SECONDS"])


async def run_generator_in_thread(sync_gen: Iterator[str]) -> AsyncGenerator[str, None]:
    """Bridge a synchronous provider iterator to an async generator.

    The provider is iterated by a producer thread and handed to the event
    loop through a bounded queue. On early consumer exit the finally below
    stops the producer promptly (bounded wait — a provider call already in
    flight exits when it returns) and closes the sync iterator.
    """
    q: queue.Queue = queue.Queue(maxsize=10)
    stop = threading.Event()

    def offer(item: object) -> bool:
        while not stop.is_set():
            try:
                q.put(item, timeout=0.1)
                return True
            except queue.Full:
                continue
        return False

    def close_sync_gen() -> None:
        close = getattr(sync_gen, "close", None)
        if close is None:
            return
        try:
            close()
        except Exception as exc:  # provider cleanup must never mask the real error
            logger.warning("Error closing the stream provider iterator: %s", exc)

    def producer() -> None:
        try:
            if stop.is_set():
                return
            for item in sync_gen:
                if not offer(item):
                    break
        except Exception as e:  # surfaced to the consumer below
            offer(e)
        finally:
            close_sync_gen()
            offer(None)

    producer_done = asyncio.get_running_loop().run_in_executor(None, producer)

    try:
        while True:
            item = await asyncio.to_thread(q.get)
            if item is None:
                break
            if isinstance(item, Exception):
                raise item
            yield item
    finally:
        stop.set()
        try:
            q.put_nowait(None)
        except queue.Full:
            pass
        if not producer_done.done():
            try:
                await asyncio.wait_for(
                    asyncio.shield(producer_done), SSE_PRODUCER_STOP_SECONDS
                )
            except asyncio.TimeoutError:
                logger.warning(
                    "Stream producer still running %.1fs after the consumer stopped; "
                    "it exits when the current provider call returns",
                    SSE_PRODUCER_STOP_SECONDS,
                )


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
        if pending is not None and not pending.done():
            pending.cancel()
        # Closing the inner generator runs its finally blocks promptly
        # (bridge stop-flag + turn-lock release) instead of relying on GC.
        aclose = getattr(stream, "aclose", None)
        if aclose is not None:
            try:
                await aclose()
            except Exception as exc:
                logger.warning("Error closing live SSE stream: %s", exc)
