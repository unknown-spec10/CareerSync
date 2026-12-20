"""LLM router tests — single-provider architecture.

- Chat/explanation resolve to ONE configured primary provider (default
  opencode/DeepSeek). Exactly one adapter attempt per call; any failure
  raises (callers own their recovery: question bank, template, offline).
- Explicitly named providers try ONCE and raise.
- Groq is STT-only: provider="groq" chat raises (no HTTP, no silent mock).
- Missing credentials raise a clear configuration error at call time.
- Hermeticity comes from EXPLICIT mocks (unittest.mock on adapters/httpx),
  never via a global flag.
"""

import logging
from unittest.mock import MagicMock, patch

import pytest

from app.config import settings
from app.core import rate_limiter
from app.core.llm_router import llm_router


class MockChoice:
    def __init__(self, content):
        self.message = MagicMock()
        self.message.content = content


class MockCompletion:
    def __init__(self, content):
        self.choices = [MockChoice(content)]
        self.usage = None


class MockResponse:
    def __init__(self, status_code, json_data=None, text=""):
        self.status_code = status_code
        self._json_data = json_data
        self.text = text
        self.headers = {}

    def json(self):
        return self._json_data


@pytest.fixture(autouse=True)
def run_around_tests():
    # Reset circuit breakers + pacing so limiter state never leaks between tests
    for limiter in (rate_limiter.groq_limiter, rate_limiter.opencode_limiter):
        limiter.state = rate_limiter.STATE_CLOSED
        limiter.last_state_change = 0.0
        limiter.trial_in_progress = False
        limiter.trial_start_time = 0.0
        limiter._last_call_time = 0.0
    # Reset cached pooled HTTP clients so mocks and sessions never leak between tests
    llm_router.close()
    # Save original settings
    orig_opencode_key = settings.OPENCODE_API_KEY
    orig_opencode_chat = settings.OPENCODE_CHAT_MODEL
    orig_primary_provider = settings.MODEL_CHAT_PRIMARY_PROVIDER
    orig_primary_name = settings.MODEL_CHAT_PRIMARY_NAME
    orig_disable_reasoning = settings.OPENCODE_DISABLE_REASONING

    settings.OPENCODE_API_KEY = "oc_test_key"
    # Pin slots to the defaults; individual tests override via settings.
    settings.MODEL_CHAT_PRIMARY_PROVIDER = "opencode"
    settings.MODEL_CHAT_PRIMARY_NAME = ""
    # Pin the flag off for payload-shape tests; the production default is now
    # True, asserted separately by the settings test below.
    settings.OPENCODE_DISABLE_REASONING = False

    yield

    llm_router.close()
    # Restore original settings
    settings.OPENCODE_API_KEY = orig_opencode_key
    settings.OPENCODE_CHAT_MODEL = orig_opencode_chat
    settings.MODEL_CHAT_PRIMARY_PROVIDER = orig_primary_provider
    settings.MODEL_CHAT_PRIMARY_NAME = orig_primary_name
    settings.OPENCODE_DISABLE_REASONING = orig_disable_reasoning


def test_json_cleaning():
    text_with_fences = '```json\n{\n  "key": "value"\n}\n```'
    cleaned = llm_router.clean_json_text(text_with_fences)
    assert cleaned == '{\n  "key": "value"\n}'

    text_no_fences = '{\n  "key": "value"\n}'
    cleaned = llm_router.clean_json_text(text_no_fences)
    assert cleaned == text_no_fences


@patch("app.core.llm_router.requests.Session.post")
def test_groq_chat_removed_raises_without_http(mock_post):
    # Groq is STT-only after the demock: naming it for chat raises a clear
    # configuration error with no HTTP and no silent mock.
    with pytest.raises(ValueError, match="Unknown provider"):
        llm_router.generate_chat_completion(
            [{"role": "user", "content": "Hello Groq"}],
            provider="groq",
        )
    assert mock_post.call_count == 0


@patch("app.core.llm_router.requests.Session.post")
def test_groq_stream_removed_raises_without_http(mock_post):
    with pytest.raises(ValueError, match="Unknown provider"):
        list(
            llm_router.generate_chat_completion_stream(
                [{"role": "user", "content": "Hi"}], provider="groq"
            )
        )
    assert mock_post.call_count == 0


def test_model_for_groq_raises():
    with pytest.raises(ValueError, match="Unknown provider"):
        llm_router.model_for("groq", "chat")
    with pytest.raises(ValueError, match="Unknown provider"):
        llm_router.model_for("groq", "explanation")


def test_missing_keys_raise_clear_error():
    # No credentials: a clear configuration error at call time, no HTTP.
    settings.OPENCODE_API_KEY = ""
    with patch("app.core.llm_router.requests.Session.post") as mock_post:
        with pytest.raises(ValueError, match="OpenCode API key is not configured"):
            llm_router.generate_chat_completion(
                [{"role": "user", "content": "hello"}], provider=None, capability="chat"
            )
    assert mock_post.call_count == 0


def test_explicit_mock_helper_serves_without_http():
    # Hermeticity via EXPLICIT mock: a static JSON payload is injected directly
    # as the stubbed adapter return (no global flag, no HTTP).
    stubbed = (
        '{"skill_gaps": {"Python": "strong"}, "overall_assessment": "Good performance", '
        '"priority_skills": ["Algorithms"], "recommended_courses": [], '
        '"recommended_projects": [], "practice_problems": []}'
    )
    assert "skill_gaps" in stubbed
    with patch.object(
        llm_router.get_adapter("opencode"), "chat", return_value=stubbed
    ) as mock_chat:
        with patch("app.core.llm_router.requests.Session.post") as mock_post:
            res = llm_router.generate_chat_completion(
                [{"role": "user", "content": "gap analysis please"}],
                provider=None,
                capability="chat",
            )
    assert res["content"] == stubbed
    assert res["_provenance"]["mock"] is False
    assert res["_provenance"]["fallback"] is False
    assert mock_chat.call_count == 1
    assert mock_post.call_count == 0


