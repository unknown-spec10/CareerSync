"""Bracket Sequence Validation test harness (Python).

Semantics under test:
- only (), [], {} matter; every other character is ignored
- same-type closing, properly nested
- an unmatched closer or a never-closed opener is unbalanced

The candidate's file (solution.py) must define `is_balanced`.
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

CASE_IDS = ["mixed_nested", "wrong_closing_order", "unmatched_brackets", "ignores_other_chars"]

MIXED_NESTED = [
    ("{[()()]}", True),
    ("a(b[c]d)e", True),
    ("{[()()]}", True),
]

WRONG_ORDER = [
    ("([)]", False),
    ("{[}]", False),
    ("{(})", False),
]

UNMATCHED = [
    (")", False),
    ("(((", False),
    ("}", False),
    ("([{]}", False),
]

IGNORES_OTHER = [
    ("no brackets here", True),
    ("", True),
    ("()[]{}", True),
    ("x)y(", False),
]

CASES = [
    ("mixed_nested", MIXED_NESTED),
    ("wrong_closing_order", WRONG_ORDER),
    ("unmatched_brackets", UNMATCHED),
    ("ignores_other_chars", IGNORES_OTHER),
]


def load_function(path: str):
    spec = importlib.util.spec_from_file_location("candidate_solution", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.is_balanced


def run_case(is_balanced, calls) -> str:
    for text, expected in calls:
        got = bool(is_balanced(text))
        if got != expected:
            return f"is_balanced({text!r}) returned {got}, expected {expected}"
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
        is_balanced = load_function(solution_path)
    except Exception:
        for name in CASE_IDS:
            results["failed"] += 1
            results["cases"].append(
                {"name": name, "passed": False,
                 "error": "solution.py does not define a usable is_balanced"}
            )
        finish()
        return

    for name, calls in CASES:
        started = time.perf_counter()
        error = ""
        try:
            error = run_case(is_balanced, calls)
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
