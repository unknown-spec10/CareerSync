## Top Words in Text

Given a list of text lines, return the **n most frequent words** as
`[word, count]` pairs.

**Interface:** `top_words(lines, n) -> list of (word, count)`

Rules:
1. A word is a maximal run of letters and digits in the **lowercased** text —
   punctuation and whitespace are separators, and case never matters
   (`Hello` and `HELLO!` are the same word).
2. Counts accumulate across all lines.
3. Sort by count descending; ties break **alphabetically** (word ascending),
   so the output is deterministic.
4. Fewer than `n` distinct words returns all of them, in the same order.

Follow-up (be ready to discuss): why a heap beats a full sort when `n` is
small, and how the tokenizer should treat digits, underscores or Unicode.
