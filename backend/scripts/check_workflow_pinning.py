"""Verify that third-party GitHub Actions in workflow files are pinned to 40-char commit SHAs.

Usage (from repository root)::

    python backend/scripts/check_workflow_pinning.py
    python backend/scripts/check_workflow_pinning.py .github/workflows/ci.yml

Exits 0 when every third-party ``uses:`` reference is pinned to a 40-character hexadecimal
commit SHA (local ``./`` references are allowed), and exits 1 with file, line, and fix
instructions otherwise.
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path
from typing import NamedTuple

REPO_ROOT = Path(__file__).resolve().parents[2]
WORKFLOWS_DIR = REPO_ROOT / ".github" / "workflows"

# Matches a YAML mapping key starting a block scalar (e.g., `run: |`, `build-args: |-`).
_BLOCK_SCALAR_RE = re.compile(r"^(\s*)(?:-\s+)?[^:#\n]+:\s*[|>][+-]?\d*\s*(?:#.*)?$")
# Matches a `uses:` mapping entry (optionally preceded by a YAML sequence `- `).
_USES_RE = re.compile(r"^\s*(?:-\s+)?uses\s*:\s*(.+?)\s*$")
# Matches `<owner>/<repo>[/<subpath>]@<40-hex-sha>`.
_PINNED_ACTION_RE = re.compile(
    r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)*@[0-9a-f]{40}$"
)

# Explicit temporary exception tracked by a separate release-workflow fix so `master` CI
# remains green until `release-cloudrun.yml` pins `docker/login-action`.
TEMPORARY_EXCEPTIONS: frozenset[tuple[str, str]] = frozenset(
    {
        (".github/workflows/release-cloudrun.yml", "docker/login-action@v3"),
    }
)


class Violation(NamedTuple):
    path: Path
    line: int
    uses: str

    def format(self, repo_root: Path = REPO_ROOT) -> str:
        display_path = _relative_posix(self.path, repo_root)
        action_name = self.uses.split("@", 1)[0]
        return (
            f"{display_path}:{self.line}: unpinned third-party action '{self.uses}' — "
            f"pin to a full 40-character commit SHA "
            f"(e.g. '{action_name}@<40-hex-sha> # v<version>')."
        )


def _relative_posix(path: Path, repo_root: Path) -> str:
    try:
        return path.resolve().relative_to(repo_root.resolve()).as_posix()
    except ValueError:
        return path.as_posix()


def _parse_uses_value(raw: str) -> str:
    """Extract the scalar value from a YAML `uses:` right-hand side."""
    text = raw.strip()
    if len(text) >= 2 and text[0] in ("'", '"'):
        quote = text[0]
        end = text.find(quote, 1)
        if end != -1:
            return text[1:end].strip()
    # Unquoted value: strip any inline YAML comment (` # ...`).
    return re.split(r"\s+#", text, maxsplit=1)[0].strip()


def _iter_uses_references(text: str) -> list[tuple[int, str]]:
    """Return `(1-based line number, uses value)` for every YAML `uses:` key."""
    refs: list[tuple[int, str]] = []
    block_indent: int | None = None

    for lineno, line in enumerate(text.splitlines(), start=1):
        stripped = line.lstrip(" ")
        indent = len(line) - len(stripped)

        if block_indent is not None:
            if not stripped:
                continue
            if indent > block_indent:
                continue
            block_indent = None

        if not stripped or stripped.startswith("#"):
            continue

        if _BLOCK_SCALAR_RE.match(line):
            block_indent = indent
            continue

        match = _USES_RE.match(line)
        if match:
            value = _parse_uses_value(match.group(1))
            if value:
                refs.append((lineno, value))

    return refs


def check_workflow_file(
    path: Path,
    *,
    repo_root: Path = REPO_ROOT,
    exceptions: frozenset[tuple[str, str]] = TEMPORARY_EXCEPTIONS,
) -> list[Violation]:
    """Check a single GitHub Actions workflow file for unpinned third-party actions."""
    rel_path = _relative_posix(path, repo_root)
    text = path.read_text(encoding="utf-8")
    violations: list[Violation] = []

    for lineno, uses in _iter_uses_references(text):
        if uses.startswith("./"):
            continue
        if (rel_path, uses) in exceptions:
            continue
        if not _PINNED_ACTION_RE.match(uses):
            violations.append(Violation(path=path, line=lineno, uses=uses))

    return violations


def collect_workflow_files(targets: list[Path] | None = None) -> list[Path]:
    """Resolve workflow YAML files from explicit paths or the default `.github/workflows/` dir."""
    if not targets:
        if not WORKFLOWS_DIR.is_dir():
            return []
        return sorted(
            p for p in WORKFLOWS_DIR.iterdir() if p.is_file() and p.suffix in {".yml", ".yaml"}
        )

    files: list[Path] = []
    for target in targets:
        if target.is_dir():
            files.extend(
                sorted(p for p in target.iterdir() if p.is_file() and p.suffix in {".yml", ".yaml"})
            )
        else:
            files.append(target)
    return files


def check(
    targets: list[Path] | None = None,
    *,
    repo_root: Path = REPO_ROOT,
    exceptions: frozenset[tuple[str, str]] = TEMPORARY_EXCEPTIONS,
) -> list[Violation]:
    """Check all target workflow files and return any SHA-pinning violations."""
    violations: list[Violation] = []
    for path in collect_workflow_files(targets):
        violations.extend(check_workflow_file(path, repo_root=repo_root, exceptions=exceptions))
    return violations


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Verify third-party GitHub Actions in workflow files are pinned to 40-char SHAs."
    )
    parser.add_argument(
        "paths",
        nargs="*",
        type=Path,
        help="Workflow files or directories to check (defaults to .github/workflows/).",
    )
    args = parser.parse_args(argv)

    for path in args.paths:
        if not path.exists():
            print(f"ERROR: path does not exist: {path}", file=sys.stderr)
            return 1

    violations = check(args.paths or None)
    if violations:
        for violation in violations:
            print(violation.format(), file=sys.stderr)
        return 1

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
