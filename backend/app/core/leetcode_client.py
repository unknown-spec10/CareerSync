"""Read-only LeetCode GraphQL client for the offline catalog refresh.

This module is deliberately *not* imported by the learning-path request path: only
``scripts/refresh_leetcode_catalog.py`` calls it. It uses the public
``problemsetQuestionListV2`` field, which needs no authentication. The
``searchKeyword`` argument is never used — it requires a signed-in session and answers
"Please Register or Sign in" for anonymous callers.

Everything tunable comes from :mod:`app.config` (endpoint, timeout, user agent). No
credential is read, stored or logged: failures report only a status code, an exception
type and the page number, never a URL, request body or response body.
"""

from __future__ import annotations

import logging
import time
from typing import Any, Callable, Dict, List, Optional

import requests

from ..config import settings

logger = logging.getLogger(__name__)

# The API rejects limit > 100. Keep one page small, then paginate with skip.
PAGE_SIZE = 100
# ~4,100 problems live, so 100 pages (10,000 problems) is a generous cap that still
# stops a broken ``hasMore`` response from hammering the endpoint forever.
MAX_PAGES = 100
PAGE_DELAY_SECONDS = 0.25

_QUERY_TEMPLATE = (
    "query {{ problemsetQuestionListV2(limit: {limit}, skip: {skip}) {{ "
    "totalLength hasMore questions {{ title titleSlug difficulty paidOnly "
    "topicTags {{ name slug }} }} }} }}"
)

_KNOWN_DIFFICULTIES = frozenset(
    {
        "EASY",
        "MEDIUM",
        "HARD",
        "Easy",
        "Medium",
        "Hard",
    }
)


class LeetCodeClientError(RuntimeError):
    """Base class for a failed catalog fetch (no response detail is logged)."""


class LeetCodeResponseError(LeetCodeClientError):
    """The endpoint answered, but with a malformed or GraphQL-error payload."""


class LeetCodePageLimitExceeded(LeetCodeClientError):
    """Pagination did not terminate within the configured hard page cap."""


def _query_for(skip: int, limit: int) -> str:
    """Build the probed query with validated integer arguments."""
    if (
        isinstance(skip, bool)
        or not isinstance(skip, int)
        or skip < 0
        or isinstance(limit, bool)
        or not isinstance(limit, int)
        or not 0 < limit <= 100
    ):
        raise ValueError(f"invalid pagination arguments: skip={skip!r}, limit={limit!r}")
    return _QUERY_TEMPLATE.format(limit=limit, skip=skip)


def _request_page(
    session: Any,
    url: str,
    query: str,
    timeout: float,
    headers: Dict[str, str],
    page: int,
) -> Dict[str, Any]:
    """POST one page and validate its envelope, without logging request/response data."""
    try:
        response = session.post(url, json={"query": query}, headers=headers, timeout=timeout)
    except Exception as exc:
        # str(exc) can echo the URL or headers; only the exception type is safe to report.
        raise LeetCodeClientError(
            f"LeetCode page {page} request failed ({type(exc).__name__})"
        ) from exc

    status = getattr(response, "status_code", None)
    if status != 200:
        raise LeetCodeClientError(f"LeetCode page {page} returned HTTP {status}")

    try:
        payload = response.json()
    except (ValueError, TypeError) as exc:
        raise LeetCodeResponseError(f"LeetCode page {page} returned non-JSON data") from exc
    if not isinstance(payload, dict):
        raise LeetCodeResponseError(f"LeetCode page {page} returned a non-object JSON payload")

    errors = payload.get("errors")
    if errors:
        count = len(errors) if isinstance(errors, (list, tuple)) else 1
        raise LeetCodeResponseError(f"LeetCode page {page} returned {count} GraphQL error(s)")

    data = payload.get("data")
    if not isinstance(data, dict) or not isinstance(data.get("problemsetQuestionListV2"), dict):
        raise LeetCodeResponseError(f"LeetCode page {page} has no problemsetQuestionListV2 object")
    return data["problemsetQuestionListV2"]