def test_is_chat_available_false_without_keys():
    settings.OPENCODE_API_KEY = ""
    assert llm_router.is_chat_available() is False


def test_is_chat_available_true_with_keys():
    settings.OPENCODE_API_KEY = "oc_test_key"
    assert llm_router.is_chat_available() is True


# ---------------------------------------------------------------------------
# OpenCode provider (OpenAI-compatible). All HTTP is mocked; no live calls.
# ---------------------------------------------------------------------------


class MockOpenAIResponse(MockResponse):
    def __init__(self, status_code, json_data=None, text="", sse_lines=None):
        super().__init__(status_code, json_data, text)
        self._sse_lines = sse_lines or []

    def iter_lines(self):
        return iter(self._sse_lines)


def _opencode_ok(content="Mock OpenCode Response"):
    return MockOpenAIResponse(
        status_code=200,
        json_data={"choices": [{"message": {"content": content}}]},
    )


def _sse_chunk(content):
    import json as _json

    return "data: " + _json.dumps({"choices": [{"delta": {"content": content}}]})


@patch("app.core.llm_router.requests.Session.post")
def test_opencode_completion_success(mock_post):
    mock_post.return_value = _opencode_ok()

    messages = [{"role": "user", "content": "Hello OpenCode"}]
    res = llm_router.generate_chat_completion(messages, provider="opencode")

    assert res["content"] == "Mock OpenCode Response"
    assert res["model"] == settings.OPENCODE_CHAT_MODEL
    assert res["_provenance"]["provider"] == "opencode"
    assert res["_provenance"]["fallback"] is False
    assert mock_post.call_count == 1
    url = mock_post.call_args.args[0]
    assert url == settings.OPENCODE_API_BASE_URL.rstrip("/") + "/chat/completions"
    assert mock_post.call_args.kwargs["headers"]["Authorization"] == "Bearer oc_test_key"
    assert mock_post.call_args.kwargs["json"]["model"] == settings.OPENCODE_CHAT_MODEL


@patch("app.core.llm_router.requests.Session.post")
@patch("app.core.llm_router.Groq")
def test_capability_uses_single_configured_provider(mock_groq, mock_post):
    # Default: opencode primary serves; exactly one adapter attempt fires.
    mock_post.return_value = _opencode_ok("primary opencode response")

    messages = [{"role": "user", "content": "Hello"}]
    res = llm_router.generate_chat_completion(messages, provider=None, capability="chat")

    assert res["content"] == "primary opencode response"
    assert res["_provenance"]["provider"] == "opencode"
    assert res["_provenance"]["fallback"] is False
    assert mock_post.call_count == 1
    mock_groq.assert_not_called()


@patch("app.core.llm_router.requests.Session.post")
@patch("app.core.llm_router.Groq")
def test_primary_failure_raises(mock_groq, mock_post):
    # Single provider: a primary failure raises; no second adapter fires.
    mock_post.return_value = MockOpenAIResponse(status_code=500, text="OpenCode down")

    messages = [{"role": "user", "content": "Hello"}]
    with pytest.raises(RuntimeError, match="OpenCode API status 500"):
        llm_router.generate_chat_completion(messages, provider=None, capability="chat")

    assert mock_post.call_count == 1
    mock_groq.assert_not_called()


@patch("app.core.llm_router.requests.Session.post")
@patch("app.core.llm_router.Groq")
def test_no_second_adapter_on_primary_failure(mock_groq, mock_post):
    # Even with a credentialed second adapter available, the router makes
    # exactly one attempt and raises its error.
    mock_post.return_value = MockOpenAIResponse(status_code=500, text="OpenCode down")
    mock_client = MagicMock()
    mock_groq.return_value = mock_client

    messages = [{"role": "user", "content": "Hello"}]
    with pytest.raises(RuntimeError, match="OpenCode API status 500"):
        llm_router.generate_chat_completion(messages, provider=None, capability="chat")

    assert mock_post.call_count == 1
    mock_client.chat.completions.create.assert_not_called()


@patch("app.core.llm_router.requests.Session.post")
def test_opencode_failure_raises_no_further_fallback(mock_post):
    # Single provider: failure must raise, never silently succeed.
    mock_post.return_value = MockOpenAIResponse(status_code=500, text="OpenCode down")

    messages = [{"role": "user", "content": "Hello OpenCode"}]
    with pytest.raises(RuntimeError, match="OpenCode API status 500"):
        llm_router.generate_chat_completion(messages, provider="opencode")

    assert mock_post.call_count == 1


@patch("app.core.llm_router.requests.Session.post")
def test_opencode_client_error_raises_without_breaker_trip(mock_post):
    # 4xx surfaces as AdapterClientError; success afterwards proves no trip.
    from app.core.llm_router import AdapterClientError

    mock_post.return_value = MockOpenAIResponse(status_code=401, text="bad key")

    messages = [{"role": "user", "content": "Hello OpenCode"}]
    with pytest.raises(AdapterClientError, match="OpenCode API status 401"):
        llm_router.generate_chat_completion(messages, provider="opencode")
    assert rate_limiter.opencode_limiter.state == rate_limiter.STATE_CLOSED


def test_opencode_missing_key_raises():
    settings.OPENCODE_API_KEY = ""
    with pytest.raises(ValueError, match="OpenCode API key is not configured"):
        llm_router.generate_chat_completion(
            [{"role": "user", "content": "hi"}], provider="opencode"
        )


