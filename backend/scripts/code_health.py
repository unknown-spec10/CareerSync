"""Engineering-health metrics for this repository.

Produces objective numbers for an audit: size and complexity distribution, error-handling
smells, dead code, import cycles and layering violations, duplication, config that nothing
reads, test coverage by module, and frontend-to-backend API contract drift.

It is deliberately dependency-free (stdlib + the local package tree) and read-only, so it can
be re-run at any time or wired into a future check:

    cd backend
    python scripts/code_health.py                 # human summary
    python scripts/code_health.py --json out.json # machine-readable
    python scripts/code_health.py --top 40        # longer offender lists

Thresholds are stated where they are applied so a reader can disagree with them.
"""

from __future__ import annotations

import argparse
import ast
import json
import re
from collections import Counter, defaultdict
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Dict, Iterable, List, Optional, Set, Tuple

REPO = Path(__file__).resolve().parents[2]
BACKEND = REPO / "backend"
APP = BACKEND / "app"
FRONTEND = REPO / "frontend" / "src"

SKIP_PARTS = {"__pycache__", "node_modules", ".git", "dist", "build", ".pytest_cache"}

# Thresholds are advisory; they encode "this is worth looking at", not "this is wrong".
LONG_FUNCTION = 60  # statements-heavy function bodies start to hide structure
HUGE_FUNCTION = 120
DEEP_NESTING = 4
HIGH_COMPLEXITY = 15  # approximate decision points
HUGE_MODULE = 600
DUP_WINDOW = 6  # identical consecutive normalised lines that count as a clone


# ───────────────────────────────────────────────────────────── Python collection


@dataclass
class FunctionInfo:
    file: str
    name: str
    lineno: int
    length: int
    nesting: int
    complexity: int
    args: int
    missing_hints: int
    broad_except: int
    silent_except: int


@dataclass
class FileInfo:
    path: str
    lines: int
    code_lines: int
    comment_lines: int
    blank_lines: int
    functions: int
    classes: int
    max_function: int
    avg_function: float
    max_complexity: int
    imports: List[str] = field(default_factory=list)
    module: str = ""


def py_files(root: Path) -> List[Path]:
    return sorted(p for p in root.rglob("*.py") if not SKIP_PARTS & set(p.relative_to(REPO).parts))


def module_name(path: Path) -> str:
    rel = path.relative_to(REPO).with_suffix("")
    parts = list(rel.parts)
    if parts and parts[-1] == "__init__":
        parts.pop()
    return ".".join(parts)


def _nesting(node: ast.AST, depth: int = 0) -> int:
    """Deepest block nesting inside a function."""
    deepest = depth
    for child in ast.iter_child_nodes(node):
        if isinstance(
            child,
            (
                ast.If,
                ast.For,
                ast.AsyncFor,
                ast.While,
                ast.Try,
                ast.With,
                ast.AsyncWith,
                ast.ExceptHandler,
            ),
        ):
            deepest = max(deepest, _nesting(child, depth + 1))
        else:
            deepest = max(deepest, _nesting(child, depth))
    return deepest


def _complexity(node: ast.AST) -> int:
    """Approximate McCabe: 1 + decision points."""
    score = 1
    for child in ast.walk(node):
        if isinstance(
            child,
            (
                ast.If,
                ast.For,
                ast.AsyncFor,
                ast.While,
                ast.ExceptHandler,
                ast.IfExp,
                ast.Assert,
                ast.With,
                ast.AsyncWith,
            ),
        ):
            score += 1
        elif isinstance(child, ast.BoolOp):
            score += len(child.values) - 1
        elif isinstance(child, ast.comprehension):
            score += 1 + len(child.ifs)
    return score


def _hint_status(fn: ast.AST) -> Tuple[int, int]:
    """(total params, params missing an annotation), ignoring self/cls."""
    args = fn.args
    params = list(args.posonlyargs) + list(args.args) + list(args.kwonlyargs)
    if params and params[0].arg in ("self", "cls"):
        params = params[1:]
    if args.vararg:
        params.append(args.vararg)
    if args.kwarg:
        params.append(args.kwarg)
    missing = sum(1 for p in params if p.annotation is None)
    return len(params), missing


