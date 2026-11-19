"""Import-graph regression tests for the recommendation and resume cycles.

Two properties are pinned here:

  * the staged recommendation modules, the deterministic resume parser and the
    parse-dispatch trio (``embedding_tasks`` / ``resume.uploads`` /
    ``tasks.dispatch``) form an acyclic import graph, with exactly one documented
    exception: the lazy legacy `ranking.compute_recommendations -> service` edge
    (the old engine shim). Every other edge, including the one that used to make
    stage 3 call the ranking write routine, must stay one-directional;
  * importing a leaf scorer must not drag the pipeline (scikit-learn,
    onnxruntime) into a fresh interpreter — the package `__init__`s are
    deliberately import-free.

Edges are read from the AST, so lazy (function-body) imports count too: the
lazy `file_type_router -> ingest` import is load-bearing for patching and must
not become a module-scope edge. The parse-dispatch trio is the same shape: each
edge is a call-time import, so `embedding_tasks` must not grow an eager one.
Fresh-subprocess checks cover import-order failures the static graph cannot see.
"""
import ast
import os
import subprocess
import sys
from pathlib import Path
from typing import Dict, List, Set, Tuple

BACKEND_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BACKEND_ROOT))

# Modules whose mutual imports are constrained. Paths are relative to backend/.
_MODULE_PATHS: Dict[str, str] = {
    "app.recommendation": "app/recommendation/__init__.py",
    "app.recommendation.ranking": "app/recommendation/ranking.py",
    "app.recommendation.reranking": "app/recommendation/reranking.py",
    "app.recommendation.service": "app/recommendation/service.py",
    "app.recommendation.persistence": "app/recommendation/persistence.py",
    "app.interview": "app/interview/__init__.py",
    "app.learning": "app/learning/__init__.py",
    "app.resume.file_type_router": "app/resume/file_type_router.py",
    "app.resume.ingest": "app/resume/ingest.py",
    "app.resume.signals": "app/resume/signals.py",
    "app.resume.uploads": "app/resume/uploads.py",
    "app.embedding_tasks": "app/embedding_tasks.py",
    "app.tasks.dispatch": "app/tasks/dispatch.py",
}

# The one allowed cycle: ranking's legacy shim imports the facade lazily.
_LEGACY_LAZY_EDGES = {("app.recommendation.ranking", "app.recommendation.service")}


def _parent(module: str) -> str:
    return module.rsplit(".", 1)[0] if "." in module else ""


def _resolve_import(node: ast.AST, module: str) -> str | None:
    """Absolute target module of one Import/ImportFrom node (None if relative-up top)."""
    if isinstance(node, ast.Import):
        return node.names[0].name
    if not isinstance(node, ast.ImportFrom):
        return None

    if not node.level:  # absolute import
        return node.module
    base = module if Path(_MODULE_PATHS[module]).name == "__init__.py" else _parent(module)
    for _ in range(node.level - 1):
        base = _parent(base)
        if not base:
            return None
    return f"{base}.{node.module}" if node.module else base


class _ImportEdgeCollector(ast.NodeVisitor):
    """Collect (target, lazy) import edges for one module."""

    def __init__(self, module: str) -> None:
        self.module = module
        self.edges: Set[Tuple[str, bool]] = set()
        self._function_depth = 0

    def _record(self, node: ast.AST) -> None:
        target = _resolve_import(node, self.module)
        if target:
            self.edges.add((target, self._function_depth > 0))

    def visit_Import(self, node: ast.Import) -> None:  # noqa: N802 (ast API)
        self._record(node)

    def visit_ImportFrom(self, node: ast.ImportFrom) -> None:  # noqa: N802
        self._record(node)

    def _visit_function(self, node: ast.AST) -> None:
        self._function_depth += 1
        try:
            self.generic_visit(node)
        finally:
            self._function_depth -= 1

    visit_FunctionDef = _visit_function  # noqa: N815
    visit_AsyncFunctionDef = _visit_function  # noqa: N815
    visit_Lambda = _visit_function  # noqa: N815


