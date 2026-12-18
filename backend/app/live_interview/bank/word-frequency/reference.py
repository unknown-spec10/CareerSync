from collections import Counter
import re

_WORD_RE = re.compile(r"[a-z0-9]+")


def top_words(lines: list[str], n: int) -> list[tuple[str, int]]:
    """The n most frequent words as (word, count), ties alphabetical."""
    if n <= 0 or not lines:
        return []
    counts: Counter[str] = Counter()
    for line in lines:
        counts.update(_WORD_RE.findall(line.lower()))
    ranked = sorted(counts.items(), key=lambda item: (-item[1], item[0]))
    return ranked[:n]