def analyse_python() -> Tuple[List[FileInfo], List[FunctionInfo], Dict[str, List[str]], List[dict]]:
    files: List[FileInfo] = []
    functions: List[FunctionInfo] = []
    graph: Dict[str, List[str]] = {}
    smells: List[dict] = []

    for path in py_files(APP) + py_files(BACKEND / "scripts"):
        rel = path.relative_to(REPO).as_posix()
        text = path.read_text(encoding="utf-8", errors="replace")
        lines = text.splitlines()
        try:
            tree = ast.parse(text, filename=str(path))
        except SyntaxError as exc:
            smells.append({"kind": "syntax-error", "file": rel, "detail": str(exc)})
            continue

        code = comments = blanks = 0
        for line in lines:
            stripped = line.strip()
            if not stripped:
                blanks += 1
            elif stripped.startswith("#"):
                comments += 1
            else:
                code += 1

        imports: List[str] = []
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                imports.extend(alias.name for alias in node.names)
            elif isinstance(node, ast.ImportFrom):
                base = "." * node.level + (node.module or "")
                imports.append(base)

        fn_lengths: List[int] = []
        complexities: List[int] = []
        for node in ast.walk(tree):
            if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                continue
            length = (getattr(node, "end_lineno", node.lineno) or node.lineno) - node.lineno + 1
            total_params, missing = _hint_status(node)
            broad = silent = 0
            for sub in ast.walk(node):
                if isinstance(sub, ast.ExceptHandler):
                    if sub.type is None:
                        broad += 1
                    elif getattr(sub.type, "id", "") == "Exception":
                        broad += 1
                        body = sub.body
                        if len(body) == 1 and isinstance(body[0], ast.Pass):
                            silent += 1
                        elif len(body) == 1 and isinstance(body[0], ast.Continue):
                            silent += 1
            complexity = _complexity(node)
            info = FunctionInfo(
                file=rel,
                name=node.name,
                lineno=node.lineno,
                length=length,
                nesting=_nesting(node),
                complexity=complexity,
                args=total_params,
                missing_hints=missing,
                broad_except=broad,
                silent_except=silent,
            )
            functions.append(info)
            fn_lengths.append(length)
            complexities.append(complexity)

        files.append(
            FileInfo(
                path=rel,
                lines=len(lines),
                code_lines=code,
                comment_lines=comments,
                blank_lines=blanks,
                functions=len(fn_lengths),
                classes=sum(1 for n in ast.walk(tree) if isinstance(n, ast.ClassDef)),
                max_function=max(fn_lengths, default=0),
                avg_function=round(sum(fn_lengths) / len(fn_lengths), 1) if fn_lengths else 0.0,
                max_complexity=max(complexities, default=0),
                imports=imports,
                module=module_name(path),
            )
        )
        graph[module_name(path)] = imports

        # Text-level smells, cheap and unambiguous.
        for kind, pattern in (
            ("todo", r"\b(TODO|FIXME|HACK|XXX)\b"),
            ("print", r"^\s*print\("),
            ("bare-except", r"^\s*except\s*:"),
            ("type-ignore", r"#\s*type:\s*ignore"),
            ("pyright-suppress", r"pyright:"),
        ):
            hits = len(re.findall(pattern, text, re.MULTILINE))
            if hits:
                smells.append({"kind": kind, "file": rel, "count": hits})

    return files, functions, graph, smells


# ───────────────────────────────────────────────────────────── import graph


def find_cycles(graph: Dict[str, List[str]]) -> List[List[str]]:
    """Cycles among internal modules only (Tarjan SCCs of size > 1, or self-loops)."""
    internal = set(graph)
    edges: Dict[str, Set[str]] = defaultdict(set)
    for module, imports in graph.items():
        for raw in imports:
            target = _resolve_import(module, raw)
            if target and target in internal and target != module:
                edges[module].add(target)

    index: Dict[str, int] = {}
    low: Dict[str, int] = {}
    stack: List[str] = []
    on_stack: Set[str] = set()
    counter = [0]
    sccs: List[List[str]] = []

    def strongconnect(v: str) -> None:
        index[v] = low[v] = counter[0]
        counter[0] += 1
        stack.append(v)
        on_stack.add(v)
        for w in edges.get(v, ()):
            if w not in index:
                strongconnect(w)
                low[v] = min(low[v], low[w])
            elif w in on_stack:
                low[v] = min(low[v], index[w])
        if low[v] == index[v]:
            component = []
            while True:
                w = stack.pop()
                on_stack.discard(w)
                component.append(w)
                if w == v:
                    break
            if len(component) > 1:
                sccs.append(sorted(component))

    for v in sorted(internal):
        if v not in index:
            strongconnect(v)
    return sccs


