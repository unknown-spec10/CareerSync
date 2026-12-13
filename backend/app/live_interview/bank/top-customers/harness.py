"""Top Customers by Revenue test harness (Python).

Semantics under test:
- total per customer = sum(quantity * unit price) over their rows
- an order for an item with no price row is dropped; a customer seen only
  in dropped rows never appears
- sort by total descending, ties alphabetically; k caps the list

The candidate's file (solution.py) must define `top_customers(orders, prices, k)`.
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

CASE_IDS = ["basic_join", "ties_alpha", "unknown_items_dropped", "empty_input"]

BASIC = (
    [["ann", "apple", 2], ["bob", "apple", 1], ["ann", "pear", 1]],
    {"apple": 10, "pear": 5},
    2,
    [("ann", 25), ("bob", 10)],
)

BASIC_K_OVER = (BASIC[0], BASIC[1], 5, BASIC[3])  # fewer than k returns all

TIES = (
    [["b", "x", 1], ["a", "x", 1]],
    {"x": 5},
    2,
    [("a", 5), ("b", 5)],
)

UNKNOWN = (
    [["ann", "apple", 1], ["ann", "ghost", 3], ["zed", "ghost", 9]],
    {"apple": 7},
    5,
    [("ann", 7)],  # zed appears only in dropped rows
)

EMPTY = ([], {}, 3, [])

CASES = [
    ("basic_join", BASIC),
    ("ties_alpha", TIES),
    ("unknown_items_dropped", UNKNOWN),
    ("empty_input", EMPTY),
]


def load_function(path: str):
    spec = importlib.util.spec_from_file_location("candidate_solution", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.top_customers


def run_case(top_customers, orders, prices, k, expected) -> str:
    got = top_customers([list(o) for o in orders], dict(prices), k)
    try:
        normalized = [(str(c), int(t)) for c, t in got]
    except Exception:
        return f"top_customers returned {got!r}, expected (customer, total) pairs"
    if normalized != expected:
        return f"top_customers returned {normalized!r}, expected {expected!r}"
    return ""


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
        top_customers = load_function(solution_path)
    except Exception:
        for name in CASE_IDS:
            results["failed"] += 1
            results["cases"].append(
                {"name": name, "passed": False,
                 "error": "solution.py does not define a usable top_customers"}
            )
        finish()
        return

    for name, case in CASES:
        started = time.perf_counter()
        error = ""
        try:
            error = run_case(top_customers, *case)
            if not error and name == "basic_join":
                # k larger than the customer count returns all of them.
                error = run_case(top_customers, *BASIC_K_OVER)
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
