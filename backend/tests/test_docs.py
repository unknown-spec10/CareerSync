"""Documentation drift guard.

The wiki under ``docs/`` is only useful while it describes the code. These tests fail when
it stops doing so, which is the only thing that keeps a documentation set from rotting a
second time:

* a document references a repository path that no longer exists,
* an internal link points at a page that was moved or deleted,
* ``docs/reference/api.md`` disagrees with the router decorators,
* a page exists under ``docs/`` but is not reachable from ``docs/README.md``,
* a retired identifier (an old package path, a dropped migration tool) comes back.

The checks live in ``backend/scripts/docs_guard.py`` so the same logic can regenerate the
API reference from the command line. This module only calls them.

Run standalone::

    cd backend && pytest tests/test_docs.py -q
"""
from __future__ import annotations

import importlib.util
import sys
from pathlib import Path
from typing import List, Tuple

import pytest

BACKEND_ROOT = Path(__file__).resolve().parents[1]
GUARD_PATH = BACKEND_ROOT / "scripts" / "docs_guard.py"


def _load_guard():
    """Import ``scripts/docs_guard.py`` without depending on pytest's sys.path."""
    if not GUARD_PATH.exists():
        pytest.fail(f"documentation guard is missing: {GUARD_PATH}")
    spec = importlib.util.spec_from_file_location("docs_guard_under_test", GUARD_PATH)
    assert spec and spec.loader, "cannot load the documentation guard"
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


guard = _load_guard()


def test_no_broken_documentation_references() -> None:
    """Every repo path and relative link in the docs must resolve."""
    problems = [p for p in guard.check() if p.level == "error"]
    assert not problems, "documentation references are broken:\n" + "\n".join(
        str(p) for p in problems
    )


def test_api_reference_matches_the_routers() -> None:
    """`docs/reference/api.md` is generated; it must match what the routers declare."""
    assert not guard._check_api_reference(), (
        "docs/reference/api.md is out of date with the routers. "
        "Regenerate it: cd backend && python scripts/docs_guard.py --write"
    )


def test_every_page_is_linked_from_the_wiki_index() -> None:
    """A page nothing links to is a page nobody reads."""
    assert not guard._check_wiki_index()


def test_guard_actually_detects_drift() -> None:
    """Non-vacuous self-test: a fabricated reference must be rejected."""
    assert guard._candidate_paths("backend/app/this_module_does_not_exist.py")
    assert not any(
        p.exists() for p in guard._candidate_paths("backend/app/this_module_does_not_exist.py")
    )
    # A real one passes, so the check is not rejecting everything.
    real = guard._candidate_paths("backend/app/main.py")
    assert real and any(p.exists() for p in real)
    # Routes are really collected: the interview surface is the largest one here.
    paths = {r.path for r in guard.collect_routes()}
    assert "/api/live-interview/sessions" in paths
    assert len(paths) > 50


# --------------------------------------------------------------------------------------
# The real checker against a throwaway tree.
#
# The tests above call the individual helpers. These build a repository-shaped tree under
# ``tmp_path`` and call :func:`check`, so replacing ``check`` (or either collector it
# calls) with a no-op fails here instead of leaving the suite green.