def _resolve_import(module: str, raw: str) -> Optional[str]:
    """Best-effort absolute module name for an import inside `module`."""
    if not raw.startswith("."):
        return raw if raw.startswith("app") else None
    dots = len(raw) - len(raw.lstrip("."))
    remainder = raw[dots:]
    parts = module.split(".")
    # A level-1 import in `app.db.core` targets `app.db`; level-2 targets `app`.
    base = parts[:-dots] if dots <= len(parts) else []
    return ".".join(base + ([remainder] if remainder else []))


def layering_violations(graph: Dict[str, List[str]]) -> List[dict]:
    """Domain/core modules must not import the HTTP layer."""
    findings = []
    for module, imports in graph.items():
        if not module.startswith("app."):
            continue
        is_http = module.startswith(("app.routers", "app.main"))
        for raw in imports:
            target = _resolve_import(module, raw)
            if not target:
                continue
            if not is_http and target.startswith(("app.routers", "app.main")):
                findings.append({"module": module, "imports": target})
    return findings


# ───────────────────────────────────────────────────────────── duplication


def _normalise(line: str) -> str:
    line = re.sub(r"#.*$", "", line)
    line = re.sub(r"\s+", " ", line).strip()
    return line


def duplicate_blocks() -> List[dict]:
    """Clone detection over normalised line windows across Python files."""
    windows: Dict[Tuple[str, ...], List[Tuple[str, int]]] = defaultdict(list)
    for path in py_files(APP):
        rel = path.relative_to(REPO).as_posix()
        text = path.read_text(encoding="utf-8", errors="replace").splitlines()
        norm = [_normalise(line) for line in text]
        for start in range(len(norm) - DUP_WINDOW + 1):
            window = norm[start : start + DUP_WINDOW]
            if sum(1 for w in window if w) < DUP_WINDOW - 1:
                continue  # too sparse (blank/comment-heavy) to be a meaningful clone
            if all(not w for w in window):
                continue
            windows[tuple(window)].append((rel, start + 1))

    clones = []
    seen_pairs: Set[Tuple[str, str]] = set()
    for window, locations in windows.items():
        if len(locations) < 2:
            continue
        files_involved = {loc[0] for loc in locations}
        for other in files_involved:
            pair = tuple(sorted((min(files_involved), other)))
            if len(files_involved) > 1 and pair in seen_pairs:
                continue
            if len(files_involved) > 1:
                seen_pairs.add(pair)
        clones.append(
            {
                "lines": DUP_WINDOW,
                "files": sorted(files_involved),
                "occurrences": len(locations),
                "sample": window[0][:100],
                "locations": locations[:6],
            }
        )
    clones.sort(key=lambda c: (-len(c["files"]), -c["occurrences"]))
    return clones


# ───────────────────────────────────────────────────────────── config usage


def unused_settings() -> List[str]:
    """Settings fields that no code outside config.py reads."""
    text = (APP / "config.py").read_text(encoding="utf-8")
    start = text.find("class Settings")
    segment = text[start:]
    fields = re.findall(r"^\s{4}([A-Z][A-Z0-9_]*)\s*:", segment, re.MULTILINE)

    consumers = "\n".join(
        p.read_text(encoding="utf-8", errors="replace")
        for p in py_files(APP + BACKEND / "scripts" if False else APP)
        if p.name != "config.py"
    )
    scripts = "\n".join(
        p.read_text(encoding="utf-8", errors="replace") for p in py_files(BACKEND / "scripts")
    )
    unused = []
    for name in fields:
        if not re.search(rf"\b{name}\b", consumers) and not re.search(rf"\b{name}\b", scripts):
            unused.append(name)
    return sorted(unused)


def unused_constants() -> List[str]:
    """Module-level UPPERCASE constants in `app/config.py` that no code outside it names.

    `unused_settings` above covers the Settings fields; these are the plain code constants
    (status vocabulary, thresholds, allow-lists) that readers mistake for live knobs.
    A *doc* naming a constant is not a reader — that is the trap this checks for; only
    `app/` (minus config.py), `backend/scripts/` and `backend/tests/` count. Matching is a
    word-boundary regex on source text, so a name surviving only in a comment counts as
    referenced: like the other text-level checks here it under-reports rather than cries wolf.
    """
    tree = ast.parse((APP / "config.py").read_text(encoding="utf-8"))
    targets = []
    for node in tree.body:
        if isinstance(node, ast.Assign):
            targets.extend(node.targets)
        elif isinstance(node, ast.AnnAssign):
            targets.append(node.target)
    names = [
        t.id for t in targets if isinstance(t, ast.Name) and re.fullmatch(r"[A-Z][A-Z0-9_]*", t.id)
    ]

    consumers = "\n".join(
        p.read_text(encoding="utf-8", errors="replace")
        for root in (APP, BACKEND / "scripts", BACKEND / "tests")
        for p in py_files(root)
        if p != APP / "config.py"
    )
    return sorted(n for n in names if not re.search(rf"\b{n}\b", consumers))