@patch("app.core.llm_router.requests.Session.post")
def test_opencode_stream_success(mock_post):
    mock_post.return_value = MockOpenAIResponse(
        status_code=200,
        sse_lines=[_sse_chunk("hello "), _sse_chunk("world"), "data: [DONE]"],
    )

    messages = [{"role": "user", "content": "Hi"}]
    out = "".join(llm_router.generate_chat_completion_stream(messages, provider="opencode"))

    assert out == "hello world"
    body = mock_post.call_args.kwargs["json"]
    assert body["stream"] is True
    # The transport must be put in streaming mode too; a mock that accepts any
    # kwargs would otherwise hide a dropped `stream=True` on requests.post.
    assert mock_post.call_args.kwargs["stream"] is True


def test_primary_name_override_and_unknown_primary():
    # MODEL_CHAT_PRIMARY_NAME pins the model the single provider is called
    # with; an unknown primary provider raises instead of silently skipping.
    settings.MODEL_CHAT_PRIMARY_PROVIDER = "opencode"
    settings.MODEL_CHAT_PRIMARY_NAME = "custom-chat-model"
    assert llm_router.model_for("opencode", "chat") == "custom-chat-model"
    settings.MODEL_CHAT_PRIMARY_NAME = ""
    assert llm_router.model_for("opencode", "chat") == settings.OPENCODE_CHAT_MODEL
    settings.MODEL_CHAT_PRIMARY_PROVIDER = "nim"
    with pytest.raises(ValueError, match="Unknown provider"):
        llm_router.generate_chat_completion(
            [{"role": "user", "content": "hi"}], provider=None, capability="chat"
        )


# ---------------------------------------------------------------------------
# OpenCode Go gateway headers
# ---------------------------------------------------------------------------


def test_opencode_headers_include_go_gateway_fields():
    import uuid as _uuid

    from app.core.llm_router import _SESSION_ID, OpenCodeAdapter

    adapter = OpenCodeAdapter()
    headers = adapter._headers()

    assert headers["Authorization"] == "Bearer oc_test_key"
    assert headers["Content-Type"] == "application/json"
    assert headers["x-opencode-session"] == _SESSION_ID
    assert headers["User-Agent"] == "career-guidance-backend/1.0"

    # Session id is process-stable: identical across calls (and across
    # adapter instances), and generated once at import time.
    assert adapter._headers()["x-opencode-session"] == headers["x-opencode-session"]
    assert OpenCodeAdapter()._headers()["x-opencode-session"] == _SESSION_ID

    # Stable per process, not a fresh uuid per call.
    assert _SESSION_ID.startswith("careerguidance-")
    _uuid.UUID(_SESSION_ID[len("careerguidance-") :])


@patch("app.core.llm_router.requests.Session.post")
def test_opencode_headers_sent_on_chat_and_stream(mock_post):
    from app.core.llm_router import _SESSION_ID

    mock_post.return_value = _opencode_ok("ok")
    llm_router.generate_chat_completion([{"role": "user", "content": "Hello"}], provider="opencode")
    chat_headers = mock_post.call_args.kwargs["headers"]
    assert chat_headers["x-opencode-session"] == _SESSION_ID
    assert chat_headers["User-Agent"] == "career-guidance-backend/1.0"
    assert chat_headers["Authorization"] == "Bearer oc_test_key"

    mock_post.return_value = MockOpenAIResponse(
        status_code=200,
        sse_lines=[_sse_chunk("hi"), "data: [DONE]"],
    )
    assert (
        "".join(
            llm_router.generate_chat_completion_stream(
                [{"role": "user", "content": "Hi"}], provider="opencode"
            )
        )
        == "hi"
    )
    stream_headers = mock_post.call_args.kwargs["headers"]
    assert stream_headers["x-opencode-session"] == _SESSION_ID
    assert stream_headers["User-Agent"] == "career-guidance-backend/1.0"


# ---------------------------------------------------------------------------
# OpenCode reasoning suppression flag (OPENCODE_DISABLE_REASONING)
# ---------------------------------------------------------------------------


@patch("app.core.llm_router.requests.Session.post")
def test_opencode_disable_reasoning_flag_true_on_chat_and_stream(mock_post):
    from app.core.llm_router import OpenCodeAdapter

    settings.OPENCODE_DISABLE_REASONING = True
    adapter = OpenCodeAdapter()

    # _body() is shared: both chat() and stream() must carry the field.
    chat_body = adapter._body([{"role": "user", "content": "long prompt"}], "m", 0.1, 4096, None)
    assert chat_body["reasoning_effort"] == "none"

    mock_post.return_value = _opencode_ok("ok")
    llm_router.generate_chat_completion([{"role": "user", "content": "Hello"}], provider="opencode")
    sent_chat = mock_post.call_args.kwargs["json"]
    assert sent_chat["reasoning_effort"] == "none"
    # Existing payload fields are untouched.
    assert sent_chat["model"] == settings.OPENCODE_CHAT_MODEL
    assert sent_chat["messages"] == [{"role": "user", "content": "Hello"}]

    mock_post.return_value = MockOpenAIResponse(
        status_code=200,
        sse_lines=[_sse_chunk("hi"), "data: [DONE]"],
    )
    assert (
        "".join(
            llm_router.generate_chat_completion_stream(
                [{"role": "user", "content": "Hi"}], provider="opencode"
            )
        )
        == "hi"
    )
    sent_stream = mock_post.call_args.kwargs["json"]
    assert sent_stream["stream"] is True
    assert sent_stream["reasoning_effort"] == "none"


