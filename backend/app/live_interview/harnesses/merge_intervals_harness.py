"""Merge Intervals test harness (Python).

Semantics under test:
- overlapping and touching intervals merge ([1,3]+[3,5] -> [1,5])
- contained intervals disappear; output is sorted with no overlaps
- empty input returns empty

The candidate's file (solution.py) must define `merge(intervals)`.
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
    "overlapping_pair", "touching_merges", "unsorted_input", "contained_dropped",
    "empty_input", "single_point", "stress_5k_intervals",
]

# (input, expected) — expected is sorted, merged, non-overlapping
CASES = [
    ("overlapping_pair", ([[1, 3], [2, 6]], [[1, 6]])),
    ("touching_merges", ([[1, 3], [3, 5]], [[1, 5]])),
    ("unsorted_input", ([[5, 7], [1, 3], [2, 6], [8, 10]], [[1, 7], [8, 10]])),
    ("contained_dropped", ([[1, 10], [2, 3], [4, 5]], [[1, 10]])),
    ("empty_input", ([], [])),
    ("single_point", ([[7, 7]], [[7, 7]])),
]

STRESS = {"count": 5000, "budget_ms": 400}


def load_fn(path: str):
    spec = importlib.util.spec_from_file_location("candidate_solution", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.merge


def normalize(x) -> list:
    return sorted([list(iv) for iv in x])


def run_case(fn, given, expected) -> str:
    got = fn([list(iv) for iv in given])
    if normalize(got) != normalize(expected):
        return f"merge returned {got}, expected {expected}"
    return ""


def reference_merge(intervals):
    out = []
    for s, e in sorted(intervals):
        if out and s <= out[-1][1]:
            out[-1][1] = max(out[-1][1], e)
        else:
            out.append([s, e])
    return out


def run_stress(fn, count: int) -> str:
    intervals = []
    for i in range(count):
        s = (i * 2654435761) % 100000
        intervals.append([s, s + (i % 300)])
    started = time.perf_counter()
    got = fn(intervals)
    ms = (time.perf_counter() - started) * 1000.0
    if normalize(got) != normalize(reference_merge(intervals)):
        return "stress output differs from the reference merge"
    if ms > STRESS["budget_ms"]:
        return f"{ms:.0f}ms exceeds the {STRESS['budget_ms']}ms budget"
    return ""


def main() -> None:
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
        hard_exit(0)

    try:
        fn = load_fn(solution_path)
    except Exception:
        for name in CASE_IDS:
            results["failed"] += 1
            results["cases"].append(
                {"name": name, "passed": False,
                 "error": "solution.py does not define a usable merge"}
            )
        finish()
        return

    for name, (given, expected) in CASES:
        started = time.perf_counter()
        try:
            error = run_case(fn, given, expected)
        except Exception:
            error = traceback.format_exc(limit=2).strip().splitlines()[-1]
        ok = not error
        results["passed" if ok else "failed"] += 1
        results["cases"].append(
            {"name": name, "passed": ok, "error": error,
             "ms": round((time.perf_counter() - started) * 1000)}
        )

    try:
        error = run_stress(fn, STRESS["count"])
    except Exception:
        error = traceback.format_exc(limit=2).strip().splitlines()[-1]
    ok = not error
    results["passed" if ok else "failed"] += 1
    results["cases"].append({"name": "stress_5k_intervals", "passed": ok, "error": error})

    finish()


if __name__ == "__main__":
    main()