# ───────────────────────────────────────────────────────────── tests


def test_coverage_by_module(files: List[FileInfo]) -> dict:
    test_files = sorted((BACKEND / "tests").glob("test_*.py"))
    test_text = "\n".join(p.read_text(encoding="utf-8", errors="replace") for p in test_files)
    app_modules = [f for f in files if f.path.startswith("backend/app/")]
    referenced = []
    unreferenced = []
    for info in app_modules:
        stem = Path(info.path).stem
        needle = f"app.{info.module.split('app.', 1)[-1]}"
        if stem in ("__init__", "main", "config"):
            continue
        if stem in test_text or needle in test_text:
            referenced.append(info.path)
        else:
            unreferenced.append(info.path)
    return {
        "test_files": len(test_files),
        "app_modules_total": len(app_modules),
        "modules_referenced_by_tests": len(referenced),
        "modules_never_referenced": sorted(unreferenced),
        "ratio": round(len(referenced) / max(1, len(app_modules)), 3),
    }


# ───────────────────────────────────────────────────────────── frontend


API_CALL = re.compile(
    r"""(?:api|client|axios)\s*\.\s*(get|post|put|patch|delete)\(\s*[`'"]([^`'"]+)"""
)
ANY_FETCH = re.compile(r"""\bfetch\(\s*[`'"]([^`'"]+)""")
IMPORT_ANY = re.compile(r"""^\s*import\s+.*?from\s+['"]([^'"]+)['"]""", re.MULTILINE)


def analyse_frontend() -> dict:
    files = sorted(
        p
        for p in FRONTEND.rglob("*")
        if p.suffix in {".js", ".jsx"} and not SKIP_PARTS & set(p.parts)
    )
    big: List[dict] = []
    todos = 0
    direct_fetch: List[str] = []
    api_calls: List[Tuple[str, str, str]] = []  # method, path, file
    inline_style = 0
    for path in files:
        rel = path.relative_to(REPO).as_posix()
        text = path.read_text(encoding="utf-8", errors="replace")
        lines = text.count("\n") + 1
        todos += len(re.findall(r"\b(TODO|FIXME|HACK)\b", text))
        inline_style += len(re.findall(r"style=\{\{", text))
        if lines > 300:
            big.append(
                {
                    "file": rel,
                    "lines": lines,
                    "hooks": len(re.findall(r"\buse[A-Z]\w*\(", text)),
                    "use_effect": len(re.findall(r"\buseEffect\(", text)),
                    "state": len(re.findall(r"\buseState\(", text)),
                }
            )
        for match in ANY_FETCH.finditer(text):
            direct_fetch.append(f"{rel}: {match.group(1)}")
        # Test doubles ("/api/things") are not part of the contract; counting them made the
        # drift check look noisy and the total meaningless.
        if ".test." not in path.name:
            for match in API_CALL.finditer(text):
                api_calls.append((match.group(1).upper(), match.group(2), rel))
    big.sort(key=lambda b: -b["lines"])
    return {
        "files": len(files),
        "total_lines": sum(
            p.read_text(encoding="utf-8", errors="replace").count("\n") + 1 for p in files
        ),
        "big_files": big,
        "todos": todos,
        "direct_fetch_calls": direct_fetch,
        "api_calls": api_calls,
        "inline_style_objects": inline_style,
        "tests": len(list(FRONTEND.rglob("*.test.js*"))),
    }


