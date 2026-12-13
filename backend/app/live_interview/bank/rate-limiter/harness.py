"""Rate Limiter test harness (Python).

Semantics under test:
- at most 5 admitted requests per client in any 60-second sliding window (t-60, t]
- rejected requests are NOT stored: they never reset or extend the window
- timestamps arrive non-decreasing per client; duplicates are separate requests

The candidate's file (solution.py) must define `RateLimiter`.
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

CASE_IDS = ["basic_burst", "sliding_eviction", "rejects_not_stored", "stress_20k_ops"]

BURST = [("a", float(t), True) for t in (1, 2, 3, 4, 5)] + [("a", 6.0, False)]

SLIDING = [
    ("a", 0.0, True),
    ("a", 10.0, True),
    ("a", 20.0, True),
    ("a", 30.0, True),
    ("a", 40.0, True),
    ("a", 50.0, False),  # 5 admitted inside (t-60, t]
    ("a", 60.5, True),  # the request at t=0 has slid out of the window
    ("a", 61.0, False),  # 5 admitted again
]

REJECTS_NOT_STORED = [("b", float(t), True) for t in (1, 2, 3, 4, 5)] + [
    ("b", 6.0, False),
    ("b", 7.0, False),
    ("b", 8.0, False),
    ("b", 61.0, True),  # if rejects were stored, these would still block
    ("b", 62.0, True),
    ("b", 62.5, False),
]

STRESS = {"clients": 2000, "per": 10, "budget_ms": 400}

CASES = [
    ("basic_burst", BURST, None),
    ("sliding_eviction", SLIDING, None),
    ("rejects_not_stored", REJECTS_NOT_STORED, None),
    ("stress_20k_ops", None, STRESS),
]


def load_class(path: str):
    spec = importlib.util.spec_from_file_location("candidate_solution", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.RateLimiter


def run_calls(constructor, calls) -> str:
    rl = constructor()
    for client, ts, expected in calls:
        got = bool(rl.allow(client, ts))
        if got != expected:
            return f"allow('{client}', {ts}) returned {got}, expected {expected}"
    return ""


def run_stress(constructor, clients: int, per: int) -> float:
    rl = constructor()
    started = time.perf_counter()
    for c in range(clients):
        cid = f"client-{c}"
        for i in range(per):
            rl.allow(cid, i * 3.0)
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
        constructor = load_class(solution_path)
    except Exception:
        for name in CASE_IDS:
            results["failed"] += 1
            results["cases"].append(
                {"name": name, "passed": False,
                 "error": "solution.py does not define a usable RateLimiter"}
            )
        finish()
        return

    for name, calls, stress in CASES:
        started = time.perf_counter()
        error = ""
        try:
            if stress:
                ms = run_stress(constructor, stress["clients"], stress["per"])
                if ms > stress["budget_ms"]:
                    error = f"{ms:.0f}ms exceeds the {stress['budget_ms']}ms budget"
            else:
                error = run_calls(constructor, calls)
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
