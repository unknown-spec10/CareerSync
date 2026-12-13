"""Fixed-Capacity Ring Buffer test harness (Python).

Semantics under test:
- FIFO with fixed capacity; push on full returns False and stores nothing
- pop on empty is a miss (""); size() is always the live count
- memory stays fixed however many cycles run (the stress budget protects
  a naive pop(0)-on-a-list implementation)

The candidate's file (solution.py) must define `RingBuffer`.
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
    "fifo_order", "full_push_rejected", "wrap_around",
    "interleaved_ops", "empty_pop_miss", "stress_100k_ops",
]


def run_fifo(constructor) -> str:
    buf = constructor(3)
    for item in ("a", "b", "c"):
        if buf.push(item) is not True:
            return f"push({item!r}) on a non-full buffer must return True"
    for expected in ("a", "b", "c"):
        got = buf.pop()
        if got != expected:
            return f"pop() returned {got!r}, expected {expected!r}"
    if buf.pop() != "":
        return "pop() on an empty buffer must be a miss"
    if buf.size() != 0:
        return "size() after draining must be 0"
    return ""


def run_full_push(constructor) -> str:
    buf = constructor(2)
    buf.push("a")
    buf.push("b")
    if buf.push("c") is not False:
        return "push() on a full buffer must return False (no overwrite)"
    if buf.pop() != "a":
        return "a rejected push must not have dropped the oldest item"
    if buf.push("c") is not True:
        return "push() after a pop must succeed again"
    for expected in ("b", "c"):
        got = buf.pop()
        if got != expected:
            return f"pop() returned {got!r}, expected {expected!r}"
    return ""


def run_wrap(constructor) -> str:
    buf = constructor(2)
    for cycle in range(5):
        first, second = f"x{cycle}", f"y{cycle}"
        if buf.push(first) is not True or buf.push(second) is not True:
            return f"cycle {cycle}: pushes into a drained buffer must succeed"
        if buf.size() != 2:
            return f"cycle {cycle}: size() must be 2 when full"
        for expected in (first, second):
            got = buf.pop()
            if got != expected:
                return f"cycle {cycle}: pop() returned {got!r}, expected {expected!r}"
    return ""


def run_interleaved(constructor) -> str:
    buf = constructor(3)
    for i in range(9):
        item = f"i{i}"
        if buf.push(item) is not True:
            return f"push({item!r}) must succeed while below capacity"
        # From the second index on, every push is paired with a pop, so the
        # occupancy stabilises at two and the FIFO order stays checkable.
        if i >= 2:
            expected = f"i{i - 2}"
            got = buf.pop()
            if got != expected:
                return f"pop() returned {got!r}, expected {expected!r}"
    if buf.size() != 2:
        return f"size() must be 2 after the interleaving, got {buf.size()}"
    for expected in ("i7", "i8"):
        got = buf.pop()
        if got != expected:
            return f"pop() returned {got!r}, expected {expected!r}"
    return ""


def run_empty_pop(constructor) -> str:
    buf = constructor(2)
    if buf.pop() != "":
        return "pop() on a fresh empty buffer must be a miss"
    if buf.size() != 0:
        return "size() on a fresh buffer must be 0"
    return ""


def run_stress(constructor) -> float:
    buf = constructor(1000)
    started = time.perf_counter()
    for i in range(50000):
        if not buf.push(f"item-{i}"):
            return -1.0
        if buf.pop() == "":
            return -1.0
    return (time.perf_counter() - started) * 1000.0


RUNNERS = [
    ("fifo_order", run_fifo, None),
    ("full_push_rejected", run_full_push, None),
    ("wrap_around", run_wrap, None),
    ("interleaved_ops", run_interleaved, None),
    ("empty_pop_miss", run_empty_pop, None),
    ("stress_100k_ops", None, {"budget_ms": 400}),
]


def load_class(path: str):
    spec = importlib.util.spec_from_file_location("candidate_solution", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.RingBuffer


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
                 "error": "solution.py does not define a usable RingBuffer"}
            )
        finish()
        return

    for name, runner, stress in RUNNERS:
        started = time.perf_counter()
        error = ""
        try:
            if stress:
                ms = run_stress(constructor)
                if ms < 0:
                    error = "push/pop alternation failed at stress volume"
                elif ms > stress["budget_ms"]:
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