def _validate_question(raw: Any, page: int) -> Dict[str, Any]:
    """Normalise one question row; raise on a malformed row rather than dropping it silently."""
    if not isinstance(raw, dict):
        raise LeetCodeResponseError(f"LeetCode page {page} contains a non-object question")

    slug, title = raw.get("titleSlug"), raw.get("title")
    if not isinstance(slug, str) or not slug.strip():
        raise LeetCodeResponseError(f"LeetCode page {page} contains a question without a slug")
    if not isinstance(title, str) or not title.strip():
        raise LeetCodeResponseError(
            f"LeetCode page {page} contains a question without a title ({slug})"
        )
    if raw.get("difficulty") not in _KNOWN_DIFFICULTIES:
        raise LeetCodeResponseError(
            f"LeetCode page {page} contains an unknown difficulty for {slug}"
        )
    if not isinstance(raw.get("paidOnly"), bool):
        raise LeetCodeResponseError(
            f"LeetCode page {page} contains a non-boolean paidOnly for {slug}"
        )

    raw_tags = raw.get("topicTags")
    if raw_tags is None:
        raw_tags = []
    if not isinstance(raw_tags, list):
        raise LeetCodeResponseError(f"LeetCode page {page} contains non-list topicTags for {slug}")
    tags: List[Dict[str, str]] = []
    for tag in raw_tags:
        if not isinstance(tag, dict):
            raise LeetCodeResponseError(
                f"LeetCode page {page} contains a malformed topic tag for {slug}"
            )
        name, tag_slug = tag.get("name"), tag.get("slug")
        if (name is not None and not isinstance(name, str)) or (
            tag_slug is not None and not isinstance(tag_slug, str)
        ):
            raise LeetCodeResponseError(
                f"LeetCode page {page} contains a malformed topic tag for {slug}"
            )
        tags.append({"name": name or "", "slug": tag_slug or ""})

    return {
        "title": title,
        "titleSlug": slug,
        "difficulty": raw["difficulty"],
        "paidOnly": raw["paidOnly"],
        "topicTags": tags,
    }


def fetch_problem_list(
    *,
    url: Optional[str] = None,
    timeout: Optional[float] = None,
    user_agent: Optional[str] = None,
    page_size: int = PAGE_SIZE,
    max_pages: int = MAX_PAGES,
    page_delay: Optional[float] = None,
    session_factory: Optional[Callable[[], Any]] = None,
) -> List[Dict[str, Any]]:
    """Fetch every page of the public problem list.

    Pagination follows ``hasMore`` (and stops at ``totalLength``) with a small polite
    delay between pages and a hard ``max_pages`` cap. Duplicate slugs are ignored so a
    shifting list cannot yield the same problem twice.

    Raises :class:`LeetCodeClientError` subclasses on transport, HTTP, GraphQL or
    validation failures; nothing here catches and degrades to a partial catalog.
    """
    endpoint = url or settings.LEETCODE_GRAPHQL_URL
    effective_timeout = settings.LEETCODE_REQUEST_TIMEOUT if timeout is None else timeout
    effective_agent = settings.LEETCODE_USER_AGENT if user_agent is None else user_agent
    delay = PAGE_DELAY_SECONDS if page_delay is None else page_delay
    if max_pages < 1:
        raise ValueError("max_pages must be at least 1")

    headers = {
        "User-Agent": effective_agent,
        "Content-Type": "application/json",
        "Accept": "application/json",
    }
    factory: Callable[[], Any] = session_factory or requests.Session
    session = factory()

    total: Optional[int] = None
    problems: List[Dict[str, Any]] = []
    seen: set[str] = set()
    skip = 0
    try:
        for page in range(1, max_pages + 1):
            if page > 1 and delay and delay > 0:
                time.sleep(delay)

            envelope = _request_page(
                session,
                endpoint,
                _query_for(skip, page_size),
                effective_timeout,
                headers,
                page,
            )

            if total is None:
                total = envelope.get("totalLength")
                if isinstance(total, bool) or not isinstance(total, int) or total < 0:
                    raise LeetCodeResponseError(f"LeetCode page {page} has an invalid totalLength")
            has_more = envelope.get("hasMore")
            if not isinstance(has_more, bool):
                raise LeetCodeResponseError(f"LeetCode page {page} has a non-boolean hasMore")
            questions = envelope.get("questions")
            if not isinstance(questions, list):
                raise LeetCodeResponseError(f"LeetCode page {page} has a non-list questions field")

            added = 0
            for raw in questions:
                problem = _validate_question(raw, page)
                if problem["titleSlug"] in seen:
                    continue
                seen.add(problem["titleSlug"])
                problems.append(problem)
                added += 1

            logger.info(
                "LeetCode catalog page %d: %d question(s), %d collected so far",
                page,
                len(questions),
                len(problems),
            )
            if not has_more or len(problems) >= total:
                return problems
            if added == 0:
                raise LeetCodeResponseError(f"LeetCode page {page} did not advance the cursor")
            skip += len(questions)

        raise LeetCodePageLimitExceeded(
            f"LeetCode pagination exceeded the {max_pages}-page safety cap"
        )
    finally:
        close = getattr(session, "close", None)
        if callable(close):
            close()
