"""Documentation guard for CareerSync-demo.

Two jobs, one module:

1. Render `docs/reference/api.md` from the routers themselves (``--write``).
2. Verify the documentation still describes this codebase (``--check``):
   - every repository path mentioned in backticks exists,
   - every relative link between documents resolves,
   - the API reference matches the routers,
   - every document under `docs/` is reachable from `docs/README.md`,
   - retired identifiers have not crept back in.

It parses the routers with :mod:`ast` rather than importing the app, so it needs no
database, no env file and no optional dependency — it can run in the release check.

Usage (from ``backend/``)::

    python scripts/docs_guard.py --write     # regenerate docs/reference/api.md
    python scripts/docs_guard.py --check     # verify everything (exit 1 on problems)

``backend/tests/test_docs.py`` calls :func:`check` so drift fails the suite.
"""

from __future__ import annotations

import argparse
import ast
import re
import sys
from collections.abc import Iterable
from pathlib import Path
from typing import NamedTuple

REPO_ROOT = Path(__file__).resolve().parents[2]
APP_ROOT = REPO_ROOT / "backend" / "app"
BACKEND_ROOT = REPO_ROOT / "backend"
FRONTEND_ROOT = REPO_ROOT / "frontend"
DOCS_ROOT = REPO_ROOT / "docs"
API_REF = DOCS_ROOT / "reference" / "api.md"
WIKI_INDEX = DOCS_ROOT / "README.md"

# Files that carry documentation and must obey the link/path rules.
EXTRA_DOC_FILES = [REPO_ROOT / "README.md", REPO_ROOT / "AGENTS.md"]

HTTP_METHODS = {"get", "post", "put", "patch", "delete", "head", "options", "websocket"}

# Retired identifiers. A match is only a problem when the line does not also say that
# the thing is gone, so legitimate "there is no Alembic here" notes stay allowed.
RETIRED = {
    "resume_pipeline": "the package was flattened to backend/app/",
    "app/constants.py": "settings live in backend/app/config.py",
    "skill_normalizer": "module deleted",
    "skill_mapper_simple": "module deleted",
    "llm_groq": "module deleted; parsing is offline",
    "llm_gemini": "module deleted; parsing is offline",
    "core/cache.py": "module deleted",
    "core/google_search.py": "module deleted",
    "db/mentors.py": "module deleted",
    "learning_path_generator": "module deleted",
    "myenv": "this repo keeps no virtualenv in-tree",
}
NEGATION = re.compile(
    r"\b(no|not|never|without|absent|removed|dropped|retired|gone|deleted|obsolete|"
    r"neither|instead)\b",
    re.IGNORECASE,
)

AREA_LABELS = [
    ("interview/", "Interview"),
    ("learning/", "Learning paths"),
    ("routers/auth/", "Authentication"),
    ("routers/admin.py", "Admin"),
    ("routers/applications.py", "Applications"),
    ("routers/credits.py", "Credits"),
    ("routers/internal.py", "Internal"),
    ("routers/jobs.py", "Jobs"),
    ("routers/media.py", "Media"),
    ("routers/misc.py", "Static files"),
    ("routers/profile.py", "Student profile and applications"),
    ("routers/recommendations.py", "Recommendations"),
    ("routers/resume.py", "Resume upload and parsing"),
    ("main.py", "Service health"),
]
AREA_ORDER = [label for _, label in AREA_LABELS] + ["Other"]


class Route(NamedTuple):
    method: str
    path: str
    handler: str
    area: str
    guard: str


# --------------------------------------------------------------------------- routes


def _kwarg(call: ast.Call, name: str) -> ast.expr | None:
    for kw in call.keywords:
        if kw.arg == name:
            return kw.value
    return None


def _str(node: ast.expr | None) -> str:
    return node.value if isinstance(node, ast.Constant) and isinstance(node.value, str) else ""