@patch("app.core.llm_router.requests.Session.post")
def test_opencode_disable_reasoning_flag_false_omits_field(mock_post):
    from app.core.llm_router import OpenCodeAdapter

    settings.OPENCODE_DISABLE_REASONING = False
    adapter = OpenCodeAdapter()

    # Byte-identical body to the historical payload: no extra keys at all.
    body = adapter._body([{"role": "user", "content": "hi"}], "m", 0.1, 128, None)
    assert body == {
        "model": "m",
        "messages": [{"role": "user", "content": "hi"}],
        "temperature": 0.1,
        "max_tokens": 128,
    }
    assert "reasoning_effort" not in body

    mock_post.return_value = _opencode_ok("ok")
    llm_router.generate_chat_completion([{"role": "user", "content": "Hello"}], provider="opencode")
    assert "reasoning_effort" not in mock_post.call_args.kwargs["json"]

    mock_post.return_value = MockOpenAIResponse(
        status_code=200,
        sse_lines=[_sse_chunk("hi"), "data: [DONE]"],
    )
    assert (
        "".join(
            llm_router.generate_chat_completion_stream(
                [{"role": "user", "content": "Hi"}], provider="opencode"
            )
        )
        == "hi"
    )
    assert "reasoning_effort" not in mock_post.call_args.kwargs["json"]


def test_opencode_disable_reasoning_defaults_to_true():
    # Local dev, tests and Cloud Run must agree: an unset variable disables
    # reasoning. Setting it to false is the explicit opt-in that re-enables it.
    from app.config import Settings

    assert "OPENCODE_DISABLE_REASONING" in Settings.model_fields
    assert Settings.model_fields["OPENCODE_DISABLE_REASONING"].default is True
    # Standard pydantic-style bool parsing (truthy/falsey env strings).
    assert Settings(OPENCODE_DISABLE_REASONING="true").OPENCODE_DISABLE_REASONING is True
    assert Settings(OPENCODE_DISABLE_REASONING="0").OPENCODE_DISABLE_REASONING is False


@patch("app.core.llm_router.requests.Session.post")
def test_router_passes_a_scalar_timeout_to_the_adapter(mock_post):
    """The adapter owns the (connect, read) tuple; the router must not wrap it twice.

    Passing `timeout=(5, timeout)` into a method that already does
    `timeout=(5, timeout)` produced `(5, (5, 60))`, which `requests` rejects on
    every chat and stream call. Mocked HTTP calls hid it because a mock accepts
    any timeout shape.
    """
    mock_post.return_value = _opencode_ok("ok")
    llm_router.generate_chat_completion([{"role": "user", "content": "Hello"}], provider="opencode")
    assert mock_post.call_args.kwargs["timeout"] == (5, 60)

    mock_post.return_value = MockOpenAIResponse(
        status_code=200, sse_lines=[_sse_chunk("hi"), "data: [DONE]"]
    )
    assert (
        "".join(
            llm_router.generate_chat_completion_stream(
                [{"role": "user", "content": "Hi"}], provider="opencode"
            )
        )
        == "hi"
    )
    assert mock_post.call_args.kwargs["timeout"] == (5, 60)


# ---------------------------------------------------------------------------
# Empty-content guard (reasoning tokens consume the whole max_tokens budget)
# ---------------------------------------------------------------------------


@patch("app.core.llm_router.requests.Session.post")
def test_empty_non_streaming_body_truncated_by_reasoning_raises_explicitly(mock_post, caplog):
    from app.core.llm_router import OpenCodeAdapter

    mock_post.return_value = MockOpenAIResponse(
        status_code=200,
        json_data={
            "choices": [
                {
                    "message": {"content": "", "reasoning_content": "thinking..."},
                    "finish_reason": "length",
                }
            ],
            "usage": {
                "completion_tokens": 600,
                "completion_tokens_details": {"reasoning_tokens": 600},
            },
        },
    )

    with caplog.at_level(logging.ERROR, logger="app.core.llm_router"):
        with pytest.raises(RuntimeError, match="reasoning_tokens=600"):
            OpenCodeAdapter().chat(
                messages=[{"role": "user", "content": "hi"}],
                model="m",
                temperature=0.2,
                max_tokens=600,
                response_format=None,
                timeout=30,
            )
    assert "finish_reason=length" in caplog.text
    assert "reasoning_tokens=600" in caplog.text


@patch("app.core.llm_router.requests.Session.post")
def test_empty_non_streaming_body_without_length_still_uses_generic_error(mock_post):
    from app.core.llm_router import OpenCodeAdapter

    mock_post.return_value = MockOpenAIResponse(
        status_code=200,
        json_data={"choices": [{"message": {"content": ""}, "finish_reason": "stop"}]},
    )
    with pytest.raises(RuntimeError, match="Empty response candidates"):
        OpenCodeAdapter().chat(
            messages=[{"role": "user", "content": "hi"}],
            model="m",
            temperature=0.2,
            max_tokens=150,
            response_format=None,
            timeout=30,
        )


@patch("app.core.llm_router.requests.Session.post")
def test_stream_with_no_deltas_and_length_finish_reason_raises(mock_post, caplog):
    from app.core.llm_router import OpenCodeAdapter

    mock_post.return_value = MockOpenAIResponse(
        status_code=200,
        sse_lines=[
            'data: {"choices":[{"delta":{},"finish_reason":"length"}],'
            '"usage":{"completion_tokens":600,'
            '"completion_tokens_details":{"reasoning_tokens":600}}}',
            "data: [DONE]",
        ],
    )

    with caplog.at_level(logging.ERROR, logger="app.core.llm_router"):
        with pytest.raises(RuntimeError, match="reasoning_tokens=600"):
            list(
                OpenCodeAdapter().stream(
                    messages=[{"role": "user", "content": "hi"}],
                    model="m",
                    temperature=0.2,
                    max_tokens=600,
                    timeout=30,
                )
            )
    assert "finish_reason=length" in caplog.text


