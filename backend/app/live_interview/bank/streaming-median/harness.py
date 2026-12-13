"""Running Median of a Stream test harness (Python).

Semantics under test:
- median() is the middle value (odd count) or the mean of the two middle
  values (even count), reflecting all observations so far
- duplicates and negatives count like any other value

The candidate's file (solution.py) must define `MedianStream`.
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
    "odd_median", "even_median", "running_median",
    "duplicates_and_negatives", "stress_20k_observes",
]

EPS = 1e-9


def _check(got, expected) -> str:
    try:
        value = float(got)
    except (TypeError, ValueError):
        return f"median() returned {got!r}, expected a number"
    if abs(value - expected) > EPS:
        return f"median() returned {value!r}, expected {expected!r}"
    return ""


def run_odd(constructor) -> str:
    stream = constructor()
    for value in (5, 1, 3):
        stream.observe(value)
    return _check(stream.median(), 3.0)


def run_even(constructor) -> str:
    stream = constructor()
    for value in (1, 2, 3, 4):
        stream.observe(value)
    return _check(stream.median(), 2.5)


def run_running(constructor) -> str:
    stream = constructor()
    steps = [
        (2, 2.0),
        (10, 6.0),
        (1, 2.0),
        (8, 5.0),
    ]
    for value, expected in steps:
        stream.observe(value)
        error = _check(stream.median(), expected)
        if error:
            return error
    return ""


def run_duplicates(constructor) -> str:
    stream = constructor()
    for value in (-5, -5, 7, 7):
        stream.observe(value)
    return _check(stream.median(), 1.0)


def run_stress(constructor) -> float:
    stream = constructor()
    state = 123456789
    started = time.perf_counter()
    for i in range(20000):
        state = (1103515245 * state + 12345) % (2 ** 31)
        stream.observe((state % 20001) - 10000)
        if i % 1000 == 999:
            stream.median()
    return (time.perf_counter() - started) * 1000.0


RUNNERS = [
    ("odd_median", run_odd, None),
    ("even_median", run_even, None),
    ("running_median", run_running, None),
    ("duplicates_and_negatives", run_duplicates, None),
    ("stress_20k_observes", None, {"budget_ms": 400}),
]


def load_class(path: str):
    spec = importlib.util.spec_from_file_location("candidate_solution", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.MedianStream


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
                 "error": "solution.py does not define a usable MedianStream"}
            )
        finish()
        return

    for name, runner, stress in RUNNERS:
        started = time.perf_counter()
        error = ""
        try:
            if stress:
                ms = run_stress(constructor)
                if ms > stress["budget_ms"]:
                    error = f"{ms:.0f}ms exceeds the {stress['budget_ms']}ms budget"
            else:
                error = runner(constructor)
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
