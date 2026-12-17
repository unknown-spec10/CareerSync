import asyncio
import json
import logging
import threading
import time
import uuid
from collections.abc import AsyncIterator, Callable, Iterator
from contextlib import aclosing, contextmanager
from typing import Any

import httpx
import requests
from requests.adapters import HTTPAdapter

try:
    from groq import Groq
except ImportError:  # groq is an optional dependency (STT only)
    Groq = None  # type: ignore

from ..config import settings
from . import llm_json
from .llm_budget import consume_llm_call
from .rate_limiter import groq_limiter, opencode_limiter

logger = logging.getLogger(__name__)

# Daily call budget — a hard ceiling so a bug (or a long dev session) can never
# drain the provider account without anyone noticing. The counter is in
# ``llm_call_budget``; this module only resolves the configured limit.


def _consume_call_budget() -> None:
    """Count one outbound LLM call against the durable daily ceiling."""
    limit = int(getattr(settings, "LLM_MAX_CALLS_PER_DAY", 0) or 0)
    if limit <= 0:
        return
    used = consume_llm_call(limit)
    if used % 50 == 0:
        logger.info("LLMRouter: %s/%s daily LLM calls used.", used, limit)


# Stable per-process session identifier for the OpenCode Go gateway, which
# requires ``x-opencode-session`` on every request (used for routing/caching).
_SESSION_ID = "careerguidance-" + uuid.uuid4().hex

# Product user agent for the Go gateway (must identify our own app, not a
# generic SDK/library name).
_USER_AGENT = "career-guidance-backend/1.0"

# Connection pool limits for the shared async OpenCode client (matching
# live_interview/runner_client.py).
_OPENCODE_HTTPX_LIMITS = httpx.Limits(
    max_connections=20,
    max_keepalive_connections=10,
    keepalive_expiry=30.0,
)


class AdapterClientError(Exception):
    """Single-attempt client error (4xx): do NOT trip the circuit breaker."""


_SSE_DONE = object()


@contextmanager
def _closing_response(response: Any) -> Iterator[Any]:
    """Ensure a streaming HTTP response is closed on exit, exit-safe for mocks."""
    enter = getattr(response, "__enter__", None)
    exit_ = getattr(response, "__exit__", None)
    if callable(enter) and callable(exit_):
        with response as managed:
            yield managed
        return
    try:
        yield response
    finally:
        close = getattr(response, "close", None)
        if callable(close):
            close()


def _parse_sse_line(
    line: Any,
) -> Any:
    """Parse one OpenAI-compatible SSE line.

    Returns ``_SSE_DONE`` on ``data: [DONE]``, ``None`` for non-data/malformed
    lines, or ``(delta, finish_reason, usage)``.
    """
    if not line:
        return None
    text = line.decode("utf-8") if isinstance(line, bytes) else line
    text = text.strip()
    if not text.startswith("data:"):
        return None
    payload = text[5:].strip()
    if payload == "[DONE]":
        return _SSE_DONE
    try:
        chunk = json.loads(payload)
    except ValueError:
        return None
    if not isinstance(chunk, dict):
        return None
    choices = chunk.get("choices") or []
    finish_reason: str | None = None
    if choices and isinstance(choices[0], dict):
        finish_reason = choices[0].get("finish_reason")
    usage = chunk.get("usage") if isinstance(chunk.get("usage"), dict) else None
    delta: str | None = None
    if choices:
        try:
            delta = choices[0]["delta"].get("content")
        except (KeyError, IndexError, TypeError, AttributeError):
            delta = None
    return delta, finish_reason, usage


def _empty_content_guard(
    model: str,
    finish_reason: str | None,
    usage: dict[str, Any] | None,
    max_tokens: int,
) -> None:
    """Fail loudly when a 200 response was truncated before any content.

    A reasoning model can spend the whole ``max_tokens`` budget on
    ``reasoning_content`` and answer with an empty ``content``. The gateway
    reports HTTP 200, so without this guard the empty string silently reaches
    JSON parsers/SSE consumers or reads as a vague adapter failure. Logging the
    reasoning-token count makes a regression (new model, ignored
    ``reasoning_effort``) obvious in the request log.
    """
    if not finish_reason == "length":
        return
    details = (usage or {}).get("completion_tokens_details") or {}
    reasoning_tokens = details.get("reasoning_tokens")
    completion_tokens = (usage or {}).get("completion_tokens")
    message = (
        f"OpenCode returned empty content with finish_reason=length "
        f"(model={model}, max_tokens={max_tokens}, reasoning_tokens={reasoning_tokens}, "
        f"completion_tokens={completion_tokens})"
    )
    logger.error("LLM empty-content guard: %s", message)
    raise RuntimeError(message)