@patch("app.core.llm_router.requests.Session.post")
def test_stream_with_deltas_and_length_finish_reason_is_allowed(mock_post):
    from app.core.llm_router import OpenCodeAdapter

    mock_post.return_value = MockOpenAIResponse(
        status_code=200,
        sse_lines=[
            'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":null}]}',
            'data: {"choices":[{"delta":{},"finish_reason":"length"}]}',
            "data: [DONE]",
        ],
    )
    assert list(
        OpenCodeAdapter().stream(
            messages=[{"role": "user", "content": "hi"}],
            model="m",
            temperature=0.2,
            max_tokens=600,
            timeout=30,
        )
    ) == ["hi"]


def _make_fake_async_stream_client(
    *,
    status_code: int = 200,
    sse_lines: list[str] | None = None,
    body_bytes: bytes = b"",
    state: dict | None = None,
):
    """Build a fake httpx.AsyncClient class for OpenCodeAdapter.astream tests."""
    lines = list(sse_lines or [])

    class _FakeResp:
        def __init__(self) -> None:
            self.status_code = status_code

        async def __aenter__(self):
            if state is not None:
                state["entered"] = True
            return self

        async def __aexit__(self, exc_type, exc, tb):
            if state is not None:
                state["exited"] = True
            return False

        async def aread(self) -> bytes:
            return body_bytes

        async def aiter_lines(self):
            for idx, line in enumerate(lines):
                if state is not None:
                    state["lines_read"] = idx + 1
                yield line

    class _FakeAsyncClient:
        def __init__(self, **_kwargs) -> None:
            self.is_closed = False

        def stream(self, _method, _url, **_kwargs):
            return _FakeResp()

        async def aclose(self) -> None:
            self.is_closed = True

    return _FakeAsyncClient


def test_astream_with_no_deltas_and_length_finish_reason_raises(monkeypatch, caplog):
    import asyncio

    from app.core import llm_router as router_module
    from app.core.llm_router import OpenCodeAdapter

    state: dict = {"entered": False, "exited": False}
    monkeypatch.setattr(
        router_module.httpx,
        "AsyncClient",
        _make_fake_async_stream_client(
            status_code=200,
            sse_lines=[
                'data: {"choices":[{"delta":{},"finish_reason":"length"}],'
                '"usage":{"completion_tokens":600,'
                '"completion_tokens_details":{"reasoning_tokens":600}}}',
                "data: [DONE]",
            ],
            state=state,
        ),
    )

    async def _run():
        adapter = OpenCodeAdapter()
        try:
            return [
                chunk
                async for chunk in adapter.astream(
                    messages=[{"role": "user", "content": "hi"}],
                    model="m",
                    temperature=0.2,
                    max_tokens=600,
                    timeout=30,
                )
            ]
        finally:
            await adapter.aclose()

    with caplog.at_level(logging.ERROR, logger="app.core.llm_router"):
        with pytest.raises(RuntimeError, match="reasoning_tokens=600"):
            asyncio.run(_run())
    assert "finish_reason=length" in caplog.text
    assert state["entered"] and state["exited"]


def test_astream_empty_stream_without_length_raises_generic_error(monkeypatch):
    import asyncio

    from app.core import llm_router as router_module
    from app.core.llm_router import OpenCodeAdapter

    monkeypatch.setattr(
        router_module.httpx,
        "AsyncClient",
        _make_fake_async_stream_client(
            status_code=200,
            sse_lines=[
                'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
                "data: [DONE]",
            ],
        ),
    )

    async def _run():
        adapter = OpenCodeAdapter()
        try:
            return [
                chunk
                async for chunk in adapter.astream(
                    messages=[{"role": "user", "content": "hi"}],
                    model="m",
                    temperature=0.2,
                    max_tokens=600,
                    timeout=30,
                )
            ]
        finally:
            await adapter.aclose()

    with pytest.raises(
        RuntimeError,
        match=r"^Empty response candidates returned from OpenCode stream\.$",
    ):
        asyncio.run(_run())


def test_astream_with_deltas_and_length_finish_reason_is_allowed(monkeypatch):
    import asyncio

    from app.core import llm_router as router_module
    from app.core.llm_router import OpenCodeAdapter

    monkeypatch.setattr(
        router_module.httpx,
        "AsyncClient",
        _make_fake_async_stream_client(
            status_code=200,
            sse_lines=[
                'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":null}]}',
                'data: {"choices":[{"delta":{},"finish_reason":"length"}]}',
                "data: [DONE]",
            ],
        ),
    )

    async def _run():
        adapter = OpenCodeAdapter()
        try:
            return [
                chunk
                async for chunk in adapter.astream(
                    messages=[{"role": "user", "content": "hi"}],
                    model="m",
                    temperature=0.2,
                    max_tokens=600,
                    timeout=30,
                )
            ]
        finally:
            await adapter.aclose()

    assert asyncio.run(_run()) == ["hi"]


@pytest.mark.parametrize("status_code", [400, 401, 403])
def test_astream_client_errors_raise_adapter_client_error(monkeypatch, status_code):
    import asyncio

    from app.core import llm_router as router_module
    from app.core.llm_router import AdapterClientError, OpenCodeAdapter

    monkeypatch.setattr(
        router_module.httpx,
        "AsyncClient",
        _make_fake_async_stream_client(
            status_code=status_code,
            body_bytes=b"client error body",
        ),
    )

    async def _run():
        adapter = OpenCodeAdapter()
        try:
            return [
                chunk
                async for chunk in adapter.astream(
                    messages=[{"role": "user", "content": "hi"}],
                    model="m",
                    temperature=0.2,
                    max_tokens=600,
                    timeout=30,
                )
            ]
        finally:
            await adapter.aclose()

    with pytest.raises(
        AdapterClientError,
        match=rf"^OpenCode API status {status_code}: client error body$",
    ):
        asyncio.run(_run())


