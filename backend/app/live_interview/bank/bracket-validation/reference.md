---
time_complexity: O(N)
space_complexity: O(N)
summary: Push each opening bracket onto a stack and verify every closing bracket matches the top of the stack; ignore all non-bracket characters and confirm the stack is empty at the end.
edge_cases: Empty strings or strings with no brackets are balanced; an unexpected closer when the stack is empty returns `False`; unclosed openers at end-of-input return `False`.
---

## Approach & Intuition

Proper nesting follows a Last-In, First-Out (LIFO) discipline: the most recently opened bracket must be the next one closed.

Scan the input once from left to right:
1. When seeing `(`, `[`, or `{`, push it (or its expected closing partner) onto a stack.
2. When seeing `)`, `]`, or `}`, if the stack is empty or its top does not match, return `False` immediately.
3. Ignore every other character.
4. Return `True` if and only if the stack is empty after the scan.

## Complexity Analysis

- **Time complexity:** `O(N)` where `N` is the length of `text`.
- **Space complexity:** `O(N)` worst case when all characters are opening brackets.

## Key Edge Cases & Follow-ups

- **Crossed brackets:** `"([)]"` fails because `)` encounters `[` on top of the stack.
- **Unmatched openers or closers:** `"((("` fails the final `len(stack) == 0` check; `")"` fails immediately on an empty stack.
- **Real parsers:** When ignoring brackets inside string literals or comments, replace the raw character loop with a small state machine (normal / single-quote / double-quote / escape / comment) before feeding tokens to the bracket stack.