def _mock_completion(messages: list[dict[str, str]]) -> str:
    """Generate a basic mock response for development/test mode."""
    prompt_text = "".join([m.get("content", "") for m in messages]).lower()
    if "question" in prompt_text and "mcq" in prompt_text:
        return json.dumps(
            {
                "questions": [
                    {
                        "question_type": "mcq",
                        "question_text": "What is the time complexity of binary search?",
                        "difficulty": "medium",
                        "category": "DSA",
                        "options": ["O(1)", "O(log n)", "O(n)", "O(n log n)"],
                        "correct_answer": "O(log n)",
                        "skills_tested": ["Algorithms"],
                        "max_score": 10.0,
                    }
                ]
            }
        )
    if "evaluate" in prompt_text:
        return json.dumps(
            {
                "score": 10.0,
                "is_correct": True,
                "strengths": ["Clear answer"],
                "weaknesses": [],
                "improvement_suggestions": "None",
                "points_covered": ["Everything"],
                "points_missed": [],
            }
        )
    if "gap" in prompt_text:
        return json.dumps(
            {
                "skill_gaps": {"Python": "strong"},
                "overall_assessment": "Good performance",
                "priority_skills": ["Algorithms"],
                "recommended_courses": [],
                "recommended_projects": [],
                "practice_problems": [],
            }
        )
    return "Mock response from LLMRouter (Mock Mode active)."


# ---------------------------------------------------------------------------
# Provider adapters — one per live provider, same chat()/stream() interface.
# Callers ask for a capability ("chat", "explanation"); the router uses the
# single configured primary provider for that capability. No model names or
# URLs live here.
# ---------------------------------------------------------------------------


class GroqAdapter:
    """STT-only transport for Groq Whisper. Chat was removed (Oct 2026 demock):
    all chat/explanation workloads route to opencode."""

    name = "groq"

    def __init__(self) -> None:
        self._client: Any = None
        self._client_api_key: str | None = None
        self._client_lock = threading.Lock()

    def _get_client(self) -> Any:
        """Return a cached Groq SDK client, rebuilding if GROQ_API_KEY changes."""
        api_key = settings.GROQ_API_KEY
        old_client: Any = None
        with self._client_lock:
            if self._client is None or self._client_api_key != api_key:
                new_client = Groq(api_key=api_key)
                old_client = self._client
                self._client = new_client
                self._client_api_key = api_key
            client = self._client
        if old_client is not None:
            close_fn = getattr(old_client, "close", None)
            if callable(close_fn):
                close_fn()
        return client

    def close(self) -> None:
        """Close and reset the cached Groq SDK client."""
        with self._client_lock:
            client = self._client
            self._client = None
            self._client_api_key = None
        if client is not None:
            close_fn = getattr(client, "close", None)
            if callable(close_fn):
                close_fn()

    async def aclose(self) -> None:
        self.close()

    def has_credentials(self) -> bool:
        return Groq is not None and bool(settings.GROQ_API_KEY)

    def transcribe(self, audio_bytes: bytes, filename: str, model: str) -> str:
        if not self.has_credentials():
            raise ValueError("Groq API key is not configured.")
        client = self._get_client()
        transcription = client.audio.transcriptions.create(
            file=(filename, audio_bytes),
            model=model,
            response_format="json",
        )
        return transcription.text


