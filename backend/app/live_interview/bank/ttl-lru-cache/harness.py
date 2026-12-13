"""LRU Cache with TTL Eviction test harness (Python).

Semantics under test:
- at most capacity entries; new-key insert at capacity evicts the least
  recently used (an expired entry is never recent)
- expired at query time (now - put_now >= ttl) is a miss, never a refresh
- put on an existing key updates value+ttl and refreshes recency, never evicts

The candidate's file (solution.py) must define `TTLCache`.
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
    "basic_ttl_miss", "lru_evicts_least_recent", "expired_frees_slot",
    "put_refreshes_ttl_and_recency", "capacity_one", "stress_20k_ops",
]


def run_basic(constructor) -> str:
    cache = constructor(3)
    cache.put("a", "A", 10, 0)
    if cache.get("a", 5) != "A":
        return "get('a', 5) should be a live hit"
    if cache.get("a", 10) != "":
        return "get('a', 10) should be a miss: age 10 >= ttl 10"
    if cache.get("a", 15) != "":
        return "an expired entry must not resurrect"
    return ""


def run_lru(constructor) -> str:
    cache = constructor(2)
    cache.put("a", "A", 100, 0)
    cache.put("b", "B", 100, 1)
    if cache.get("a", 2) != "A":
        return "get('a', 2) should hit and refresh recency"
    cache.put("c", "C", 100, 3)  # at capacity: 'b' is the least recent
    checks = [("b", ""), ("a", "A"), ("c", "C")]
    for key, expected in checks:
        got = cache.get(key, 4)
        if got != expected:
            return f"get({key!r}, 4) returned {got!r}, expected {expected!r}"
    return ""


def run_expired_frees(constructor) -> str:
    cache = constructor(1)
    cache.put("a", "A", 5, 0)
    cache.put("b", "B", 100, 10)  # 'a' expired: its slot must be reusable
    if cache.get("b", 11) != "B":
        return "the expired entry's slot was not reused"
    if cache.get("a", 11) != "":
        return "the expired entry must be gone"
    return ""


def run_put_refreshes(constructor) -> str:
    cache = constructor(2)
    cache.put("a", "A1", 10, 0)
    cache.put("a", "A2", 20, 5)  # existing key: update + refresh, no eviction
    if cache.get("a", 24) != "A2":
        return "the later put's ttl must apply (age 19 < 20)"
    if cache.get("a", 25) != "":
        return "age 20 >= ttl 20 must be a miss"
    return ""


def run_capacity_one(constructor) -> str:
    cache = constructor(1)
    cache.put("a", "A", 100, 0)
    cache.put("b", "B", 100, 1)  # 'a' evicted
    if cache.get("a", 2) != "":
        return "capacity-one eviction did not remove the older key"
    if cache.get("b", 2) != "B":
        return "capacity-one eviction did not keep the newer key"
    return ""


def run_stress(constructor) -> float:
    # 200 keys cycling through a 50-slot cache: every round evicts, and the
    # 20k put/get pairs stay O(1) for a ring/ordered-map design.
    cache = constructor(50)
    started = time.perf_counter()
    for round_index in range(10):
        now = float(round_index)
        for i in range(200):
            key = f"key-{i}"
            cache.put(key, "v", 5.0, now)
            cache.get(key, now)
    return (time.perf_counter() - started) * 1000.0


RUNNERS = [
    ("basic_ttl_miss", run_basic, None),
    ("lru_evicts_least_recent", run_lru, None),
    ("expired_frees_slot", run_expired_frees, None),
    ("put_refreshes_ttl_and_recency", run_put_refreshes, None),
    ("capacity_one", run_capacity_one, None),
    ("stress_20k_ops", None, {"budget_ms": 400}),
]


def load_class(path: str):
    spec = importlib.util.spec_from_file_location("candidate_solution", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.TTLCache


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
                 "error": "solution.py does not define a usable TTLCache"}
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
