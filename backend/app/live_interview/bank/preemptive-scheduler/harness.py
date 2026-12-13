"""Preemptive Priority Scheduler Timeline test harness (Python).

Semantics under test:
- highest priority among arrived, unfinished tasks runs each unit
- ties break by earlier start, then alphabetically smaller id
- consecutive units by the same task merge into one output segment
- idle gaps emit nothing

The candidate's file (solution.py) must define `timeline(tasks)`.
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
    "single_task_segment", "priority_preempts", "tie_earlier_then_alpha",
    "idle_gap_skipped", "stress_2k_units",
]


def _t(task_id, start, duration, priority):
    return {"id": task_id, "start": start, "duration": duration, "priority": priority}


def _norm(got):
    return [(str(i), int(u)) for i, u in (got or [])]


def run_case(timeline, tasks, expected) -> str:
    got = _norm(timeline([dict(t) for t in tasks]))
    if got != expected:
        return f"timeline returned {got!r}, expected {expected!r}"
    return ""


def run_single(timeline) -> str:
    return run_case(timeline, [_t("a", 0, 4, 1)], [("a", 4)])


def run_preempt(timeline) -> str:
    return run_case(
        timeline,
        [_t("a", 0, 5, 1), _t("b", 2, 2, 2)],
        [("a", 2), ("b", 2), ("a", 3)],
    )


def run_ties(timeline) -> str:
    error = run_case(
        timeline,
        # 'b' arrived earlier: it keeps the CPU despite the alphabet.
        [_t("b", 0, 2, 1), _t("a", 3, 2, 1)],
        [("b", 2), ("a", 2)],
    )
    if error:
        return error
    return run_case(
        timeline,
        # Same start, same priority: alphabetically smaller id first.
        [_t("d", 0, 1, 1), _t("c", 0, 1, 1)],
        [("c", 1), ("d", 1)],
    )


def run_idle(timeline) -> str:
    return run_case(timeline, [_t("a", 5, 2, 1)], [("a", 2)])


def run_stress(timeline) -> float:
    tasks = []
    for i in range(300):
        tasks.append(_t(
            f"t-{i:03d}",
            start=(i * 7919) % 1000,
            duration=(i * 31) % 10 + 1,
            priority=(i * 104729) % 50,
        ))
    started = time.perf_counter()
    timeline(tasks)
    return (time.perf_counter() - started) * 1000.0


RUNNERS = [
    ("single_task_segment", run_single, None),
    ("priority_preempts", run_preempt, None),
    ("tie_earlier_then_alpha", run_ties, None),
    ("idle_gap_skipped", run_idle, None),
    ("stress_2k_units", None, {"budget_ms": 400}),
]


def load_function(path: str):
    spec = importlib.util.spec_from_file_location("candidate_solution", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.timeline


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
        timeline = load_function(solution_path)
    except Exception:
        for name in CASE_IDS:
            results["failed"] += 1
            results["cases"].append(
                {"name": name, "passed": False,
                 "error": "solution.py does not define a usable timeline"}
            )
        finish()
        return

    for name, runner, stress in RUNNERS:
        started = time.perf_counter()
        error = ""
        try:
            if stress:
                ms = run_stress(timeline)
                if ms > stress["budget_ms"]:
                    error = f"{ms:.0f}ms exceeds the {stress['budget_ms']}ms budget"
            else:
                error = runner(timeline)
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
