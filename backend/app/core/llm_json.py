"""Stateless JSON extraction and cleaning for LLM provider replies.

Providers frequently wrap JSON output in markdown code fences or surrounding
prose despite prompt instructions. This module centralises fence stripping and
outermost-span extraction with no dependencies on ``LLMRouter``, settings, or
provider adapters.
"""

import json
import re
from typing import Any

_FENCE_RE = re.compile(r"```(?:json)?\s*(.*?)\s*```", re.DOTALL | re.IGNORECASE)


def clean_json_text(text: str) -> str:
    """Strip markdown code fences and return the trimmed payload string."""
    if not text:
        return ""
    stripped = text.strip()
    match = _FENCE_RE.search(stripped)
    if match:
        return match.group(1).strip()
    return stripped


def parse_json_payload(content: str) -> Any:
    """Parse any JSON value from a model reply, tolerating fences and prose.

    Strips markdown fences, then tries ``json.loads`` directly. On failure,
    falls back to the outermost ``{``/``[`` .. ``}``/``]`` span so preamble or
    trailing text does not break parsing. Raises ``ValueError`` (including
    ``json.JSONDecodeError``) on empty, malformed, or truncated output.
    """
    raw = clean_json_text(content or "").strip()
    if not raw:
        raise ValueError("empty provider reply")
    try:
        return json.loads(raw)
    except (json.JSONDecodeError, ValueError):
        starts = [pos for pos in (raw.find("{"), raw.find("[")) if pos >= 0]
        if starts:
            start = min(starts)
            end = max(raw.rfind("}"), raw.rfind("]"))
            if end >= start:
                return json.loads(raw[start : end + 1])
        raise


def parse_json_object(content: str) -> dict[str, Any]:
    """Parse a JSON object (dict) from a model reply, defensively.

    Strips markdown code fences, then falls back to the outermost ``{...}``
    span if stray prose wraps the payload. Raises ``ValueError`` with the
    ``"LLM returned invalid JSON:"`` prefix on any failure, including valid
    JSON that is not an object (e.g. an array or primitive).
    """
    text = clean_json_text(content or "")
    try:
        parsed: Any = json.loads(text)
    except (json.JSONDecodeError, ValueError):
        start, end = text.find("{"), text.rfind("}")
        if start == -1 or end <= start:
            raise ValueError(f"LLM returned invalid JSON: {text[:200]}") from None
        try:
            parsed = json.loads(text[start : end + 1])
        except (json.JSONDecodeError, ValueError):
            raise ValueError(f"LLM returned invalid JSON: {text[:200]}") from None
    if not isinstance(parsed, dict):
        raise ValueError(f"LLM returned invalid JSON: {text[:200]}")
    return parsed