def test_astream_server_error_raises_runtime_error(monkeypatch):
    import asyncio

    from app.core import llm_router as router_module
    from app.core.llm_router import OpenCodeAdapter

    monkeypatch.setattr(
        router_module.httpx,
        "AsyncClient",
        _make_fake_async_stream_client(
            status_code=502,
            body_bytes=b"bad gateway",
        ),
    )

    async def _run():
        adapter = OpenCodeAdapter()
        try:
            return [
                chunk
                async for chunk in adapter.astream(
                    messages=[{"role": "user", "content": "hi"}],
                    model="m",
                    temperature=0.2,
                    max_tokens=600,
                    timeout=30,
                )
            ]
        finally:
            await adapter.aclose()

    with pytest.raises(RuntimeError, match=r"^OpenCode API status 502: bad gateway$"):
        asyncio.run(_run())


def test_stream_and_astream_ignore_trailing_lines_after_done_without_early_break(monkeypatch):
    import asyncio

    from app.core import llm_router as router_module
    from app.core.llm_router import OpenCodeAdapter

    sse_lines = [
        _sse_chunk("hello"),
        "data: [DONE]",
        _sse_chunk("should-be-ignored"),
        "data: trailing",
    ]

    sync_state = {"lines_read": 0}

    class _CountingSyncResp(MockOpenAIResponse):
        def iter_lines(self):
            for idx, line in enumerate(sse_lines):
                sync_state["lines_read"] = idx + 1
                yield line

    monkeypatch.setattr(
        router_module.requests.Session,
        "post",
        lambda self, *a, **kw: _CountingSyncResp(200),
    )
    sync_adapter = OpenCodeAdapter()
    assert list(
        sync_adapter.stream(
            messages=[{"role": "user", "content": "hi"}],
            model="m",
            temperature=0.2,
            max_tokens=64,
            timeout=30,
        )
    ) == ["hello"]
    assert sync_state["lines_read"] == len(sse_lines)
    sync_adapter.close()

    async_state = {"lines_read": 0}
    monkeypatch.setattr(
        router_module.httpx,
        "AsyncClient",
        _make_fake_async_stream_client(
            status_code=200,
            sse_lines=sse_lines,
            state=async_state,
        ),
    )

    async def _run():
        adapter = OpenCodeAdapter()
        try:
            return [
                chunk
                async for chunk in adapter.astream(
                    messages=[{"role": "user", "content": "hi"}],
                    model="m",
                    temperature=0.2,
                    max_tokens=64,
                    timeout=30,
                )
            ]
        finally:
            await adapter.aclose()

    assert asyncio.run(_run()) == ["hello"]
    assert async_state["lines_read"] == len(sse_lines)


# ---------------------------------------------------------------------------
# Per-call extra_headers / reasoning_effort (live-interview seams, Phase 0)
# ---------------------------------------------------------------------------


def test_extra_headers_override_sticky_session_but_keep_defaults():
    from app.core.llm_router import OpenCodeAdapter

    adapter = OpenCodeAdapter()
    headers = adapter._headers({"x-opencode-session": "live-sess-123"})

    assert headers["x-opencode-session"] == "live-sess-123"
    # Defaults the caller cannot accidentally drop by omitting them.
    assert headers["Authorization"] == "Bearer oc_test_key"
    assert headers["Content-Type"] == "application/json"
    assert headers["User-Agent"] == "career-guidance-backend/1.0"
    # No overrides: the process-stable session id still applies.
    assert adapter._headers()["x-opencode-session"] == adapter._headers(None)["x-opencode-session"]


@patch("app.core.llm_router.requests.Session.post")
def test_extra_headers_sent_on_chat_and_stream(mock_post):
    mock_post.return_value = _opencode_ok("ok")
    llm_router.generate_chat_completion(
        [{"role": "user", "content": "Hello"}],
        provider="opencode",
        extra_headers={"x-opencode-session": "live-sess-123"},
    )
    assert mock_post.call_args.kwargs["headers"]["x-opencode-session"] == "live-sess-123"
    assert mock_post.call_args.kwargs["headers"]["Authorization"] == "Bearer oc_test_key"

    mock_post.return_value = MockOpenAIResponse(
        status_code=200,
        sse_lines=[_sse_chunk("hi"), "data: [DONE]"],
    )
    assert (
        "".join(
            llm_router.generate_chat_completion_stream(
                [{"role": "user", "content": "Hi"}],
                provider="opencode",
                extra_headers={"x-opencode-session": "live-sess-123"},
            )
        )
        == "hi"
    )
    assert mock_post.call_args.kwargs["headers"]["x-opencode-session"] == "live-sess-123"


@patch("app.core.llm_router.requests.Session.post")
def test_explicit_reasoning_effort_overrides_global_disable(mock_post):
    from app.core.llm_router import OpenCodeAdapter

    settings.OPENCODE_DISABLE_REASONING = True
    adapter = OpenCodeAdapter()

    # Explicit effort wins over the global disable flag (shared _body).
    body = adapter._body(
        [{"role": "user", "content": "hi"}],
        "m",
        0.2,
        4000,
        None,
        reasoning_effort="low",
    )
    assert body["reasoning_effort"] == "low"

    # ...and through the router on both transports.
    mock_post.return_value = _opencode_ok("ok")
    llm_router.generate_chat_completion(
        [{"role": "user", "content": "Hello"}],
        provider="opencode",
        reasoning_effort="low",
    )
    assert mock_post.call_args.kwargs["json"]["reasoning_effort"] == "low"

    mock_post.return_value = MockOpenAIResponse(
        status_code=200,
        sse_lines=[_sse_chunk("hi"), "data: [DONE]"],
    )
    assert (
        "".join(
            llm_router.generate_chat_completion_stream(
                [{"role": "user", "content": "Hi"}],
                provider="opencode",
                reasoning_effort="low",
            )
        )
        == "hi"
    )
    assert mock_post.call_args.kwargs["json"]["reasoning_effort"] == "low"


