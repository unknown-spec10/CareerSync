"""The offline catalog's GraphQL client: pagination, validation and the abuse cap.

Every HTTP call is mocked. The live endpoint is only used by the manual refresh
script, never by pytest and never by a learning-path request.
"""

from __future__ import annotations

import re
import sys
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest
import requests

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.config import settings  # noqa: E402
from app.core import leetcode_client as client  # noqa: E402
from app.core.leetcode_client import (  # noqa: E402
    LeetCodeClientError,
    LeetCodePageLimitExceeded,
    LeetCodeResponseError,
    fetch_problem_list,
)


class _Response:
    def __init__(
        self,
        payload: dict[str, Any] | None = None,
        status_code: int = 200,
        invalid_json: bool = False,
    ) -> None:
        self.status_code = status_code
        self._payload = payload
        self._invalid_json = invalid_json

    def json(self) -> dict[str, Any]:
        if self._invalid_json:
            raise ValueError("not json")
        return self._payload


class _Session:
    """Minimal requests.Session stand-in that records each POST."""

    def __init__(self, responder: Callable[[int, dict[str, Any]], _Response]) -> None:
        self.responder = responder
        self.calls: list[dict[str, Any]] = []
        self.closed = False

    def post(self, url: str, json: dict[str, Any], headers: dict[str, str], timeout: float):
        self.calls.append(
            {
                "url": url,
                "json": json,
                "headers": headers,
                "timeout": timeout,
            }
        )
        return self.responder(len(self.calls), json)

    def close(self) -> None:
        self.closed = True


def _page(
    questions: list[dict[str, Any]],
    *,
    total: int,
    has_more: bool,
) -> dict[str, Any]:
    return {
        "data": {
            "problemsetQuestionListV2": {
                "totalLength": total,
                "hasMore": has_more,
                "questions": questions,
            },
        },
    }


def _question(slug: str, title: str, difficulty: str = "EASY") -> dict[str, Any]:
    return {
        "title": title,
        "titleSlug": slug,
        "difficulty": difficulty,
        "paidOnly": False,
        "topicTags": [{"name": "Array", "slug": "array"}],
    }


def _skips(session: _Session) -> list[int]:
    return [
        int(re.search(r"skip: (\d+)", call["json"]["query"]).group(1)) for call in session.calls
    ]


def test_pagination_follows_has_more_until_the_last_page():
    pages = [
        _page([_question("one", "One"), _question("two", "Two")], total=3, has_more=True),
        _page([_question("three", "Three")], total=3, has_more=False),
    ]
    session = _Session(lambda call, _body: _Response(pages[call - 1]))

    problems = fetch_problem_list(
        page_size=2,
        max_pages=10,
        page_delay=0,
        session_factory=lambda: session,
    )

    assert [p["titleSlug"] for p in problems] == ["one", "two", "three"]
    assert _skips(session) == [0, 2]
    assert all("limit: 2" in call["json"]["query"] for call in session.calls)
    assert all("searchKeyword" not in call["json"]["query"] for call in session.calls)
    assert session.calls[0]["headers"]["User-Agent"] == settings.LEETCODE_USER_AGENT
    assert session.calls[0]["timeout"] == settings.LEETCODE_REQUEST_TIMEOUT
    assert session.calls[0]["url"] == settings.LEETCODE_GRAPHQL_URL
    assert session.closed is True


def test_duplicate_slugs_across_pages_are_ignored():
    pages = [
        _page([_question("one", "One")], total=3, has_more=True),
        _page([_question("one", "One again"), _question("two", "Two")], total=3, has_more=False),
    ]
    session = _Session(lambda call, _body: _Response(pages[call - 1]))

    problems = fetch_problem_list(
        page_size=1,
        max_pages=10,
        page_delay=0,
        session_factory=lambda: session,
    )

    assert [p["titleSlug"] for p in problems] == ["one", "two"]


def test_polite_delay_is_applied_between_pages(monkeypatch):
    pages = [
        _page([_question("one", "One")], total=2, has_more=True),
        _page([_question("two", "Two")], total=2, has_more=False),
    ]
    session = _Session(lambda call, _body: _Response(pages[call - 1]))
    sleeps: list[float] = []
    monkeypatch.setattr(client.time, "sleep", sleeps.append)

    fetch_problem_list(
        page_size=1,
        max_pages=10,
        page_delay=0.2,
        session_factory=lambda: session,
    )

    assert sleeps == [0.2]


@pytest.mark.parametrize(
    "payload",
    [
        {"errors": [{"message": "no such field"}]},
        {"data": {}},
        {
            "data": {
                "problemsetQuestionListV2": {
                    "totalLength": "many",
                    "hasMore": False,
                    "questions": [],
                }
            }
        },
        {
            "data": {
                "problemsetQuestionListV2": {"totalLength": 1, "hasMore": "false", "questions": []}
            }
        },
        {
            "data": {
                "problemsetQuestionListV2": {"totalLength": 1, "hasMore": True, "questions": {}}
            }
        },
        _page([{"titleSlug": "", "title": "No slug"}], total=1, has_more=False),
        _page([dict(_question("x", "X"), difficulty="IMPOSSIBLE")], total=1, has_more=False),
        _page([dict(_question("x", "X"), paidOnly="yes")], total=1, has_more=False),
        _page([dict(_question("x", "X"), topicTags="not-a-list")], total=1, has_more=False),
    ],
)
def test_malformed_responses_raise_a_clear_error(payload):
    session = _Session(lambda _call, _body: _Response(payload))

    with pytest.raises(LeetCodeResponseError, match=r"page 1"):
        fetch_problem_list(page_size=1, max_pages=3, page_delay=0, session_factory=lambda: session)


def test_http_and_invalid_json_failures_are_distinct():
    http_session = _Session(lambda _call, _body: _Response(status_code=503))
    with pytest.raises(LeetCodeClientError, match="HTTP 503"):
        fetch_problem_list(
            page_size=1, max_pages=3, page_delay=0, session_factory=lambda: http_session
        )

    json_session = _Session(lambda _call, _body: _Response(invalid_json=True))
    with pytest.raises(LeetCodeResponseError, match="non-JSON"):
        fetch_problem_list(
            page_size=1, max_pages=3, page_delay=0, session_factory=lambda: json_session
        )


def test_transport_errors_do_not_leak_request_details():
    secret = "super-secret-url-token"

    def _raise(_call: int, _body: dict[str, Any]) -> _Response:
        raise requests.Timeout(f"connect to https://x/{secret} timed out")

    session = _Session(_raise)
    with pytest.raises(LeetCodeClientError) as excinfo:
        fetch_problem_list(page_size=1, max_pages=3, page_delay=0, session_factory=lambda: session)

    assert secret not in str(excinfo.value)
    assert "Timeout" in str(excinfo.value)


def test_a_broken_has_more_loop_stops_at_the_hard_cap():
    session = _Session(
        lambda call, _body: _Response(
            _page(
                [_question(f"q{call}", f"Q{call}")],
                total=10_000,
                has_more=True,
            )
        ),
    )

    with pytest.raises(LeetCodePageLimitExceeded, match="3-page"):
        fetch_problem_list(page_size=1, max_pages=3, page_delay=0, session_factory=lambda: session)

    assert len(session.calls) == 3
    assert session.closed is True


def test_invalid_pagination_arguments_are_rejected():
    with pytest.raises(ValueError):
        fetch_problem_list(page_size=101, page_delay=0)
    with pytest.raises(ValueError):
        fetch_problem_list(max_pages=0, page_delay=0)
