"""Top Words in Text test harness (Python).

Semantics under test:
- words are maximal alphanumeric runs of the LOWERCASED text
- counts accumulate across all lines
- sort by count descending, ties alphabetical (word ascending)
- fewer than n distinct words returns all of them

The candidate's file (solution.py) must define `top_words(lines, n)`.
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

CASE_IDS = ["basic_counts", "ties_alpha_order", "normalization", "empty_input"]

BASIC = (
    ["The cat and the dog", "the cat"],
    2,
    [("the", 3), ("cat", 2)],
)

TIES = (
    ["b a b a c"],
    3,
    [("a", 2), ("b", 2), ("c", 1)],
)

NORMALIZATION = (
    ["Hello, HELLO! hello?", "World."],
    5,
    [("hello", 3), ("world", 1)],
)

EMPTY = ([], 3, [])

CASES = [
    ("basic_counts", BASIC),
    ("ties_alpha_order", TIES),
    ("normalization", NORMALIZATION),
    ("empty_input", EMPTY),
]


def load_function(path: str):
    spec = importlib.util.spec_from_file_location("candidate_solution", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.top_words


def run_case(top_words, lines, n, expected) -> str:
    got = top_words(list(lines), n)
    try:
        normalized = [(str(w), int(c)) for w, c in got]
    except Exception:
        return f"top_words returned {got!r}, expected (word, count) pairs"
    if normalized != expected:
        return f"top_words returned {normalized!r}, expected {expected!r}"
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
        top_words = load_function(solution_path)
    except Exception:
        for name in CASE_IDS:
            results["failed"] += 1
            results["cases"].append(
                {"name": name, "passed": False,
                 "error": "solution.py does not define a usable top_words"}
            )
        finish()
        return

    for name, (lines, n, expected) in CASES:
        started = time.perf_counter()
        error = ""
        try:
            error = run_case(top_words, lines, n, expected)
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