def _guard_of(fn: ast.AST) -> str:
    """Read the auth dependency a handler declares.

    Declarations look like ``current_user=Depends(require_role("student"))`` or
    ``Depends(get_current_user)``; the role literal decides ``user`` vs ``admin``.
    Handlers guarded only by a hand-rolled token check (the interview abandon
    beacon) have no ``Depends`` at all and render as ``-``.
    """
    if not isinstance(fn, (ast.FunctionDef, ast.AsyncFunctionDef)):
        return "-"
    found = "-"
    for node in ast.walk(fn):
        if not (isinstance(node, ast.Call) and getattr(node.func, "id", "") == "Depends"):
            continue
        for arg in node.args:
            name = ast.unparse(arg)
            if "require_role" in name:
                role = (
                    " ".join(_str(a).lower() for a in arg.args) if isinstance(arg, ast.Call) else ""
                )
                return "admin" if "admin" in role else "user"
            if "require_admin" in name:
                return "admin"
            if "current_user" in name and "optional" not in name:
                found = "user"
    return found


def _area_of(rel: str) -> str:
    for prefix, label in AREA_LABELS:
        if rel == prefix or rel.startswith(prefix):
            return label
    return "Other"


def collect_routes(app_root: Path = APP_ROOT) -> list[Route]:
    routes: list[Route] = []
    for py in sorted(app_root.rglob("*.py")):
        rel = py.relative_to(app_root).as_posix()
        tree = ast.parse(py.read_text(encoding="utf-8", errors="replace"), filename=str(py))
        prefixes: dict[str, str] = {}
        for node in tree.body:
            if isinstance(node, ast.Assign) and isinstance(node.value, ast.Call):
                func = node.value.func
                if getattr(func, "id", "") == "APIRouter" and isinstance(node.targets[0], ast.Name):
                    prefixes[node.targets[0].id] = _str(_kwarg(node.value, "prefix"))
            elif isinstance(node, ast.AnnAssign) and isinstance(node.value, ast.Call):
                if getattr(node.value.func, "id", "") == "APIRouter":
                    prefixes[ast.unparse(node.target)] = _str(_kwarg(node.value, "prefix"))
        # main.py builds the FastAPI app; its decorators carry absolute paths.
        app_vars = {
            n.targets[0].id
            for n in tree.body
            if isinstance(n, ast.Assign)
            and isinstance(n.value, ast.Call)
            and getattr(n.value.func, "id", "") == "FastAPI"
            and isinstance(n.targets[0], ast.Name)
        }
        prefixes.update({v: "" for v in app_vars})
        for node in ast.walk(tree):
            if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                continue
            for dec in node.decorator_list:
                if not isinstance(dec, ast.Call) or not isinstance(dec.func, ast.Attribute):
                    continue
                method = dec.func.attr.lower()
                if method not in HTTP_METHODS:
                    continue
                router = ast.unparse(dec.func.value)
                if router not in prefixes:
                    continue
                sub = _str(dec.args[0]) if dec.args else ""
                prefix = prefixes[router]
                full = (
                    sub
                    if (prefix and sub.startswith(prefix))
                    else (sub if sub.startswith("/api") and not prefix else prefix + sub)
                )
                routes.append(
                    Route(method.upper(), full or "/", node.name, _area_of(rel), _guard_of(node))
                )
    return sorted(set(routes), key=lambda r: (AREA_ORDER.index(r.area), r.path, r.method))


HEADER = """# API reference

<!-- GENERATED FILE — edit the routers, then run `python scripts/docs_guard.py --write` -->

Every HTTP route this service exposes, extracted from the router decorators in
`backend/app/`. Paths are the full mounted paths; handlers live in the file recorded in
[architecture/backend.md](../architecture/backend.md).

`Auth` is read from the handler's dependency: `user` requires a valid bearer token and,
where the handler declares `require_role("student")`, the student role; `admin` requires an
admin role; `-` is public (the interview abandon beacon is authorised by an HMAC query token).

Routes are verified against the code by `pytest tests/test_docs.py`, so this file cannot
silently drift.
"""


def render_api_reference(routes: list[Route] | None = None) -> str:
    routes = routes if routes is not None else collect_routes()
    by_area: dict[str, list[Route]] = {}
    for r in routes:
        by_area.setdefault(r.area, []).append(r)
    out = [HEADER]
    for area in AREA_ORDER:
        rows = by_area.get(area)
        if not rows:
            continue
        out.append(f"## {area}\n")
        out.append("| Method | Path | Handler | Auth |")
        out.append("|---|---|---|---|")
        for r in sorted(rows, key=lambda r: (r.path, r.method)):
            out.append(f"| `{r.method}` | `{r.path}` | `{r.handler}` | {r.guard} |")
        out.append("")
    total = len(routes)
    out.append(
        f"---\n\n**{total} routes.** "
        f"Regenerate after changing a decorated path: `python scripts/docs_guard.py --write`.\n"
    )
    return "\n".join(out)