def _collect_edges() -> Dict[str, Set[Tuple[str, bool]]]:
    """module -> {(target, lazy)} for every monitored module."""
    edges: Dict[str, Set[Tuple[str, bool]]] = {}
    for module, rel_path in _MODULE_PATHS.items():
        source = (BACKEND_ROOT / rel_path).read_text(encoding="utf-8")
        collector = _ImportEdgeCollector(module)
        collector.visit(ast.parse(source, filename=rel_path))
        edges[module] = collector.edges
    return edges


def _internal_graph(edges: Dict[str, Set[Tuple[str, bool]]]) -> Dict[str, Set[str]]:
    """Graph restricted to monitored modules, minus the documented legacy edge."""
    graph: Dict[str, Set[str]] = {module: set() for module in edges}
    for module, targets in edges.items():
        for target, lazy in targets:
            if target not in graph:
                continue
            if (module, target) in _LEGACY_LAZY_EDGES and lazy:
                continue
            graph[module].add(target)
    return graph


def _find_cycle(graph: Dict[str, Set[str]]) -> List[str]:
    """Return one cycle as a node path (empty when the graph is acyclic)."""
    state: Dict[str, int] = {}  # 0/absent = new, 1 = on stack, 2 = done
    stack: List[str] = []

    def visit(node: str) -> List[str]:
        state[node] = 1
        stack.append(node)
        for nxt in sorted(graph[node]):
            if state.get(nxt) == 1:
                return stack[stack.index(nxt):] + [nxt]
            if state.get(nxt, 0) == 0:
                found = visit(nxt)
                if found:
                    return found
        stack.pop()
        state[node] = 2
        return []

    for node in sorted(graph):
        if state.get(node, 0) == 0:
            found = visit(node)
            if found:
                return found
    return []


def test_import_graph_is_acyclic():
    """No cycle among the staged pipeline / resume-parser modules."""
    edges = _collect_edges()

    # The legacy edge must exist and stay lazy; making it eager would raise
    # ImportError at `import app.recommendation.ranking`.
    legacy = [
        lazy for target, lazy in edges["app.recommendation.ranking"]
        if target == "app.recommendation.service"
    ]
    assert legacy == [True], (
        "ranking.compute_recommendations must keep its lazy legacy import of "
        f"service (found lazy flags: {legacy})"
    )

    cycle = _find_cycle(_internal_graph(edges))
    assert cycle == [], f"import cycle detected: {' -> '.join(cycle)}"


def test_reranking_does_not_import_the_ranking_stage():
    """Stage 3 must not reach the write routine through the scoring stage."""
    edges = _collect_edges()
    reranking_targets = {target for target, _ in edges["app.recommendation.reranking"]}
    assert "app.recommendation.ranking" not in reranking_targets
    assert "app.recommendation.persistence" in reranking_targets


def test_persistence_does_not_import_pipeline_stages():
    """The write/read boundary module depends on nothing above it."""
    edges = _collect_edges()
    targets = {target for target, _ in edges["app.recommendation.persistence"]}
    assert targets.isdisjoint({
        "app.recommendation.ranking",
        "app.recommendation.reranking",
        "app.recommendation.service",
    }), f"persistence imports a pipeline stage: {sorted(targets)}"


def test_resume_parser_modules_do_not_import_each_other_at_module_scope():
    """ingest <- signals -> file_type_router; the router's ingest import is lazy."""
    edges = _collect_edges()

    ingest_targets = {target for target, _ in edges["app.resume.ingest"]}
    assert "app.resume.file_type_router" not in ingest_targets
    assert "app.resume.signals" in ingest_targets

    router_edges = edges["app.resume.file_type_router"]
    assert "app.resume.signals" in {target for target, lazy in router_edges if not lazy}
    ingest_edges = {lazy for target, lazy in router_edges if target == "app.resume.ingest"}
    # Lazy only: tests patch app.resume.ingest.ingest_resume and rely on it.
    assert ingest_edges == {True}


