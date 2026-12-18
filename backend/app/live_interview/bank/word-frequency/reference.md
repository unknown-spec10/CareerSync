---
time_complexity: O(T + U log U)
space_complexity: O(U)
summary: Tokenize each lowercased line into maximal alphanumeric runs, accumulate frequencies in a hash map, and rank by count descending then word ascending.
edge_cases: Empty lines or `n <= 0` return `[]`; punctuation and casing are normalized so `Hello` and `HELLO!` merge; fewer than `n` distinct words returns all distinct words.
---

## Approach & Intuition

Break the problem into two clean stages:
1. **Normalize & count:** Scan every character across all lines (or match `[a-z0-9]+` on lowercased lines) to extract maximal alphanumeric tokens and increment their counts in a hash map.
2. **Rank deterministically:** Sort the `(word, count)` pairs with key `(-count, word)` (or maintain a size-`n` min-heap when `n << U`) and take the first `n` entries.

## Complexity Analysis

- **Time complexity:** `O(T + U log U)` where `T` is total input characters and `U` is the number of unique words (`O(T + U log n)` with a bounded min-heap when `n` is small).
- **Space complexity:** `O(U)` to store the frequency table.

## Key Edge Cases & Follow-ups

- **Deterministic tie-breaking:** Equal counts must break alphabetically (`word` ascending) so repeated runs produce identical output.
- **Tokenizer boundaries:** Underscores and punctuation split tokens because words are strictly alphanumeric runs (`[a-z0-9]+`).
- **Large corpora:** When `U` is huge and `n` is small, use a size-`n` heap (`heapq.nsmallest` with `(-count, word)`) or `std::partial_sort` to avoid sorting all `U` entries.
