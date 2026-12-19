"""Unit tests for the shared stateless LLM JSON parser in ``app.core.llm_json``."""

import pytest

from app.core.llm_json import clean_json_text, parse_json_object, parse_json_payload

# ---------------------------------------------------------------------------
# clean_json_text
# ---------------------------------------------------------------------------


def test_clean_json_text_plain_and_whitespace():
    assert clean_json_text('{"key": "value"}') == '{"key": "value"}'
    assert clean_json_text('  \n {"key": "value"} \n ') == '{"key": "value"}'


def test_clean_json_text_strips_fences_case_insensitively():
    assert clean_json_text('```json\n{"a": 1}\n```') == '{"a": 1}'
    assert clean_json_text('```JSON\n{"a": 1}\n```') == '{"a": 1}'
    assert clean_json_text('```\n{"a": 1}\n```') == '{"a": 1}'
    assert clean_json_text("Preamble ```json\n[1, 2]\n``` trailing") == "[1, 2]"


def test_clean_json_text_empty_and_falsy():
    assert clean_json_text("") == ""
    assert clean_json_text("   \n\t  ") == ""


# ---------------------------------------------------------------------------
# parse_json_payload
# ---------------------------------------------------------------------------


def test_parse_json_payload_objects_arrays_and_primitives():
    assert parse_json_payload('{"a": 1}') == {"a": 1}
    assert parse_json_payload('[1, 2, {"b": true}]') == [1, 2, {"b": True}]
    assert parse_json_payload('"hello {world}"') == "hello {world}"
    assert parse_json_payload("42") == 42


def test_parse_json_payload_fenced_and_prose_wrapped():
    assert parse_json_payload('```json\n{"a": 1}\n```') == {"a": 1}
    assert parse_json_payload('Here you go: ```json\n{"a": 1}\n```\nDone.') == {"a": 1}
    assert parse_json_payload('Intro text\n[{"skill": "Python"}]\nHope this helps!') == [
        {"skill": "Python"}
    ]
    assert parse_json_payload('Result: {"nested": [1, 2]} thanks.') == {"nested": [1, 2]}


def test_parse_json_payload_rejects_empty_and_truncated():
    with pytest.raises(ValueError, match="empty provider reply"):
        parse_json_payload("")
    with pytest.raises(ValueError, match="empty provider reply"):
        parse_json_payload("   \n  ")
    with pytest.raises(ValueError):
        parse_json_payload('{"a": 1')
    with pytest.raises(ValueError):
        parse_json_payload('```json\n{"a": 1')
    with pytest.raises(ValueError):
        parse_json_payload("not json at all")


# ---------------------------------------------------------------------------
# parse_json_object
# ---------------------------------------------------------------------------


def test_parse_json_object_plain_fenced_and_prose_wrapped():
    assert parse_json_object('{"a": 1}') == {"a": 1}
    assert parse_json_object("{}") == {}
    assert parse_json_object('```json\n{"a": 1}\n```') == {"a": 1}
    assert parse_json_object('```\n{"a": 1}\n```') == {"a": 1}
    assert parse_json_object('Here you go: ```json\n{"a": 1}\n```\nDone.') == {"a": 1}
    assert parse_json_object('Here you go: {"a": 1} hope that helps') == {"a": 1}


@pytest.mark.parametrize(
    "raw",
    [
        "[1, 2, 3]",
        '[{"a": 1}]',
        '"just a string"',
        "123",
        "true",
        "null",
        "",
        "   ",
        '{"a": 1',
        '```json\n{"a": 1',
        "no braces here",
        "Here is an array: [1, 2, 3]",
    ],
)
def test_parse_json_object_rejects_non_dict_empty_and_truncated(raw):
    with pytest.raises(ValueError, match="^LLM returned invalid JSON:"):
        parse_json_object(raw)
