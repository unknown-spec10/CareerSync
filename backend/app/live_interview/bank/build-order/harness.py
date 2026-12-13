"""Build Order from Dependencies test harness (Python).

Semantics under test:
- every step runs after its dependencies
- the alphabetically smallest ready step is scheduled next (deterministic)
- a dependency that is never a step of its own is ignored
- a dependency cycle returns an empty list

The candidate's file (solution.py) must define `build_order(pairs)`.
Structured results go to a random path in CADENCE_RESULT_PATH — never stdout.
The env var is scrubbed before candidate code loads and the process hard-exits
after writing, so no thread/atexit hook can overwrite the result.
"""

import contextlib
import importlib.util
import json
import os
import sys
import time
import traceback

CASE_IDS = [
    "linear_chain", "alphabetical_tiebreak", "cycle_returns_empty",
    "diamond_dependencies", "stress_3k_edges",
]

LINEAR = [
    # "stdlib" is only ever a dependency, never a step: ignored per rule 3.
    ([["app", "lib"], ["lib", "core"], ["core", "stdlib"]], ["core", "lib", "app"]),
    # "external" likewise: it blocks nothing.
    ([["app", "lib"], ["lib", "external"]], ["lib", "app"]),
    ([], []),
]

TIEBREAK = [
    # "ext" is only ever a dependency, never a step: ignored per rule 3.
    ([["b", "a"], ["c", "a"], ["a", "ext"]], ["a", "b", "c"]),
    # "m" likewise: it blocks nothing, and the ready steps order alphabetically.
    ([["z", "m"], ["y", "m"]], ["y", "z"]),
]

CYCLE = [
    ([["a", "b"], ["b", "a"]], []),
    ([["x", "y"], ["y", "z"], ["z", "x"]], []),
    ([["a", "b"], ["b", "c"], ["c", "b"]], []),
]

DIAMOND = [
    # "foundation" is external; a, b, c, d are the scheduled steps.
    ([["d", "b"], ["d", "c"], ["b", "a"], ["c", "a"], ["a", "foundation"]], ["a", "b", "c", "d"]),
]

STRESS = {"steps": 1500, "edges_per_step": 2, "budget_ms": 400}

CASES = [
    ("linear_chain", LINEAR, None),
    ("alphabetical_tiebreak", TIEBREAK, None),
    ("cycle_returns_empty", CYCLE, None),
    ("diamond_dependencies", DIAMOND, None),
    ("stress_3k_edges", None, STRESS),
]


def load_function(path: str):
    spec = importlib.util.spec_from_file_location("candidate_solution", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.build_order


def run_case(build_order, calls) -> str:
    for pairs, expected in calls:
        got = list(build_order([list(p) for p in pairs]) or [])
        if got != expected:
            return f"build_order returned {got!r}, expected {expected!r}"
    return ""


def run_stress(build_order, steps: int, edges_per_step: int) -> float:
    import random

    rng = random.Random(20261213)
    pairs = []
    for i in range(steps):
        step = f"step-{i:05d}"
        for _ in range(edges_per_step):
            dep = f"step-{rng.randrange(max(1, i)):05d}"
            pairs.append([step, dep])
    started = time.perf_counter()
    build_order(pairs)
    return (time.perf_counter() - started) * 1000.0


def main() -> None:
    # Scrub the secret path and bind the primitives BEFORE loading candidate code.
    result_path = os.environ.pop("CADENCE_RESULT_PATH", None)
    if not result_path:
        raise RuntimeError("CADENCE_RESULT_PATH is required")
    write = open
    dumps = json.dumps
    hard_exit = os._exit
    solution_path = "/work/solution.py"

    results = {"passed": 0, "failed": 0, "cases": []}

    def finish() -> None:
        with write(result_path, "w", encoding="utf-8") as fh:
            fh.write(dumps(results))
        for stream in (sys.stdout, sys.stderr):  # os._exit skips normal flushing
            with contextlib.suppress(Exception):
                stream.flush()
        hard_exit(0)  # no atexit hooks, no non-daemon threads after this point

    try:
        build_order = load_function(solution_path)
    except Exception:
        for name in CASE_IDS:
            results["failed"] += 1
            results["cases"].append(
                {"name": name, "passed": False,
                 "error": "solution.py does not define a usable build_order"}
            )
        finish()
        return

    for name, calls, stress in CASES:
        started = time.perf_counter()
        error = ""
        try:
            if stress:
                ms = run_stress(build_order, stress["steps"], stress["edges_per_step"])
                if ms > stress["budget_ms"]:
                    error = f"{ms:.0f}ms exceeds the {stress['budget_ms']}ms budget"
            else:
                error = run_case(build_order, calls)
        except Exception:
            error = traceback.format_exc(limit=2).strip().splitlines()[-1]
        ok = not error
        results["passed" if ok else "failed"] += 1
        results["cases"].append(
            {"name": name, "passed": ok, "error": error,
             "ms": round((time.perf_counter() - started) * 1000)}
        )
    finish()


if __name__ == "__main__":
    main()
