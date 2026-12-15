"""Pytest bootstrap for the backend suite.

**Why this import is here.** On Windows, `onnxruntime>=1.32` crashes the interpreter with an
access violation when it is imported *after* `scikit-learn` (sklearn 1.4.0 bundles
`vcomp140.dll`, and the ONNX Runtime initialiser then fails): `python -c "import sklearn,
onnxruntime"` exits -1073741819, while the reverse order is fine. Importing ONNX Runtime first
makes the order deterministic for the whole test process.

This used to be masked by `app/recommendation/__init__.py` eagerly importing the service graph
(which pulled onnxruntime before anything touched sklearn). Emptying that `__init__` — for
cold-start reasons — exposed it, which is why the fix is explicit rather than incidental.
Dropping the eager imports is still right; the dependency just needs declaring.
"""

import onnxruntime  # noqa: F401  isort:skip  — must precede every sklearn import

import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
os.environ.setdefault("CI_SKIP_DB_VALIDATION", "true")
