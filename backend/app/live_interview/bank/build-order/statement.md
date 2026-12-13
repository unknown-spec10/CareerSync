## Build Order from Dependencies

Given `[step, depends_on]` pairs, return an execution order in which every
step runs **after** its dependencies.

**Interface:** `build_order(pairs) -> list of steps`

Rules:
1. `["app", "lib"]` means `app` depends on `lib`: `lib` runs first.
2. Among the steps whose dependencies are all scheduled, the
   **alphabetically smallest** runs next — the output must be one
   deterministic order.
3. A dependency that never appears as a step of its own (an external input)
   is simply ignored; it does not block anything.
4. A dependency cycle has no valid order: return an **empty list**.
5. Empty input returns an empty list.

Follow-up (be ready to discuss): Kahn's algorithm versus DFS post-order, why
a deterministic tie-break matters for reproducible builds, and how you would
report *which* nodes form the cycle.