@patch("app.core.llm_router.requests.Session.post")
def test_no_per_call_overrides_keeps_historical_body_and_header(mock_post):
    # The autouse fixture pins OPENCODE_DISABLE_REASONING=False: with no
    # per-call arguments the request must be byte-identical to before
    # Phase 0 (no reasoning_effort key, process-stable session header).
    from app.core.llm_router import _SESSION_ID

    mock_post.return_value = _opencode_ok("ok")
    llm_router.generate_chat_completion([{"role": "user", "content": "Hello"}], provider="opencode")
    sent = mock_post.call_args.kwargs["json"]
    assert "reasoning_effort" not in sent
    assert mock_post.call_args.kwargs["headers"]["x-opencode-session"] == _SESSION_ID


@patch("app.core.llm_router.requests.Session.post")
def test_stream_response_format_passthrough(mock_post):
    # adapter.stream() previously hardcoded response_format=None; the router
    # param must reach the body now.
    mock_post.return_value = MockOpenAIResponse(
        status_code=200,
        sse_lines=[_sse_chunk("hi"), "data: [DONE]"],
    )
    assert (
        "".join(
            llm_router.generate_chat_completion_stream(
                [{"role": "user", "content": "Hi"}],
                provider="opencode",
                response_format={"type": "json_object"},
            )
        )
        == "hi"
    )
    assert mock_post.call_args.kwargs["json"]["response_format"] == {"type": "json_object"}


@patch("app.core.llm_router.requests.Session.post")
def test_debrief_shaped_call_combines_all_three_overrides(mock_post):
    # The Phase 3 debrief shape (confirmed A1): json_object + explicit
    # reasoning_effort="low" overriding the global disable + sticky
    # per-session header, in one non-streaming call.
    settings.OPENCODE_DISABLE_REASONING = True
    mock_post.return_value = _opencode_ok('{"executive_summary": "ok"}')

    res = llm_router.generate_chat_completion(
        [{"role": "user", "content": "Evaluate this mock interview."}],
        provider="opencode",
        capability="chat",
        response_format={"type": "json_object"},
        max_tokens=4000,
        timeout=120,
        extra_headers={"x-opencode-session": "live-sess-123"},
        reasoning_effort="low",
    )

    assert res["content"] == '{"executive_summary": "ok"}'
    sent = mock_post.call_args.kwargs["json"]
    assert sent["response_format"] == {"type": "json_object"}
    assert sent["reasoning_effort"] == "low"
    assert sent["max_tokens"] == 4000
    assert mock_post.call_args.kwargs["timeout"] == (5, 120)
    assert mock_post.call_args.kwargs["headers"]["x-opencode-session"] == "live-sess-123"


# ---------------------------------------------------------------------------
# Pooled HTTP client reuse, per-call header isolation, and shutdown cleanup
# ---------------------------------------------------------------------------


def test_opencode_sync_reuses_single_session_never_bare_requests_post_and_closes_errors(
    monkeypatch,
):
    import requests

    from app.core import llm_router as router_module
    from app.core.llm_router import AdapterClientError, OpenCodeAdapter

    def fail_bare_post(*_args, **_kwargs):
        raise AssertionError("bare requests.post must not be called")

    monkeypatch.setattr(router_module.requests, "post", fail_bare_post)

    seen_sessions: list[requests.Session] = []
    seen_headers: list[dict[str, str]] = []
    responses: list[MagicMock] = []

    class _TrackedResponse(MockOpenAIResponse):
        def __init__(self, status_code, json_data=None, text="", sse_lines=None):
            super().__init__(status_code, json_data, text, sse_lines)
            self.closed = False

        def close(self):
            self.closed = True

    def fake_session_post(self_session, _url, **kwargs):
        seen_sessions.append(self_session)
        seen_headers.append(dict(kwargs["headers"]))
        return responses.pop(0)

    monkeypatch.setattr(requests.Session, "post", fake_session_post)

    adapter = OpenCodeAdapter()
    r1 = _TrackedResponse(200, json_data={"choices": [{"message": {"content": "first"}}]})
    r2 = _TrackedResponse(200, sse_lines=[_sse_chunk("streamed"), "data: [DONE]"])
    r3 = _TrackedResponse(401, text="bad key")
    r4 = _TrackedResponse(500, text="server error")
    responses.extend([r1, r2, r3, r4])

    assert (
        adapter.chat(
            [{"role": "user", "content": "one"}],
            "m",
            0.1,
            32,
            None,
            10,
            extra_headers={"x-opencode-session": "sess-A"},
        )
        == "first"
    )
    assert (
        "".join(
            adapter.stream(
                [{"role": "user", "content": "two"}],
                "m",
                0.1,
                32,
                10,
                extra_headers={"x-opencode-session": "sess-B"},
            )
        )
        == "streamed"
    )
    with pytest.raises(AdapterClientError, match="status 401"):
        adapter.chat([{"role": "user", "content": "three"}], "m", 0.1, 32, None, 10)
    with pytest.raises(RuntimeError, match="status 500"):
        adapter.chat([{"role": "user", "content": "four"}], "m", 0.1, 32, None, 10)

    # All four calls reused the exact same requests.Session instance.
    assert len(seen_sessions) == 4
    first_session = seen_sessions[0]
    assert all(s is first_session for s in seen_sessions)
    # Shared session headers were never mutated by per-call overrides.
    assert "x-opencode-session" not in first_session.headers
    assert seen_headers[0]["x-opencode-session"] == "sess-A"
    assert seen_headers[1]["x-opencode-session"] == "sess-B"
    # Every response (including 401 and 500 errors) was closed back to the pool.
    assert r1.closed and r2.closed and r3.closed and r4.closed

    # close() closes and resets the session; next call lazily creates a new one.
    close_spy = MagicMock(wraps=first_session.close)
    monkeypatch.setattr(first_session, "close", close_spy)
    adapter.close()
    assert close_spy.call_count == 1
    assert adapter._session is None


