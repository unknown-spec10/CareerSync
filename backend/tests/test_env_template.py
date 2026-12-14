"""The shipped environment template must boot and describe this checkout.

``cp .env.example .env`` is the documented first step in
``docs/operations/configuration.md``, but the template shipped unable to start a fresh copy:

* it named no ``DB_BACKEND``/``SQLITE_PATH``, so the copy took the ``postgres`` default with
  no ``PG_*`` values filled in,
* it assigned numeric settings (and ``JWT_ALGORITHM``) an empty string, which pydantic
  rejects and python-jose refuses to sign with, and
* it blanked keys whose code default is not empty — browser CORS, the OAuth/backend URLs, the
  embedding model label, the LLM base URL, the storage backend, the skill-taxonomy paths —
  replacing a working default with ``""``.

It also described a deployment this repo does not run: a five-instance Cloud Run pool and a
Vercel frontend, while ``AGENTS.md`` makes ``--max-instances=1`` a correctness constraint and
the web app is a Cloud Run service.

These tests read the template as a user's copy would (active ``KEY=value`` lines only) and
boot ``app.config`` with exactly those values, so the next empty ``KEY=`` or dropped profile
line fails here instead of at someone's first ``uvicorn``.

Run standalone::

    cd backend && pytest tests/test_env_template.py -q
"""

from __future__ import annotations

import os
import re
import subprocess
import sys
from pathlib import Path
from typing import Dict

from app.config import Settings

BACKEND_ROOT = Path(__file__).resolve().parents[1]
TEMPLATE = BACKEND_ROOT.parent / ".env.example"

# The repo-root .env is loaded with override=False by app.config (exported shell values win);
# the child process masks it so the template's own values are what get tested.
_MASKED = {
    "CI_SKIP_DB_VALIDATION",
    "RENDER",
    "PYTHONPATH",
    "DB_BACKEND",
    "SQLITE_PATH",
    "APP_ENV",
    "DATABASE_URL",
}

# Active template keys allowed to stay empty. Everything else is commented out with the
# backend/app/config.py default beside it, because pydantic reads "" as a value rather than
# as "unset" (see test_no_empty_override_of_a_non_empty_default).
_BLANK_ALLOWED = frozenset(
    {
        # Optional secrets: empty disables one feature, and the code default is empty too.
        "SECRET_KEY",
        "ADMIN_EMAIL",
        "ADMIN_PASSWORD",
        "GOOGLE_CLIENT_ID",
        "GOOGLE_CLIENT_SECRET",
        "GMAIL_USER",
        "GMAIL_APP_PASSWORD",
        "OPENCODE_API_KEY",
        "GROQ_API_KEY",
        "GOOGLE_API_KEY",
        "YOUTUBE_DATA_API_KEY",
        # Postgres connection fields: ignored while DB_BACKEND=sqlite, the template default.
        "PG_HOST",
        "PG_USER",
        "PG_PASSWORD",
        "PG_DB",
        "PG_DSN",
        "DATABASE_URL",
        # No Settings field: read by the frontend build or by the container entrypoint.
        "GOOGLE_SEARCH_API_KEY",
        "GOOGLE_CSE_ID",
        "DOCKER_HUB_USERNAME",
        "GCP_PROJECT",
        "VITE_API_URL",
        "VITE_API_BASE_URL",
    }
)


def _template_values() -> Dict[str, str]:
    """Active assignments in the template, last one wins (dotenv semantics)."""
    values: Dict[str, str] = {}
    for line in TEMPLATE.read_text(encoding="utf-8").splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or "=" not in stripped:
            continue
        key, _, value = stripped.partition("=")
        values[key.strip()] = value.strip()
    return values


def _template_env() -> Dict[str, str]:
    env = {
        key: value
        for key, value in os.environ.items()
        if key.upper() not in _MASKED and not key.upper().startswith("PG_")
    }
    env.update(_template_values())
    env["PYTHONPATH"] = str(BACKEND_ROOT)
    return env


