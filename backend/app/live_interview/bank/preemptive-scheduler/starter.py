def timeline(tasks: list[dict]) -> list[tuple[str, int]]:
    """Execution segments [id, units] for a single preemptive CPU.

    Each task: {"id": str, "start": int, "duration": int >= 1,
    "priority": int}. Higher priority wins; ties break by earlier
    start, then alphabetically smaller id. Consecutive units by the
    same task merge into one segment; idle gaps emit nothing.
    """
    # your code here
    return []