# ------------------------------------------------------------------------ findings


class Problem(NamedTuple):
    level: str  # "error" | "warning"
    where: Path
    line: int
    message: str

    def __str__(self) -> str:
        try:
            where = self.where.relative_to(REPO_ROOT).as_posix()
        except ValueError:
            where = str(self.where)
        return f"{self.level}: {where}:{self.line}: {self.message}"


PATH_TOKEN = re.compile(r"`([^`\n]+)`")
MD_LINK = re.compile(r"\[[^\]]*\]\(([^)\s]+)\)")
ROOT_EXTS = {
    ".yml",
    ".yaml",
    ".json",
    ".toml",
    ".ini",
    ".txt",
    ".db",
    ".sh",
    ".ps1",
    ".conf",
    ".env",
    ".md",
}
CODE_EXTS = {
    ".py",
    ".js",
    ".jsx",
    ".mjs",
    ".json",
    ".yml",
    ".yaml",
    ".sh",
    ".ps1",
    ".conf",
    ".md",
    ".css",
    ".html",
    ".txt",
    ".sql",
    ".toml",
    ".ini",
}
TOP_DIRS = ("backend/", "frontend/", "deploy/", "docs/", "scripts/", "data/")


def _candidate_paths(token: str, repo_root: Path | None = None) -> list[Path] | None:
    """Return the paths that would satisfy this token, or None if it is not a path.

    A document may name a file by its repository path (``backend/app/main.py``) or by the
    shorter form used when the surrounding text already scoped the package
    (``routers/deps.py`` next to "in `backend/app/`"). Both resolve here; a token is only
    broken when none of the bases contain it.

    ``repo_root`` defaults to this checkout. The test suite passes a throwaway tree so the
    same resolution rules can be exercised without touching the real documentation.
    """
    root = REPO_ROOT if repo_root is None else Path(repo_root)
    app_root = root / "backend" / "app"
    backend_root = root / "backend"
    frontend_root = root / "frontend"
    token = token.strip().split("#")[0].strip()
    if not token or token.startswith(("http://", "https://", "mailto:", "/", "#", "~")):
        return None
    if any(ch in token for ch in " <>|*?$={}"):
        return None
    if token.startswith("-") or " " in token:
        return None
    if token.startswith(("GET ", "POST ", "PUT ", "PATCH ", "DELETE ")):
        return None
    is_relative = "/" in token
    suffix = Path(token).suffix.lower()
    if is_relative:
        if suffix not in CODE_EXTS:
            return None
        bases = [root, app_root, backend_root, frontend_root, frontend_root / "src"]
        out: list[Path] = []
        for base in bases:
            for cand in (base / token, base / token.lstrip("./")):
                if cand not in out:
                    out.append(cand)
        return out
    if token == ".env":
        return [root / ".env", root / ".env.example"]
    if token.startswith(".env"):
        return [root / token]
    if suffix in ROOT_EXTS:
        return [root / token, backend_root / token, frontend_root / token]
    return None


def _doc_files(docs_root: Path | None = None) -> list[Path]:
    root = DOCS_ROOT if docs_root is None else Path(docs_root)
    files = sorted(p for p in root.rglob("*.md"))
    if root == DOCS_ROOT:
        files += [p for p in EXTRA_DOC_FILES if p.exists()]
    return files