def api_contract_drift(
    api_calls: List[Tuple[str, str, str]], routes: List[Tuple[str, str]]
) -> dict:
    """Frontend calls whose path has no matching backend route template.

    Both sides are reduced to a template (dynamic segments become ``{p}``), so a match is an
    equality on (method, template). The old implementation also accepted "candidate starts with
    the template", which made every call match the root route ``/`` (``"x".startswith("")``) and
    reported a vacuous ``0 unmatched``. Any prefix tolerance here must stop at a segment
    boundary, or a typo in a path prefix goes unreported.
    """
    templates = {(m, _template(p)) for m, p in routes}

    def matches(method: str, path: str) -> bool:
        candidate = _template(path)
        if (method, candidate) in templates:
            return True
        # Only a segment-boundary prefix can legitimately stand in for a template; the bare
        # root route must never match anything.
        for m, template in templates:
            if m != method or template in ("", "/"):
                continue
            if candidate.startswith(template.rstrip("/") + "/"):
                return True
        return False

    unmatched = []
    for method, path, file in api_calls:
        if path.startswith("http"):
            continue
        if not matches(method, path):
            unmatched.append({"method": method, "path": path, "file": file})
    return {"checked": len(api_calls), "unmatched": unmatched}


def _template(path: str) -> str:
    path = path.split("?")[0].rstrip("/")
    path = re.sub(r"\$\{[^}]+\}", "{p}", path)
    path = re.sub(r"\{[^}]+\}", "{p}", path)
    path = re.sub(r"/\d+", "/{p}", path)
    return path


def backend_routes() -> List[Tuple[str, str]]:
    """(method, path) from the routers, mirroring docs_guard's extraction."""
    routes: List[Tuple[str, str]] = []
    for path in py_files(APP):
        tree = ast.parse(path.read_text(encoding="utf-8", errors="replace"))
        prefixes: Dict[str, str] = {}
        for node in tree.body:
            if isinstance(node, (ast.Assign, ast.AnnAssign)) and isinstance(node.value, ast.Call):
                func = getattr(node.value.func, "id", "")
                if func in ("APIRouter", "FastAPI"):
                    target = (
                        node.targets[0].id
                        if isinstance(node, ast.Assign)
                        else ast.unparse(node.target)
                    )
                    kw = next((k.value for k in node.value.keywords if k.arg == "prefix"), None)
                    prefixes[target] = kw.value if isinstance(kw, ast.Constant) else ""
        for node in ast.walk(tree):
            if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                continue
            for dec in node.decorator_list:
                if not (isinstance(dec, ast.Call) and isinstance(dec.func, ast.Attribute)):
                    continue
                method = dec.func.attr.lower()
                if method not in {"get", "post", "put", "patch", "delete"}:
                    continue
                owner = ast.unparse(dec.func.value)
                if owner not in prefixes or not dec.args:
                    continue
                sub = dec.args[0]
                if not isinstance(sub, ast.Constant) or not isinstance(sub.value, str):
                    continue
                prefix = prefixes[owner]
                full = sub.value if sub.value.startswith(prefix or "/api") else prefix + sub.value
                routes.append((method.upper(), full))
    return sorted(set(routes))


# ───────────────────────────────────────────────────────────── report