def test_parse_dispatch_edges_stay_lazy():
    """embedding_tasks -> uploads -> dispatch -> embedding_tasks is lazy at every leg.

    The first leg is a package import *inside* ``parse_resume_task``, so the static
    graph carries no module-scope ``embedding_tasks -> uploads`` edge; the other two
    are call-time imports. Together they are the pass's second cycle — only the
    laziness keeps it from being a load-time one.
    """
    edges = _collect_edges()

    embedding_targets = {target for target, _ in edges["app.embedding_tasks"]}
    assert "app.resume.uploads" not in embedding_targets, (
        "embedding_tasks must not import resume.uploads at module scope"
    )

    uploads_edges = {
        lazy for target, lazy in edges["app.resume.uploads"]
        if target == "app.tasks.dispatch"
    }
    assert uploads_edges == {True}, f"uploads -> dispatch edge lazy flags: {uploads_edges}"

    dispatch_edges = {
        lazy for target, lazy in edges["app.tasks.dispatch"]
        if target == "app.embedding_tasks"
    }
    assert dispatch_edges == {True}, f"dispatch -> embedding_tasks edge lazy flags: {dispatch_edges}"


def test_package_inits_are_import_free():
    """The three package __init__s must not eagerly import routers/services."""
    edges = _collect_edges()
    for package in ("app.recommendation", "app.interview", "app.learning"):
        relative = {target for target, _ in edges[package] if target.startswith(package)}
        assert relative == set(), f"{package} eagerly imports {sorted(relative)}"


def _fresh_import(code: str) -> subprocess.CompletedProcess:
    env = dict(os.environ)
    env["CI_SKIP_DB_VALIDATION"] = "true"
    env["SECRET_KEY"] = "test_secret_key_at_least_32_characters_long_for_signing_jwt"
    existing = env.get("PYTHONPATH")
    env["PYTHONPATH"] = str(BACKEND_ROOT) + (os.pathsep + existing if existing else "")
    return subprocess.run(
        [sys.executable, "-c", code],
        cwd=str(BACKEND_ROOT),
        env=env,
        capture_output=True,
        text=True,
        timeout=240,
    )


def test_leaf_scorer_import_does_not_pull_the_pipeline():
    """`temporal_scorer` is pure stdlib + ORM: no sklearn/onnxruntime/facade."""
    result = _fresh_import(
        "import sys\n"
        "import app.recommendation.scorers.temporal_scorer\n"
        "bad = [m for m in ('onnxruntime', 'sklearn', 'app.recommendation.service')\n"
        "       if m in sys.modules]\n"
        "assert not bad, f'leaf import pulled in: {bad}'\n"
    )
    assert result.returncode == 0, result.stderr


def test_monitored_modules_import_cleanly_in_a_fresh_interpreter():
    """Boot the app and the packages in a hostile order in a fresh process."""
    result = _fresh_import(
        "import app.main\n"
        "import app.learning\n"
        "import app.interview\n"
        "import app.recommendation\n"
        "import app.recommendation.service\n"
        "import app.recommendation.persistence\n"
        "import app.recommendation.ranking\n"
        "import app.recommendation.reranking\n"
        "import app.resume.file_type_router\n"
        "import app.resume.ingest\n"
        "import app.resume.signals\n"
        "import app.resume.uploads\n"
        "import app.embedding_tasks\n"
        "import app.tasks.dispatch\n"
    )
    assert result.returncode == 0, result.stderr


def test_public_facade_names_still_resolve_lazily():
    """PEP 562 __getattr__ keeps `from app.recommendation import X` working."""
    result = _fresh_import(
        "import sys\n"
        "from app.recommendation import (\n"
        "    RecommendationFacade, RecommendationService, get_recommendations,\n"
        ")\n"
        "assert callable(get_recommendations)\n"
        "assert RecommendationService.__mro__[1] is RecommendationFacade\n"
        "assert 'app.recommendation.service' in sys.modules\n"
    )
    assert result.returncode == 0, result.stderr
