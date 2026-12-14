"""Refresh the bundled LeetCode catalog used by learning paths (OFFLINE script).

The app never calls leetcode.com: ``app/learning/discovery.py`` reads
``app/learning/leetcode_catalog.json`` from disk. This script is the only place that
talks to the public GraphQL endpoint, so a slow or rate-limited response can never
delay a paid learning-path request.

LeetCode has no formal published API docs and introspection is disabled. The query
below uses ``problemsetQuestionListV2``, which is public and needs no authentication;
``searchKeyword`` is deliberately not used because it requires sign-in. Unlike the old
``/api/problems/algorithms/`` endpoint, this field returns ``topicTags`` per problem,
so ``tags`` no longer have to be curated by a merge.

Run from ``backend/``::

    python scripts/refresh_leetcode_catalog.py            # fetch and atomically rewrite
    python scripts/refresh_leetcode_catalog.py --dry-run  # report counts, write nothing

Exit codes: 0 on success (including dry run), 1 on a fetch/validation/write failure.
"""

from __future__ import annotations

import argparse
import datetime
import json
import os
import sys
import tempfile
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

BACKEND_ROOT = Path(__file__).resolve().parents[1]
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

from app.config import settings  # noqa: E402
from app.core.leetcode_client import (  # noqa: E402
    MAX_PAGES,
    PAGE_DELAY_SECONDS,
    PAGE_SIZE,
    LeetCodeClientError,
    fetch_problem_list,
)

CATALOG_PATH = BACKEND_ROOT / "app" / "learning" / "leetcode_catalog.json"

_DIFFICULTY_NAMES = {"EASY": "Easy", "MEDIUM": "Medium", "HARD": "Hard"}
_DIFFICULTY_ORDER = {"Easy": 0, "Medium": 1, "Hard": 2}


def _load_existing() -> Dict[str, Any]:
    try:
        payload = json.loads(CATALOG_PATH.read_text(encoding="utf-8"))
        return payload if isinstance(payload, dict) else {}
    except FileNotFoundError:
        return {}
    except Exception as exc:
        print(f"warning: could not read {CATALOG_PATH}: {exc}", file=sys.stderr)
        return {}


def _warn_if_stale(existing: Dict[str, Any]) -> None:
    """Advisory only: a stale bundled file is a reason to refresh, not a runtime gate."""
    retrieved = existing.get("retrieved")
    if not isinstance(retrieved, str):
        return
    try:
        age_days = (datetime.date.today() - datetime.date.fromisoformat(retrieved)).days
    except ValueError:
        return
    if age_days > settings.LEETCODE_CATALOG_TTL_DAYS:
        print(
            f"note: bundled catalog is {age_days} day(s) old "
            f"(TTL {settings.LEETCODE_CATALOG_TTL_DAYS}); refreshing",
            file=sys.stderr,
        )


def _shape_tags(raw_tags: List[Dict[str, str]]) -> List[str]:
    """Lower-case tag names and slugs (hyphens -> spaces) for the discovery matcher."""
    tags: List[str] = []
    seen: set[str] = set()
    for tag in raw_tags:
        for value in (tag.get("slug"), tag.get("name")):
            if not isinstance(value, str):
                continue
            normalised = " ".join(value.strip().lower().replace("-", " ").split())
            if normalised and normalised not in seen:
                seen.add(normalised)
                tags.append(normalised)
    return tags


def _shape(raw: Dict[str, Any]) -> Tuple[Optional[Dict[str, Any]], Optional[str]]:
    """Map one GraphQL question to the catalog payload shape, or say why it was skipped."""
    difficulty = _DIFFICULTY_NAMES.get(str(raw.get("difficulty") or "").upper())
    if not difficulty:
        return None, "unknown difficulty"
    title, slug = raw.get("title"), raw.get("titleSlug")
    if not title or not slug:
        return None, "missing title/slug"
    return {
        "title": title,
        "slug": slug,
        "difficulty": difficulty,
        "paid_only": bool(raw.get("paidOnly")),
        "tags": _shape_tags(raw.get("topicTags") or []),
    }, None


def _atomic_write(payload: Dict[str, Any]) -> None:
    """Write a sibling temp file then replace, so a failed run cannot truncate the catalog."""
    CATALOG_PATH.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(
        prefix=".leetcode_catalog-",
        suffix=".json",
        dir=str(CATALOG_PATH.parent),
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, indent=2, ensure_ascii=False)
            handle.write("\n")
        os.replace(temporary, CATALOG_PATH)
    except BaseException:
        try:
            os.unlink(temporary)
        except OSError:
            pass
        raise


def refresh(
    *,
    dry_run: bool = False,
    page_size: int = PAGE_SIZE,
    max_pages: int = MAX_PAGES,
    page_delay: Optional[float] = None,
    timeout: Optional[float] = None,
) -> int:
    _warn_if_stale(_load_existing())
    try:
        raw_problems = fetch_problem_list(
            page_size=page_size,
            max_pages=max_pages,
            page_delay=PAGE_DELAY_SECONDS if page_delay is None else page_delay,
            timeout=timeout,
        )
    except (LeetCodeClientError, ValueError) as exc:
        print(f"error: refresh failed: {exc}", file=sys.stderr)
        return 1

    problems: List[Dict[str, Any]] = []
    paid_only = 0
    skipped = 0
    for raw in raw_problems:
        problem, reason = _shape(raw)
        if problem is None:
            skipped += 1
            continue
        if problem["paid_only"]:
            paid_only += 1
        problems.append(problem)

    if not problems:
        print(
            "error: the live API returned no usable problems; catalog left untouched",
            file=sys.stderr,
        )
        return 1

    problems.sort(key=lambda p: (_DIFFICULTY_ORDER[p["difficulty"]], p["slug"]))
    payload = {
        "source": settings.LEETCODE_GRAPHQL_URL,
        "retrieved": datetime.date.today().isoformat(),
        "note": (
            "Bundled from the public problemsetQuestionListV2 GraphQL field so a "
            "learning-path request never blocks on leetcode.com. Refresh with "
            "backend/scripts/refresh_leetcode_catalog.py when the problem set changes. "
            "`tags` come from topicTags name/slug, not from hand curation."
        ),
        "problems": problems,
    }

    print(
        f"fetched {len(raw_problems)} problem(s): {len(problems)} kept "
        f"({paid_only} paid-only), {skipped} skipped"
    )
    if dry_run:
        print("dry run: not writing")
        return 0

    try:
        _atomic_write(payload)
    except Exception as exc:
        print(f"error: could not write {CATALOG_PATH}: {exc}", file=sys.stderr)
        return 1
    print(f"wrote {len(problems)} problem(s) to {CATALOG_PATH}")
    return 0


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dry-run", action="store_true", help="report counts, write nothing")
    parser.add_argument(
        "--page-size", type=int, default=PAGE_SIZE, help="problems per page (max 100)"
    )
    parser.add_argument("--max-pages", type=int, default=MAX_PAGES, help="hard pagination cap")
    parser.add_argument("--page-delay", type=float, default=None, help="seconds between pages")
    parser.add_argument("--timeout", type=float, default=None, help="HTTP timeout in seconds")
    args = parser.parse_args(argv)
    try:
        return refresh(
            dry_run=args.dry_run,
            page_size=args.page_size,
            max_pages=args.max_pages,
            page_delay=args.page_delay,
            timeout=args.timeout,
        )
    except Exception as exc:
        print(f"error: refresh failed: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
