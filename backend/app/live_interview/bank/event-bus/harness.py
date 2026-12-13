"""Pub/Sub Event Bus test harness (Python).

Semantics under test:
- handlers run in subscription order; emit returns how many were invoked
- a raising handler does not stop later handlers and emit itself never raises
- unsubscribe is idempotent and stops future invocations
- once() removes its handler after the first invocation

The candidate's file (solution.py) must define `EventBus`.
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
    "ordered_delivery", "error_isolation", "unsubscribe_stops_calls",
    "once_auto_removes", "unknown_event_zero",
]


def load_class(path: str):
    spec = importlib.util.spec_from_file_location("candidate_solution", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.EventBus


def run_ordered(EventBus) -> str:
    bus = EventBus()
    calls = []
    bus.subscribe("tick", lambda payload: calls.append("h1"))
    bus.subscribe("tick", lambda payload: calls.append("h2"))
    count = bus.emit("tick", {"n": 1})
    if calls != ["h1", "h2"]:
        return f"handlers ran in order {calls!r}, expected ['h1', 'h2']"
    if count != 2:
        return f"emit returned {count!r}, expected 2"
    return ""


def run_error_isolation(EventBus) -> str:
    bus = EventBus()
    calls = []

    def boom(payload):
        raise RuntimeError("handler exploded")

    bus.subscribe("tick", boom)
    bus.subscribe("tick", lambda payload: calls.append("after"))
    count = bus.emit("tick", None)  # must not raise
    if "after" not in calls:
        return "the handler after the raising one was never invoked"
    if count != 2:
        return f"emit returned {count!r}, expected 2 (the raising handler still counts)"
    return ""


def run_unsubscribe(EventBus) -> str:
    bus = EventBus()
    calls = []
    off = bus.subscribe("tick", lambda payload: calls.append("h"))
    off()
    off()  # idempotent
    count = bus.emit("tick", None)
    if calls:
        return "an unsubscribed handler was still invoked"
    if count != 0:
        return f"emit returned {count!r}, expected 0"
    return ""


def run_once(EventBus) -> str:
    bus = EventBus()
    calls = []
    bus.once("tick", lambda payload: calls.append("once"))
    bus.subscribe("tick", lambda payload: calls.append("always"))
    bus.emit("tick", None)
    bus.emit("tick", None)
    if calls != ["once", "always", "always"]:
        return f"calls were {calls!r}, expected ['once', 'always', 'always']"
    second = bus.emit("tick", None)
    if second != 1:
        return f"second/third emit returned {second!r}, expected 1 after once() removed its handler"
    return ""


def run_unknown(EventBus) -> str:
    bus = EventBus()
    count = bus.emit("nobody-subscribed", None)
    if count != 0:
        return f"emit returned {count!r}, expected 0 for an unknown event"
    return ""


RUNNERS = [
    ("ordered_delivery", run_ordered),
    ("error_isolation", run_error_isolation),
    ("unsubscribe_stops_calls", run_unsubscribe),
    ("once_auto_removes", run_once),
    ("unknown_event_zero", run_unknown),
]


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
                 "error": "solution.py does not define a usable EventBus"}
            )
        finish()
        return

    for name, runner in RUNNERS:
        started = time.perf_counter()
        error = ""
        try:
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