def test_no_empty_override_of_a_non_empty_default() -> None:
    """`KEY=` must never stand in for a default it does not reproduce.

    pydantic reads an empty string as a value, not as "unset": it rejects `""` for a numeric
    field and, for a string field, replaces the default with nothing. That is how the template
    silently disabled browser CORS (`CORS_ORIGINS=`), embeddings (`EMBEDDING_MODEL=`) and the
    LLM base URL (`OPENCODE_API_BASE_URL=`) while claiming "blank = config.py default". Only
    the explicit allow-list above may be blank; every other key with a non-empty default is
    commented out with that default beside it.
    """
    wrong: Dict[str, object] = {}
    for key, value in _template_values().items():
        if value or key in _BLANK_ALLOWED:
            continue
        field = Settings.model_fields.get(key)
        if field is not None and field.default not in ("", None):
            wrong[key] = field.default
    assert not wrong, (
        "these template keys assign an empty string where backend/app/config.py defaults to "
        f"something else: {wrong}"
    )


def test_template_selects_the_sqlite_demo_profile() -> None:
    """The copy must name the demo profile instead of falling back to Postgres."""
    values = _template_values()
    assert values.get("DB_BACKEND", "").lower() == "sqlite", (
        "`cp .env.example .env` must select SQLite: without DB_BACKEND=sqlite the app takes "
        "the postgres default (backend/app/config.py) and fails with "
        "'Missing PostgreSQL configuration: PG_HOST, PG_USER, PG_DB'"
    )
    sqlite_path = values.get("SQLITE_PATH", "")
    assert Path(sqlite_path or ".") == Path("data", "local.db"), (
        f"SQLITE_PATH is {sqlite_path!r}; docs/operations/local-development.md documents "
        "'./data/local.db', relative to backend/ where uvicorn runs"
    )
    assert not Path(sqlite_path).is_absolute(), "a repo-relative path must stay portable"
    assert (BACKEND_ROOT / sqlite_path).parent.is_dir(), (
        "SQLite creates the file, never the directory, so the parent must exist"
    )
    storage_path = values.get("FILE_STORAGE_PATH")
    assert storage_path is None or storage_path, (
        "an empty FILE_STORAGE_PATH is not the default: it resolves to the repository "
        "root instead of data/raw_files"
    )


def test_template_boots_and_signs_with_no_postgres() -> None:
    """Importing the config with only template values must succeed and pick SQLite."""
    code = (
        "import dotenv\n"
        # app.config calls load_dotenv(override=False) on the repo-root .env; disable it so
        # the template's values — not a developer's exported shell values — are under test.
        "dotenv.load_dotenv = lambda *a, **k: False\n"
        "import app.config as config\n"
        "s = config.settings\n"
        "assert s.DB_BACKEND.lower() == 'sqlite', s.DB_BACKEND\n"
        "assert s.PG_DSN.startswith('sqlite:///'), s.PG_DSN\n"
        "from jose import jwt\n"
        # Blank JWT_ALGORITHM is not a default: python-jose rejects the empty algorithm on
        # every sign and verify, so a copied template could not issue a token.
        "jwt.encode({'sub': 'template-check'}, 'k' * 32, algorithm=s.JWT_ALGORITHM)\n"
        "print(s.PG_DSN)\n"
    )
    result = subprocess.run(
        [sys.executable, "-c", code],
        cwd=str(BACKEND_ROOT),
        env=_template_env(),
        capture_output=True,
        text=True,
        timeout=240,
    )
    assert result.returncode == 0, "a copied .env.example does not boot:\n" + (
        result.stderr or result.stdout
    )
    assert "data/local.db" in result.stdout.replace("\\", "/")


def test_template_makes_no_multi_instance_or_vercel_claim() -> None:
    """Keep the template consistent with the one-instance, Cloud Run-only deployment."""
    text = TEMPLATE.read_text(encoding="utf-8")
    lowered = text.lower()
    assert "vercel" not in lowered, (
        "the web app is the Cloud Run `careersync-web` service (deploy/cloudrun); the "
        "template must not send readers to another host"
    )
    pool_claim = re.search(r"\b\d+\s+instances?\b", lowered)
    assert pool_claim is None, (
        f"the template budgets for {pool_claim.group(0)!r}; `--max-instances=1` is a "
        "correctness constraint (AGENTS.md non-negotiable 6)"
    )
    assert "one instance" in lowered, "the pool note must state the single-instance limit"
