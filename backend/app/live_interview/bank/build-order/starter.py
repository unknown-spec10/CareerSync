def build_order(pairs: list[list[str]]) -> list[str]:
    """A valid execution order for [step, depends_on] pairs.

    Dependencies run first; the alphabetically smallest ready step is
    scheduled next, so the output is deterministic. A cycle returns [].
    """
    # your code here
    return []
