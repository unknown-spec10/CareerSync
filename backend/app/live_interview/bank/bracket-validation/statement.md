## Bracket Sequence Validation

Decide whether every bracket in a snippet is **balanced and properly nested**.

**Interface:** `is_balanced(text) -> bool`

Rules:
1. Only the three bracket pairs matter: `()`, `[]`, `{}`. Every other
   character is ignored — a sentence with no brackets is balanced.
2. Every opening bracket must be closed by the **same type**, later in the
   text, with anything opened in between closed first (proper nesting).
3. A closing bracket with nothing to close, or an opener never closed, makes
   the text unbalanced.

Follow-up (be ready to discuss): what changes when brackets inside string
literals and comments must be skipped — and how a real tokenizer decides.