class OpenCodeAdapter:
    """Chat transport for OpenCode (OpenAI-compatible /chat/completions).

    Single attempt per call; raises on failure. Same timeout/error semantics
    as the other adapters: 4xx raises AdapterClientError (no breaker trip),
    other failures raise and trip the breaker.
    """

    name = "opencode"

    def __init__(self) -> None:
        self._session: requests.Session | None = None
        self._session_lock = threading.Lock()
        self._async_client: httpx.AsyncClient | None = None
        self._async_client_loop: asyncio.AbstractEventLoop | None = None

    def _get_session(self) -> requests.Session:
        """Return the shared pooled requests.Session, initializing lazily on first use."""
        if self._session is None:
            with self._session_lock:
                if self._session is None:
                    session = requests.Session()
                    adapter = HTTPAdapter(pool_connections=10, pool_maxsize=20)
                    session.mount("http://", adapter)
                    session.mount("https://", adapter)
                    self._session = session
        return self._session

    def _get_async_client(self) -> httpx.AsyncClient:
        """Return the shared pooled httpx.AsyncClient for the active event loop."""
        loop = asyncio.get_running_loop()
        if (
            self._async_client is None
            or getattr(self._async_client, "is_closed", False)
            or self._async_client_loop is not loop
        ):
            self._async_client = httpx.AsyncClient(limits=_OPENCODE_HTTPX_LIMITS)
            self._async_client_loop = loop
        return self._async_client

    def close(self) -> None:
        """Close and reset the sync session and detach any cached async client."""
        with self._session_lock:
            session = self._session
            self._session = None
        self._async_client = None
        self._async_client_loop = None
        if session is not None:
            session.close()

    async def aclose(self) -> None:
        """Close and reset both sync and async pooled HTTP clients."""
        client = self._async_client
        client_loop = self._async_client_loop
        self._async_client = None
        self._async_client_loop = None
        with self._session_lock:
            session = self._session
            self._session = None
        if session is not None:
            session.close()
        if client is not None and not getattr(client, "is_closed", False):
            aclose_fn = getattr(client, "aclose", None)
            if callable(aclose_fn) and (
                client_loop is None or client_loop is asyncio.get_running_loop()
            ):
                await aclose_fn()

    def _url(self) -> str:
        return f"{(settings.OPENCODE_API_BASE_URL or '').rstrip('/')}/chat/completions"

    def _headers(self, extra_headers: dict[str, str] | None = None) -> dict[str, str]:
        headers = {
            "Authorization": f"Bearer {settings.OPENCODE_API_KEY}",
            "Content-Type": "application/json",
            "x-opencode-session": _SESSION_ID,
            "User-Agent": _USER_AGENT,
        }
        # Per-call overrides (e.g. a sticky x-opencode-session for one
        # conversation's prompt cache) win over the process defaults above;
        # callers cannot remove the auth/content-type fields by omission.
        if extra_headers:
            headers.update(extra_headers)
        return headers

    def _body(
        self,
        messages: list[dict[str, str]],
        model: str,
        temperature: float,
        max_tokens: int,
        response_format: dict[str, Any] | None,
        reasoning_effort: str | None = None,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {
            "model": model,
            "messages": messages,
            "temperature": temperature,
            "max_tokens": max_tokens,
        }
        if response_format:
            body["response_format"] = response_format
        # Reasoning models on the Go gateway can burn the whole max_tokens
        # budget on reasoning_content and return empty content. Precedence:
        # an explicit per-call effort wins (one caller may opt a single call
        # back into reasoning); otherwise the global disable flag applies;
        # with the flag off and no explicit effort the body stays exactly as
        # before (provider default).
        if reasoning_effort:
            body["reasoning_effort"] = reasoning_effort
        elif settings.OPENCODE_DISABLE_REASONING:
            body["reasoning_effort"] = "none"
        return body

    def has_credentials(self) -> bool:
        return bool(settings.OPENCODE_API_KEY)

    def chat(
        self,
        messages: list[dict[str, str]],
        model: str,
        temperature: float,
        max_tokens: int,
        response_format: dict[str, Any] | None,
        timeout: int,
        extra_headers: dict[str, str] | None = None,
        reasoning_effort: str | None = None,
    ) -> str:
        if not self.has_credentials():
            raise ValueError("OpenCode API key is not configured.")
        try:
            raw_response = self._get_session().post(
                self._url(),
                headers=self._headers(extra_headers),
                json=self._body(
                    messages,
                    model,
                    temperature,
                    max_tokens,
                    response_format,
                    reasoning_effort,
                ),
                timeout=(5, timeout),
            )
        except Exception as e:
            raise RuntimeError(f"OpenCode request failed: {e}")
        with _closing_response(raw_response) as r:
            if r.status_code in (400, 401, 403):
                # Client errors - do NOT trip the breaker.
                raise AdapterClientError(f"OpenCode API status {r.status_code}: {r.text}")
            if r.status_code != 200:
                raise RuntimeError(f"OpenCode API status {r.status_code}: {r.text}")
            try:
                payload = r.json()
                choice = (payload.get("choices") or [{}])[0]
                content = (choice.get("message") or {}).get("content")
            except (ValueError, KeyError, IndexError, TypeError, AttributeError) as e:
                raise RuntimeError(f"Empty response candidates returned from OpenCode: {e}")
        if not (content or "").strip():
            _empty_content_guard(
                model, choice.get("finish_reason"), payload.get("usage"), max_tokens
            )
            raise RuntimeError("Empty response candidates returned from OpenCode.")
        return content

    def stream(
        self,
        messages: list[dict[str, str]],
        model: str,
        temperature: float,
        max_tokens: int,
        timeout: int,
        response_format: dict[str, Any] | None = None,
        extra_headers: dict[str, str] | None = None,
        reasoning_effort: str | None = None,
    ) -> Iterator[str]:
        if not self.has_credentials():
            raise ValueError("OpenCode API key is not configured.")
        body = self._body(
            messages,
            model,
            temperature,
            max_tokens,
            response_format,
            reasoning_effort,
        )
        body["stream"] = True
        try:
            raw_response = self._get_session().post(
                self._url(),
                headers=self._headers(extra_headers),
                json=body,
                timeout=(5, timeout),
                stream=True,
            )
        except Exception as e:
            raise RuntimeError(f"OpenCode request failed: {e}")
        with _closing_response(raw_response) as r:
            if r.status_code in (400, 401, 403):
                raise AdapterClientError(f"OpenCode API status {r.status_code}: {r.text}")
            if r.status_code != 200:
                raise RuntimeError(f"OpenCode API status {r.status_code}: {r.text}")
            saw_content = False
            finish_reason: str | None = None
            usage: dict[str, Any] | None = None
            done = False
            for line in r.iter_lines():
                if done:
                    continue
                parsed = _parse_sse_line(line)
                if parsed is _SSE_DONE:
                    done = True
                    continue
                if parsed is None:
                    continue
                delta, line_finish, line_usage = parsed
                if line_finish:
                    finish_reason = line_finish
                if line_usage is not None:
                    usage = line_usage
                if delta:
                    saw_content = True
                    yield delta

        # A stream that ends on the length cap without emitting a single delta
        # is the same failure as an empty non-streaming body: the reasoning
        # tokens ate the whole budget. A truncated stream that did emit text is
        # left to the caller (it may still be useful).
        if not saw_content:
            _empty_content_guard(model, finish_reason, usage, max_tokens)
            # A reasoning model can also end an empty stream with "stop" (or no
            # finish_reason at all). Never hand an empty 200 stream to an SSE
            # consumer — chat already raises on an empty body, streams must too.
            raise RuntimeError("Empty response candidates returned from OpenCode stream.")

    async def astream(
        self,
        messages: list[dict[str, str]],
        model: str,
        temperature: float,
        max_tokens: int,
        timeout: int,
        response_format: dict[str, Any] | None = None,
        extra_headers: dict[str, str] | None = None,
        reasoning_effort: str | None = None,
    ) -> AsyncIterator[str]:
        if not self.has_credentials():
            raise ValueError("OpenCode API key is not configured.")
        body = self._body(
            messages,
            model,
            temperature,
            max_tokens,
            response_format,
            reasoning_effort,
        )
        body["stream"] = True
        client_timeout = httpx.Timeout(
            connect=5.0, read=float(timeout), write=float(timeout), pool=5.0
        )
        saw_content = False
        finish_reason: str | None = None
        usage: dict[str, Any] | None = None
        try:
            client = self._get_async_client()
            async with client.stream(
                "POST",
                self._url(),
                headers=self._headers(extra_headers),
                json=body,
                timeout=client_timeout,
            ) as r:
                if r.status_code in (400, 401, 403):
                    err_text = (await r.aread()).decode("utf-8", errors="replace")
                    raise AdapterClientError(f"OpenCode API status {r.status_code}: {err_text}")
                if r.status_code != 200:
                    err_text = (await r.aread()).decode("utf-8", errors="replace")
                    raise RuntimeError(f"OpenCode API status {r.status_code}: {err_text}")
                done = False
                async for line in r.aiter_lines():
                    if done:
                        continue
                    parsed = _parse_sse_line(line)
                    if parsed is _SSE_DONE:
                        done = True
                        continue
                    if parsed is None:
                        continue
                    delta, line_finish, line_usage = parsed
                    if line_finish:
                        finish_reason = line_finish
                    if line_usage is not None:
                        usage = line_usage
                    if delta:
                        saw_content = True
                        yield delta
        except (AdapterClientError, RuntimeError, ValueError):
            raise
        except Exception as e:
            raise RuntimeError(f"OpenCode request failed: {e}") from e

        if not saw_content:
            _empty_content_guard(model, finish_reason, usage, max_tokens)
            raise RuntimeError("Empty response candidates returned from OpenCode stream.")


class LLMRouter:
    """
    Capability-based router over a small provider-adapter registry.

    Callers ask for a capability ("chat", "explanation") and the router uses
    the single configured primary provider for that capability. Exactly one
    adapter attempt per call; any failure raises (callers own their recovery:
    interview question bank, evaluator error path, learning-path template,
    RAG error return, offline explanation).
    Any explicitly named provider tries once and raises.
    """

    def __init__(self) -> None:
        self._adapters: dict[str, Any] = {
            "groq": GroqAdapter(),
            "opencode": OpenCodeAdapter(),
        }

    def close(self) -> None:
        """Close and reset all cached sync HTTP clients across registered adapters."""
        for adapter in self._adapters.values():
            close_fn = getattr(adapter, "close", None)
            if callable(close_fn):
                close_fn()

    async def aclose(self) -> None:
        """Close and reset all cached sync and async HTTP clients across registered adapters."""
        for adapter in self._adapters.values():
            aclose_fn = getattr(adapter, "aclose", None)
            if callable(aclose_fn):
                await aclose_fn()
            else:
                close_fn = getattr(adapter, "close", None)
                if callable(close_fn):
                    close_fn()

    # -------------------------------------------------------------------------
    # Registry / selection helpers
    # -------------------------------------------------------------------------

    def get_adapter(self, name: str) -> Any:
        key = (name or "").lower()
        if key not in self._adapters:
            raise ValueError(f"Unknown provider: {name}")
        return self._adapters[key]

    def _slot(self, capability: str) -> tuple[str, str]:
        if capability == "explanation":
            return (
                settings.MODEL_EXPLAIN_PRIMARY_PROVIDER,
                settings.MODEL_EXPLAIN_PRIMARY_NAME,
            )
        return (
            settings.MODEL_CHAT_PRIMARY_PROVIDER,
            settings.MODEL_CHAT_PRIMARY_NAME,
        )

    def _order_for_capability(self, capability: str) -> list[str]:
        cap = capability if capability in ("chat", "explanation") else "chat"
        primary, _ = self._slot(cap)
        name = (primary or "").lower()
        if name not in self._adapters:
            raise ValueError(f"Unknown provider: {primary!r} (capability {cap!r})")
        return [name]

    def model_for(self, provider: str, capability: str = "chat") -> str:
        """Resolve the concrete model name for a provider + capability slot."""
        pname = (provider or "").lower()
        cap = capability if capability in ("chat", "explanation") else "chat"
        primary, primary_name = self._slot(cap)
        if pname == (primary or "").lower() and primary_name:
            return primary_name
        if pname == "opencode":
            return settings.OPENCODE_CHAT_MODEL
        raise ValueError(f"Unknown provider: {provider}")

    def ordered_adapters(self, capability: str = "chat") -> list[tuple[Any, str]]:
        """Adapter + resolved model for a capability (single provider)."""
        cap = capability if capability in ("chat", "explanation") else "chat"
        return [
            (self._adapters[n], self.model_for(n, cap)) for n in self._order_for_capability(cap)
        ]

    def is_chat_available(self) -> bool:
        """True when the configured chat primary adapter has credentials."""
        try:
            names = self._order_for_capability("chat")
        except ValueError:
            return False
        return self._adapters[names[0]].has_credentials()

    def stt_model(self) -> str:
        return settings.MODEL_STT_NAME or settings.GROQ_STT_MODEL

    def transcribe_audio(self, audio_bytes: bytes, filename: str) -> str:
        """Speech-to-text via the configured MODEL_STT_PROVIDER adapter.

        STT is an outbound provider call like chat/SSE/explanations, so it goes
        through the same seam: breaker, pacing, and one unit of the daily budget.
        """
        provider = (settings.MODEL_STT_PROVIDER or "groq").lower()
        adapter = self._adapters.get(provider)
        if adapter is None or not hasattr(adapter, "transcribe"):
            raise ValueError(f"Unknown STT provider: {settings.MODEL_STT_PROVIDER}")
        text, _latency = self._call_adapter(
            provider,
            lambda: adapter.transcribe(
                audio_bytes=audio_bytes, filename=filename, model=self.stt_model()
            ),
        )
        return text

    # -------------------------------------------------------------------------
    # Utilities
    # -------------------------------------------------------------------------

    def clean_json_text(self, text: str) -> str:
        """Strip markdown fences and extract raw JSON content."""
        return llm_json.clean_json_text(text)

    # -------------------------------------------------------------------------
    # Primary completion routing
    # -------------------------------------------------------------------------

    def _resolve_order(self, provider: str | None, capability: str) -> tuple[list[str], str]:
        """Return (single adapter name to try, capability slot for model resolution)."""
        if provider is None:
            cap = capability if capability in ("chat", "explanation") else "chat"
            return self._order_for_capability(cap), cap
        key = str(provider).lower()
        if key in self._adapters:
            # Explicitly named providers try once and raise.
            cap = capability if capability in ("chat", "explanation") else "chat"
            return [key], cap
        if key in ("chat", "explanation"):
            return self._order_for_capability(key), key
        if key == "auto":
            return self._order_for_capability("chat"), "chat"
        logger.error(f"LLMRouter: Unknown provider '{provider}' requested.")
        raise ValueError(f"Unknown provider: {provider}")

    def _limiter_for(self, adapter_name: str):
        """Breaker/pacing state for one adapter (Groq STT has its own breaker)."""
        return groq_limiter if adapter_name == "groq" else opencode_limiter

    def _begin_outbound_call(self, pname: str):
        """Breaker check → pacing → budget, in that order, for every adapter call.

        Consumption happens immediately before the transport call so a refusal
        from an OPEN breaker never spends the day's allowance (H8).
        """
        limiter = self._limiter_for(pname)
        if not limiter.allow_call():
            logger.warning(f"LLMRouter: {pname} circuit breaker is OPEN.")
            raise RuntimeError(f"{pname} circuit breaker is OPEN.")
        limiter.acquire_sync()
        _consume_call_budget()
        return limiter

    async def _abegin_outbound_call(self, pname: str):
        """Async pre-flight: breaker check → async pacing → offloaded budget."""
        limiter = self._limiter_for(pname)
        allowed = await asyncio.to_thread(limiter.allow_call)
        if not allowed:
            logger.warning(f"LLMRouter: {pname} circuit breaker is OPEN.")
            raise RuntimeError(f"{pname} circuit breaker is OPEN.")
        await limiter.acquire()
        await asyncio.to_thread(_consume_call_budget)
        return limiter

    def _call_adapter(self, pname: str, operation: Callable[[], Any]) -> tuple[Any, float]:
        """The single shared outbound seam for chat, explanations and STT.

        ``operation`` performs exactly one adapter transport call. Returns the
        result and latency; client errors pass through without tripping the
        breaker, any other failure is reported before it is re-raised.
        """
        limiter = self._begin_outbound_call(pname)
        start_time = time.monotonic()
        try:
            result = operation()
        except AdapterClientError:
            raise
        except Exception as e:
            logger.warning(f"LLMRouter: {pname} call failed: {e}.")
            limiter.report_failure()
            raise
        return result, time.monotonic() - start_time

    def generate_chat_completion(
        self,
        messages: list[dict[str, str]],
        provider: str | None = None,
        model_name: str | None = None,
        temperature: float = 0.1,
        max_tokens: int = 4096,
        response_format: dict[str, Any] | None = None,
        timeout: int = 60,
        capability: str = "chat",
        extra_headers: dict[str, str] | None = None,
        reasoning_effort: str | None = None,
    ) -> dict[str, Any]:
        """
        Generate chat completion via the single configured adapter.

        Callers pass ``capability="chat"`` (or ``"explanation"``) and no
        provider/model; named providers try once. Exactly one adapter attempt
        is made; any failure raises. Missing credentials raise a clear
        configuration error at call time (no silent mock responses).

        Returns:
            Dict with keys: content, model, _latency, _provenance
        """
        names, slot_cap = self._resolve_order(provider, capability)
        pname = names[0]
        adapter = self._adapters[pname]
        model = model_name or self.model_for(pname, slot_cap)
        logger.info(f"LLMRouter: Sending request to {pname} (model={model})")
        content, latency = self._call_adapter(
            pname,
            lambda: adapter.chat(
                messages=messages,
                model=model,
                temperature=temperature,
                max_tokens=max_tokens,
                response_format=response_format,
                timeout=timeout,
                extra_headers=extra_headers,
                reasoning_effort=reasoning_effort,
            ),
        )
        provenance: dict[str, Any] = {
            "provider": pname,
            "model": model,
            "fallback": False,
            "mock": False,
        }
        return {
            "content": content,
            "model": model,
            "_latency": latency,
            "_provenance": provenance,
        }

    # -------------------------------------------------------------------------
    # Streaming completions
    # -------------------------------------------------------------------------

    def generate_chat_completion_stream(
        self,
        messages: list[dict[str, str]],
        provider: str | None = None,
        model_name: str | None = None,
        temperature: float = 0.5,
        max_tokens: int = 1024,
        timeout: int = 60,
        capability: str = "chat",
        response_format: dict[str, Any] | None = None,
        extra_headers: dict[str, str] | None = None,
        reasoning_effort: str | None = None,
    ):
        """
        Stream chat completion via the single configured adapter.

        Callers pass ``capability="chat"`` and no provider/model; named
        providers try once. Any failure raises. Missing credentials raise a
        clear configuration error at call time (no silent mock responses).
        Yields str content chunks.
        """
        names, slot_cap = self._resolve_order(provider, capability)
        pname = names[0]
        adapter = self._adapters[pname]
        model = model_name or self.model_for(pname, slot_cap)
        logger.info(f"LLMRouter: Starting stream from {pname} (model={model})")
        # Same pre-flight as every other outbound call: breaker, pacing, then one
        # budget unit. Streaming iterates lazily, so the seam's pre-flight is used
        # here and the success/failure reporting stays around the iteration.
        limiter = self._begin_outbound_call(pname)
        try:
            for chunk in adapter.stream(
                messages=messages,
                model=model,
                temperature=temperature,
                max_tokens=max_tokens,
                timeout=timeout,
                response_format=response_format,
                extra_headers=extra_headers,
                reasoning_effort=reasoning_effort,
            ):
                if chunk:
                    yield chunk
            limiter.report_success()
            return
        except AdapterClientError as e:
            logger.warning(f"LLMRouter: {pname} stream client error: {e}.")
            raise
        except Exception as e:
            logger.warning(f"LLMRouter: {pname} stream failed: {e}.")
            limiter.report_failure()
            raise

    async def agenerate_chat_completion_stream(
        self,
        messages: list[dict[str, str]],
        provider: str | None = None,
        model_name: str | None = None,
        temperature: float = 0.5,
        max_tokens: int = 1024,
        timeout: int = 60,
        capability: str = "chat",
        response_format: dict[str, Any] | None = None,
        extra_headers: dict[str, str] | None = None,
        reasoning_effort: str | None = None,
    ) -> AsyncIterator[str]:
        """Async stream chat completion via the single configured adapter.

        Uses native async ``httpx`` transport without pinning executor threads.
        Enforces the same breaker, pacing, daily budget, empty-content guard,
        and ``AdapterClientError`` semantics as ``generate_chat_completion_stream``.
        """
        names, slot_cap = self._resolve_order(provider, capability)
        pname = names[0]
        adapter = self._adapters[pname]
        model = model_name or self.model_for(pname, slot_cap)
        logger.info(f"LLMRouter: Starting async stream from {pname} (model={model})")
        limiter = await self._abegin_outbound_call(pname)
        try:
            async with aclosing(
                adapter.astream(
                    messages=messages,
                    model=model,
                    temperature=temperature,
                    max_tokens=max_tokens,
                    timeout=timeout,
                    response_format=response_format,
                    extra_headers=extra_headers,
                    reasoning_effort=reasoning_effort,
                )
            ) as astream:
                async for chunk in astream:
                    if chunk:
                        yield chunk
            await asyncio.to_thread(limiter.report_success)
            return
        except AdapterClientError as e:
            logger.warning(f"LLMRouter: {pname} async stream client error: {e}.")
            raise
        except Exception as e:
            logger.warning(f"LLMRouter: {pname} async stream failed: {e}.")
            await asyncio.to_thread(limiter.report_failure)
            raise


# Singleton instance
llm_router = LLMRouter()