def main(argv: Optional[Iterable[str]] = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--json", type=Path, help="write the full report as JSON")
    parser.add_argument("--top", type=int, default=15, help="how many offenders to list")
    args = parser.parse_args(list(argv) if argv is not None else None)

    files, functions, graph, smells = analyse_python()
    cycles = find_cycles(graph)
    layering = layering_violations(graph)
    clones = duplicate_blocks()
    unused = unused_settings()
    dead_constants = unused_constants()
    coverage = test_coverage_by_module(files)
    frontend = analyse_frontend()
    drift = api_contract_drift(frontend["api_calls"], backend_routes())

    app_files = [f for f in files if f.path.startswith("backend/app/")]
    total_lines = sum(f.lines for f in app_files)
    code_lines = sum(f.code_lines for f in app_files)

    def offenders(attr: str, limit: int) -> List[FileInfo]:
        return sorted(app_files, key=lambda f: -getattr(f, attr))[:limit]

    longest = sorted(functions, key=lambda f: -f.length)[: args.top]
    complex_ = sorted(functions, key=lambda f: -f.complexity)[: args.top]
    nested = sorted(functions, key=lambda f: -f.nesting)[: args.top]
    silent = [f for f in functions if f.silent_except]
    unhinted = [f for f in functions if f.missing_hints]
    smell_totals = Counter()
    for smell in smells:
        smell_totals[smell["kind"]] += smell.get("count", 1)

    print(
        f"Python under backend/app: {len(app_files)} files, {total_lines} lines "
        f"({code_lines} code), {len(functions)} functions"
    )
    print(
        f"Median module: {sorted(f.lines for f in app_files)[len(app_files) // 2]} lines; "
        f"largest: {offenders('lines', 1)[0].path} ({offenders('lines', 1)[0].lines})"
    )
    print(
        f"Functions over {LONG_FUNCTION} lines: {sum(1 for f in functions if f.length > LONG_FUNCTION)}"
        f" (over {HUGE_FUNCTION}: {sum(1 for f in functions if f.length > HUGE_FUNCTION)})"
    )
    print(
        f"Functions at complexity >= {HIGH_COMPLEXITY}: "
        f"{sum(1 for f in functions if f.complexity >= HIGH_COMPLEXITY)}"
    )
    print(
        f"Nesting deeper than {DEEP_NESTING}: {sum(1 for f in functions if f.nesting > DEEP_NESTING)}"
    )
    print(
        f"Silent excepts (except …: pass/continue): {len(silent)} in "
        f"{len({f.file for f in silent})} files"
    )
    print(f"Functions missing some type hints: {len(unhinted)}")
    print(f"Import cycles: {len(cycles)}  Layering violations: {len(layering)}")
    print(f"Duplicate {DUP_WINDOW}-line blocks: {len(clones)}")
    print(f"Settings fields never read outside config.py: {len(unused)}")
    print(f"Module constants never read outside config.py: {len(dead_constants)}")
    print(
        f"Tests reference {coverage['modules_referenced_by_tests']}/"
        f"{coverage['app_modules_total']} app modules"
    )
    print(
        f"Frontend: {frontend['files']} files, {frontend['total_lines']} lines, "
        f"{frontend['tests']} test files; API calls checked {drift['checked']}, "
        f"unmatched {len(drift['unmatched'])}"
    )
    print("Text smells: " + ", ".join(f"{k}={v}" for k, v in sorted(smell_totals.items())))

    print(f"\nLongest functions (top {args.top}):")
    for f in longest:
        print(
            f"  {f.length:4d} lines  cx={f.complexity:3d} nest={f.nesting}  "
            f"{f.file}:{f.lineno} {f.name}"
        )
    print(f"\nHighest complexity (top {args.top}):")
    for f in complex_:
        print(f"  cx={f.complexity:3d}  {f.length:4d} lines  {f.file}:{f.lineno} {f.name}")
    print("\nDeepest nesting:")
    for f in nested[:8]:
        print(f"  nest={f.nesting}  {f.file}:{f.lineno} {f.name}")
    print("\nImport cycles:")
    for cycle in cycles:
        print("  " + " <-> ".join(cycle))
    print("\nLayering violations (domain -> HTTP):")
    for v in layering[:10]:
        print(f"  {v['module']} -> {v['imports']}")
    print("\nSettings read nowhere:")
    for name in unused:
        print(f"  {name}")
    print("\nModule constants read nowhere:")
    for name in dead_constants:
        print(f"  {name}")
    print("\nModules with no test reference:")
    for path in coverage["modules_never_referenced"][: args.top]:
        print(f"  {path}")
    print("\nFrontend API calls with no backend route:")
    for item in drift["unmatched"][: args.top]:
        print(f"  {item['method']:6s} {item['path']:<50s} {item['file']}")

    if args.json:
        report = {
            "python": {
                "files": len(app_files),
                "lines": total_lines,
                "code_lines": code_lines,
                "functions": len(functions),
                "modules": [asdict(f) for f in app_files],
                "functions_detail": [asdict(f) for f in functions],
            },
            "thresholds": {
                "long_function": LONG_FUNCTION,
                "huge_function": HUGE_FUNCTION,
                "deep_nesting": DEEP_NESTING,
                "high_complexity": HIGH_COMPLEXITY,
                "duplicate_window": DUP_WINDOW,
            },
            "length_offenders": [asdict(f) for f in longest],
            "complexity_offenders": [asdict(f) for f in complex_],
            "nesting_offenders": [asdict(f) for f in nested],
            "silent_excepts": [asdict(f) for f in silent],
            "smells": smells,
            "cycles": cycles,
            "layering": layering,
            "duplicates": clones[:60],
            "unused_settings": unused,
            "unused_constants": dead_constants,
            "coverage": coverage,
            "frontend": {k: v for k, v in frontend.items() if k != "api_calls"},
            "frontend_api_calls": [
                {"method": m, "path": p, "file": f} for m, p, f in frontend["api_calls"]
            ],
            "api_drift": drift,
        }
        args.json.write_text(json.dumps(report, indent=2), encoding="utf-8")
        print(f"\nJSON written to {args.json}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
