"""LRU Cache test harness (Python).

Semantics under test:
- get refreshes recency; put on an existing key updates + refreshes (not a new insert)
- put of a NEW key at capacity evicts the least recently used
- get on a missing key returns -1 without changing order
- O(1) amortized for both operations

The candidate's file (solution.py) must define `LRUCache`.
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
    "basic_eviction", "update_refreshes", "get_refreshes", "capacity_one",
    "stress_20k_ops",
]

# step: ("new", capacity) | ("put", key, value) | ("get", key, expected)
BASIC_EVICTION = [
    ("new", 2),
    ("put", 1, 1), ("put", 2, 2),
    ("get", 1, 1),
    ("put", 3, 3),
    ("get", 2, -1), ("get", 3, 3), ("get", 1, 1),
]

UPDATE_REFRESHES = [
    ("new", 2),
    ("put", 1, 1), ("put", 2, 2),
    ("put", 1, 10),  # update refreshes key 1, does not count as new insert
    ("put", 3, 3),   # evicts key 2, not key 1
    ("get", 1, 10), ("get", 2, -1),
]

GET_REFRESHES = [
    ("new", 2),
    ("put", 1, 1), ("put", 2, 2),
    ("get", 1, 1),   # key 1 becomes most recent
    ("put", 3, 3),   # evicts key 2
    ("get", 2, -1), ("get", 1, 1),
]

CAPACITY_ONE = [
    ("new", 1),
    ("put", 1, 1), ("put", 2, 2),
    ("get", 1, -1), ("get", 2, 2),
]

STRESS = {"keys": 500, "capacity": 100, "ops": 20000, "budget_ms": 400}

CASES = [
    ("basic_eviction", BASIC_EVICTION, None),
    ("update_refreshes", UPDATE_REFRESHES, None),
    ("get_refreshes", GET_REFRESHES, None),
    ("capacity_one", CAPACITY_ONE, None),
    ("stress_20k_ops", None, STRESS),
]


def load_class(path: str):
    spec = importlib.util.spec_from_file_location("candidate_solution", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.LRUCache


def run_script(cls, script) -> str:
    cache = None
    for step in script:
        if step[0] == "new":
            cache = cls(step[1])
        elif step[0] == "put":
            cache.put(step[1], step[2])
        else:
            got = cache.get(step[1])
            if got != step[2]:
                return f"get({step[1]}) returned {got}, expected {step[2]}"
    return ""


def run_stress(cls, keys: int, capacity: int, ops: int) -> float:
    cache = cls(capacity)
    started = time.perf_counter()
    for i in range(ops):
        key = (i * 37) % keys
        if i % 3 == 0:
            cache.get(key)
        else:
            cache.put(key, i)
    return (time.perf_counter() - started) * 1000.0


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
        cls = load_class(solution_path)
    except Exception:
        for name in CASE_IDS:
            results["failed"] += 1
            results["cases"].append(
                {"name": name, "passed": False,
                 "error": "solution.py does not define a usable LRUCache"}
            )
        finish()
        return

    for name, script, stress in CASES:
        started = time.perf_counter()
        error = ""
        try:
            if stress:
                ms = run_stress(cls, stress["keys"], stress["capacity"], stress["ops"])
                if ms > stress["budget_ms"]:
                    error = f"{ms:.0f}ms exceeds the {stress['budget_ms']}ms budget"
            else:
                error = run_script(cls, script)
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