def _check_references(path: Path, repo_root: Path | None = None) -> list[Problem]:
    problems: list[Problem] = []
    text = path.read_text(encoding="utf-8", errors="replace")
    for no, line in enumerate(text.splitlines(), 1):
        stripped = line.strip()
        if stripped.startswith("```"):
            # The delimiter itself carries no reference. What a fence *contains* is
            # still checked: documentation code samples are claims about this repo too.
            continue
        for token in PATH_TOKEN.findall(line):
            cands = _candidate_paths(token, repo_root)
            if cands and not any(c.exists() for c in cands):
                problems.append(
                    Problem("error", path, no, f"references a path that does not exist: `{token}`")
                )
        for target in MD_LINK.findall(line):
            # Pure-anchor links (`[x](#section)`) are not resolved: headings are not
            # identifiers here, so validating them would need an HTML-anchor model.
            if target.startswith(("http://", "https://", "mailto:", "#")):
                continue
            local = target.split("#")[0]
            if not local:
                continue
            if not (path.parent / local).exists():
                problems.append(Problem("error", path, no, f"dead relative link: {target}"))
        low = line.lower()
        for term, why in RETIRED.items():
            if term in low and not NEGATION.search(line):
                problems.append(Problem("error", path, no, f"retired identifier `{term}` — {why}"))
    return problems


def _check_api_reference() -> list[Problem]:
    if not API_REF.exists():
        return [Problem("error", API_REF, 0, "missing generated API reference")]
    actual = API_REF.read_text(encoding="utf-8", errors="replace").replace("\r\n", "\n")
    expected = render_api_reference().replace("\r\n", "\n")
    if actual.strip() != expected.strip():
        return [
            Problem(
                "error",
                API_REF,
                0,
                "out of date with the routers — run `python scripts/docs_guard.py --write`",
            )
        ]
    return []


def _check_wiki_index(docs_root: Path | None = None) -> list[Problem]:
    problems: list[Problem] = []
    root = DOCS_ROOT if docs_root is None else Path(docs_root)
    wiki_index = WIKI_INDEX if docs_root is None else root / "README.md"
    if not wiki_index.exists():
        return [Problem("error", wiki_index, 0, "missing wiki index")]
    index_text = wiki_index.read_text(encoding="utf-8", errors="replace")
    for doc in sorted(root.rglob("*.md")):
        if doc == wiki_index:
            continue
        rel = doc.relative_to(wiki_index.parent).as_posix()
        if rel not in index_text:
            problems.append(
                Problem("error", doc, 1, f"not linked from docs/README.md (expected `{rel}`)")
            )
    return problems


def check(
    strict_warnings: bool = True,
    *,
    docs_root: Path | None = None,
    doc_files: Iterable[Path] | None = None,
    repo_root: Path | None = None,
    check_api: bool = True,
) -> list[Problem]:
    """Return every documentation problem found. Empty list means the docs are sound.

    The keyword arguments exist so the test suite can run the real checks against a
    throwaway tree without editing the repository: ``docs_root`` selects the wiki and its
    index, ``doc_files`` overrides the file list, ``repo_root`` is the base that backticked
    repository paths resolve against, and ``check_api`` can skip the generated-API
    comparison when there is no generated file. Their defaults reproduce the CLI exactly.
    """
    root = DOCS_ROOT if docs_root is None else Path(docs_root)
    files = [Path(p) for p in doc_files] if doc_files is not None else _doc_files(root)
    problems: list[Problem] = []
    for doc in files:
        problems.extend(_check_references(doc, repo_root))
    if check_api:
        problems.extend(_check_api_reference())
    problems.extend(_check_wiki_index(root))
    if strict_warnings:
        problems = [p for p in problems if p.level in {"error", "warning"}]
    return problems


def main(argv: Iterable[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Render or check the documentation.")
    parser.add_argument("--write", action="store_true", help="regenerate docs/reference/api.md")
    parser.add_argument("--check", action="store_true", help="verify the docs (default)")
    args = parser.parse_args(list(argv) if argv is not None else None)

    if args.write:
        API_REF.parent.mkdir(parents=True, exist_ok=True)
        API_REF.write_text(render_api_reference(), encoding="utf-8")
        print(f"wrote {API_REF.relative_to(REPO_ROOT).as_posix()} ({len(collect_routes())} routes)")
        if not args.check:
            return 0

    problems = check()
    if not problems:
        print(
            f"docs OK: {len(_doc_files())} documents, "
            f"{len(collect_routes())} routes, no broken references"
        )
        return 0
    for p in problems:
        print(p)
    errors = sum(1 for p in problems if p.level == "error")
    print(f"\n{errors} error(s), {len(problems) - errors} warning(s)")
    return 1


if __name__ == "__main__":
    sys.exit(main())