def _write(path: Path, text: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return path


def _fake_repo(root: Path) -> Tuple[Path, Path]:
    """Create ``root/backend/app/main.py`` plus an empty ``root/docs``; return docs/page."""
    _write(root / "backend" / "app" / "main.py", "app = None\n")
    docs = root / "docs"
    return docs, docs / "guide" / "setup.md"


def _errors(problems: List[guard.Problem]) -> List[guard.Problem]:
    return [p for p in problems if p.level == "error"]


def test_check_reports_fabricated_documentation_drift(tmp_path: Path) -> None:
    """``check`` must report each fabricated fault with its file and offending token."""
    docs, page = _fake_repo(tmp_path)
    _write(docs / "README.md", "# Wiki index\n\n- [Setup](guide/setup.md)\n")
    _write(
        page,
        "# Setup\n"
        "\n"
        "A missing module is named in backticks: `backend/app/p1_22_missing_module.py`.\n"
        "A bare path is not a reference: backend/app/p1_22_bare_module.py\n"
        "The same path becomes a reference when backticked: "
        "`backend/app/p1_22_bare_module.py`.\n"
        "A dead relative link: [moved](no_such_page.md).\n"
        "A real module resolves: `backend/app/main.py`.\n",
    )
    orphan = _write(docs / "orphan.md", "# Orphan\n")

    problems = guard.check(docs_root=docs, repo_root=tmp_path, check_api=False)
    errors = _errors(problems)
    assert not [p for p in problems if p.level != "error"]
    on_page = [p for p in errors if p.where == page]

    def messages(fragment: str) -> List[guard.Problem]:
        return [p for p in on_page if fragment in p.message]

    assert messages("p1_22_missing_module.py"), (
        "check() did not report the fabricated backticked path:\n"
        + "\n".join(str(p) for p in problems)
    )
    assert messages("dead relative link: no_such_page.md"), (
        "check() did not report the dead relative link:\n"
        + "\n".join(str(p) for p in problems)
    )
    assert [p for p in messages("p1_22_bare_module.py")], (
        "check() did not report the backticked form of the bare path"
    )
    assert [p for p in errors if p.where == orphan and "not linked from docs/README.md"
            in p.message], "check() did not report the page absent from the wiki index"

    lines = page.read_text(encoding="utf-8").splitlines()
    bare_only = next(i for i, line in enumerate(lines, 1)
                     if "p1_22_bare_module.py" in line and "`" not in line)
    backticked = next(i for i, line in enumerate(lines, 1)
                      if "p1_22_bare_module.py" in line and "`" in line)
    real = next(i for i, line in enumerate(lines, 1) if "backend/app/main.py" in line)
    assert not [p for p in on_page if p.line == bare_only], (
        "an unbackticked path must not be treated as a documentation reference"
    )
    assert len([p for p in on_page if p.line == backticked]) == 1, (
        "the backticked occurrence must be reported exactly once"
    )
    assert not [p for p in on_page if p.line == real], "a real path must not be reported"
    assert len(on_page) == 3, (
        "expected exactly the three fabricated faults on the page, got:\n"
        + "\n".join(str(p) for p in on_page)
    )


def test_paths_inside_fenced_code_blocks_are_validated_intentionally(tmp_path: Path) -> None:
    """Fenced samples are claims about this repo too: their paths are checked, not skipped."""
    docs, _ = _fake_repo(tmp_path)
    _write(docs / "README.md", "# Wiki index\n\n- [Snippet](snippet.md)\n")
    token = "backend/app/p1_22_in_fence.py"
    page = _write(
        docs / "snippet.md",
        "# Snippet\n"
        "\n"
        "```text\n"
        f"`{token}`\n"
        "```\n"
        "\n"
        f"Outside the fence: `{token}`.\n",
    )

    errors = _errors(guard.check(docs_root=docs, repo_root=tmp_path, check_api=False))
    lines = page.read_text(encoding="utf-8").splitlines()
    occurrences = [i for i, line in enumerate(lines, 1) if token in line]
    assert len(occurrences) == 2
    assert [p.line for p in errors] == occurrences, (
        "both the fenced and unfenced occurrence must be reported; got:\n"
        + "\n".join(str(p) for p in errors)
    )
    assert all(p.where == page and token in p.message for p in errors)


def test_anchor_only_links_are_deliberately_not_resolved(tmp_path: Path) -> None:
    """``[x](#section)`` is skipped on purpose; a dead file link is still reported."""
    docs, _ = _fake_repo(tmp_path)
    _write(docs / "README.md", "# Wiki index\n\n- [Anchors](anchors.md)\n")
    page = _write(
        docs / "anchors.md",
        "# Anchors\n"
        "\n"
        "[Jump to a missing section](#this-section-does-not-exist) and "
        "[dead](no_such_page.md).\n",
    )

    errors = _errors(guard.check(docs_root=docs, repo_root=tmp_path, check_api=False))
    assert len(errors) == 1, "the anchor must be skipped and the dead file link reported"
    assert errors[0].where == page
    assert "no_such_page.md" in errors[0].message
    assert "#this-section" not in errors[0].message


def test_dotenv_reference_resolves_against_example_on_fresh_clone(tmp_path: Path) -> None:
    """`.env` is gitignored; fresh clones have `.env.example`, while unknown `.env.*` still fails."""
    docs, _ = _fake_repo(tmp_path)
    _write(tmp_path / ".env.example", "SECRET_KEY=example\n")
    _write(docs / "README.md", "# Wiki index\n\n- [Config](config.md)\n")
    page = _write(
        docs / "config.md",
        "# Config\n\nCopy `.env.example` to `.env`, never `.env.missing`.\n",
    )

    errors = _errors(guard.check(docs_root=docs, repo_root=tmp_path, check_api=False))
    assert len(errors) == 1
    assert errors[0].where == page
    assert "`.env.missing`" in errors[0].message