def test_opencode_astream_reuses_async_client_and_recreates_on_loop_change_or_aclose(monkeypatch):
    import asyncio

    import httpx

    from app.core import llm_router as router_module
    from app.core.llm_router import OpenCodeAdapter

    created_clients: list[dict] = []

    class _FakeResp:
        status_code = 200

        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

        async def aiter_lines(self):
            yield _sse_chunk("tok")
            yield "data: [DONE]"

    class _FakeAsyncClient:
        def __init__(self, **kwargs):
            self.kwargs = kwargs
            self.is_closed = False
            self.stream_calls: list[dict] = []
            self.aclose_calls = 0
            created_clients.append({"client": self, "kwargs": kwargs})

        def stream(self, method, url, **kwargs):
            self.stream_calls.append({"method": method, "url": url, "kwargs": kwargs})
            return _FakeResp()

        async def aclose(self):
            self.aclose_calls += 1
            self.is_closed = True

    monkeypatch.setattr(router_module.httpx, "AsyncClient", _FakeAsyncClient)

    adapter = OpenCodeAdapter()

    async def run_two_calls_and_close():
        out1 = "".join(
            [c async for c in adapter.astream([{"role": "user", "content": "a"}], "m", 0.1, 32, 15)]
        )
        out2 = "".join(
            [c async for c in adapter.astream([{"role": "user", "content": "b"}], "m", 0.1, 32, 25)]
        )
        assert out1 == "tok" and out2 == "tok"
        assert len(created_clients) == 1
        c1 = created_clients[0]["client"]
        assert isinstance(created_clients[0]["kwargs"]["limits"], httpx.Limits)
        assert len(c1.stream_calls) == 2
        assert c1.stream_calls[0]["kwargs"]["timeout"] == httpx.Timeout(
            connect=5.0, read=15.0, write=15.0, pool=5.0
        )
        assert c1.stream_calls[1]["kwargs"]["timeout"] == httpx.Timeout(
            connect=5.0, read=25.0, write=25.0, pool=5.0
        )

        # aclose() closes and resets the client; next call in the same loop creates a fresh one.
        await adapter.aclose()
        assert c1.aclose_calls == 1
        assert c1.is_closed is True
        assert adapter._async_client is None

        out3 = "".join(
            [c async for c in adapter.astream([{"role": "user", "content": "c"}], "m", 0.1, 32, 10)]
        )
        assert out3 == "tok"
        assert len(created_clients) == 2
        return created_clients[1]["client"]

    second_client = asyncio.run(run_two_calls_and_close())

    # Starting a brand-new event loop must recreate the async client rather than
    # reusing one bound to the previous (now closed) loop.
    async def run_in_new_loop():
        out4 = "".join(
            [c async for c in adapter.astream([{"role": "user", "content": "d"}], "m", 0.1, 32, 10)]
        )
        assert out4 == "tok"
        assert len(created_clients) == 3
        assert created_clients[2]["client"] is not second_client
        await adapter.aclose()
        assert created_clients[2]["client"].aclose_calls == 1

    asyncio.run(run_in_new_loop())


def test_groq_adapter_reuses_client_rebuilds_on_key_change_and_closes(monkeypatch):
    from app.core import llm_router as router_module
    from app.core.llm_router import GroqAdapter

    created_clients: list[MagicMock] = []

    def fake_groq(api_key):
        client = MagicMock()
        client.api_key = api_key
        client.audio.transcriptions.create.return_value = MagicMock(text=f"ok:{api_key}")
        created_clients.append(client)
        return client

    monkeypatch.setattr(router_module, "Groq", fake_groq)
    monkeypatch.setattr(settings, "GROQ_API_KEY", "gsk_key_1")

    adapter = GroqAdapter()
    assert adapter.transcribe(b"a", "a.webm", "whisper") == "ok:gsk_key_1"
    assert adapter.transcribe(b"b", "b.webm", "whisper") == "ok:gsk_key_1"
    assert len(created_clients) == 1
    assert created_clients[0].audio.transcriptions.create.call_count == 2
    assert created_clients[0].close.call_count == 0

    # Changing GROQ_API_KEY rebuilds the client and closes the replaced one.
    monkeypatch.setattr(settings, "GROQ_API_KEY", "gsk_key_2")
    assert adapter.transcribe(b"c", "c.webm", "whisper") == "ok:gsk_key_2"
    assert len(created_clients) == 2
    assert created_clients[0].close.call_count == 1
    assert created_clients[1].close.call_count == 0

    adapter.close()
    assert created_clients[1].close.call_count == 1
    assert adapter._client is None


def test_lifespan_shutdown_calls_llm_router_aclose(monkeypatch):
    from fastapi.testclient import TestClient

    from app.main import app

    closed = {"count": 0}

    async def spy_aclose():
        closed["count"] += 1

    monkeypatch.setattr(settings, "DB_BACKEND", "sqlite")
    monkeypatch.setattr(llm_router, "aclose", spy_aclose)

    with TestClient(app) as client:
        resp = client.get("/health")
        assert resp.status_code == 200

    assert closed["count"] == 1
