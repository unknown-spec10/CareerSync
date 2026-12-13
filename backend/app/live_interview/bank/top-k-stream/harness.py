"""Top-K Items in a Stream test harness (Python).

Semantics under test:
- top() returns the k most frequent items, most frequent first
- ties break alphabetically; fewer than k distinct items returns all
- the answer reflects the counts at the moment top() is called

The candidate's file (solution.py) must define `TopK`.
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

CASE_IDS = ["basic_ranking", "ties_alpha", "late_comer_rises", "growing_counts", "stress_20k_observes"]

BASIC = (2, ["a", "a", "b", "c"], ["a", "b"])

TIES = (3, ["b", "a", "c"], ["a", "b", "c"])

LATE_COMER = (1, ["a", "b", "b"], ["b"])

GROWING = (2, ["a", "b", "b", "c", "c", "c"], ["c", "b"])

STRESS = {"items": 2000, "per": 10, "k": 100, "budget_ms": 400}

CASES = [
    ("basic_ranking", BASIC, None),
    ("ties_alpha", TIES, None),
    ("late_comer_rises", LATE_COMER, None),
    ("growing_counts", GROWING, None),
    ("stress_20k_observes", None, STRESS),
]


def load_class(path: str):
    spec = importlib.util.spec_from_file_location("candidate_solution", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.TopK


def run_case(constructor, k, observes, expected) -> str:
    topk = constructor(k)
    for item in observes:
        topk.observe(item)
    got = list(topk.top() or [])
    if got != expected:
        return f"top() returned {got!r}, expected {expected!r}"
    return ""


def run_stress(constructor, items: int, per: int, k: int) -> float:
    topk = constructor(k)
    started = time.perf_counter()
    for i in range(items):
        item = f"item-{i}"
        for _ in range(per):
            topk.observe(item)
    elapsed = (time.perf_counter() - started) * 1000.0
    topk.top()  # one final query: a per-observe re-rank is what blows the budget
    return elapsed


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
        constructor = load_class(solution_path)
    except Exception:
        for name in CASE_IDS:
            results["failed"] += 1
            results["cases"].append(
                {"name": name, "passed": False,
                 "error": "solution.py does not define a usable TopK"}
            )
        finish()
        return

    for name, case, stress in CASES:
        started = time.perf_counter()
        error = ""
        try:
            if stress:
                ms = run_stress(constructor, stress["items"], stress["per"], stress["k"])
                if ms > stress["budget_ms"]:
                    error = f"{ms:.0f}ms exceeds the {stress['budget_ms']}ms budget"
            else:
                error = run_case(constructor, *case)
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
