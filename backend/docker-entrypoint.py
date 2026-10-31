#!/usr/bin/env python3
"""Container entrypoint: optional GCP Secret Manager injection, then exec.

Two modes, selected by ``GCP_PROJECT``:

* **Unset (local development):** exec the command unchanged. The root
  ``docker-compose.yml`` + repo-root ``.env`` flow is untouched.
* **Set (GCP VM / any GCP runtime):** fetch each documented secret from
  ``projects/$GCP_PROJECT/secrets/<NAME>/versions/latest`` using Application
  Default Credentials (the VM service account), export it into this process'
  environment, and exec the command. A missing *required* secret aborts the
  container with a message naming the exact secret path — never a silent
  fallback. *Optional* feature keys (LLM/search/email) may be absent; they are
  reported by name and left empty.

Secret names are the environment variable names themselves, so the mapping is
one-to-one and documented in ``deploy/gcp/BRINGUP.md`` §6. The image never
contains a secret file; the VM never keeps a local ``.env``.
"""
from __future__ import annotations

import os
import sys
from typing import List, Optional, Sequence

# Secrets the app cannot start correctly without.
REQUIRED_SECRETS: tuple[str, ...] = (
    "PG_PASSWORD",
    "SECRET_KEY",
    "ADMIN_EMAIL",
    "ADMIN_PASSWORD",
)

# Feature keys: absent = feature degrades (app logs a warning), never a boot failure.
# LLM/search keys are intentionally empty until the operator pastes them later.
OPTIONAL_SECRETS: tuple[str, ...] = (
    "OPENCODE_API_KEY",
    "GROQ_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_SEARCH_API_KEY",
    "GOOGLE_CLIENT_SECRET",
    "YOUTUBE_DATA_API_KEY",
    "GMAIL_APP_PASSWORD",
)


def _log(message: str) -> None:
    print(f"[entrypoint] {message}", flush=True)


def _fail(message: str) -> "None":
    _log(f"FATAL: {message}")
    raise SystemExit(1)


def _secret_path(project: str, name: str) -> str:
    return f"projects/{project}/secrets/{name}/versions/latest"


def _access_secret(project: str, name: str) -> Optional[str]:
    """Return the latest secret payload (str) or None when unavailable."""
    from google.api_core import exceptions as gcp_exceptions
    from google.cloud import secretmanager

    client = secretmanager.SecretManagerServiceClient()
    try:
        response = client.access_secret_version(
            request={"name": _secret_path(project, name)}
        )
    except gcp_exceptions.NotFound:
        return None
    except gcp_exceptions.PermissionDenied:
        _fail(
            f"permission denied reading {_secret_path(project, name)} — "
            "grant the runtime service account roles/secretmanager.secretAccessor "
            "on this secret (see deploy/gcp/BRINGUP.md §6b)"
        )
        return None  # unreachable, keeps type checkers happy
    return response.payload.data.decode("utf-8").strip()


def _load_secrets(project: str) -> None:
    try:
        import google.cloud.secretmanager  # noqa: F401
    except ImportError:
        _fail(
            "GCP_PROJECT is set but google-cloud-secret-manager is not installed "
            "in this image — rebuild from app/requirements.txt"
        )

    missing: List[str] = []
    for name in REQUIRED_SECRETS:
        value = _access_secret(project, name)
        if not value:
            missing.append(_secret_path(project, name))
            continue
        os.environ[name] = value

    if missing:
        _fail(
            "required Secret Manager secret(s) missing or empty: "
            + ", ".join(missing)
            + " — create them with 'gcloud secrets create <NAME> --data-file=-' "
            "(deploy/gcp/BRINGUP.md §6a)"
        )

    for name in OPTIONAL_SECRETS:
        value = _access_secret(project, name)
        if value:
            os.environ[name] = value
        else:
            _log(f"optional secret {name} absent — leaving {name} empty")

    _log(
        f"loaded {len(REQUIRED_SECRETS)} required secret(s) from project {project} "
        f"({', '.join(REQUIRED_SECRETS)})"
    )


def _prepare_sqlite_database() -> None:
    """Copy the baked SQLite demo file to a writable path when needed.

    The image ships ``/app/demo.db`` read-only (Cloud Run mounts the image
    read-only), so the app needs a writable copy. Writes then live in this
    instance's /tmp and are lost on restart — the demo profile is single
    instance by design.
    """
    if (os.environ.get("DB_BACKEND") or "").lower() != "sqlite":
        return

    source = os.environ.get("DEMO_DB_PATH", "/app/demo.db")
    target = os.environ.get("SQLITE_PATH", "/tmp/careersync.db")

    if os.path.exists(target):
        _log(f"sqlite database already present at {target}")
        return
    if not os.path.exists(source):
        _log(f"no baked sqlite database at {source} — starting empty")
        return

    import shutil

    os.makedirs(os.path.dirname(target) or ".", exist_ok=True)
    shutil.copyfile(source, target)
    _log(f"seeded sqlite database: {source} -> {target}")


def _prepare_storage() -> None:
    """Ensure the upload directory exists and is writable by this process.

    A named volume mounted over a path that the image did not create arrives
    root-owned, and every upload then dies with a 500 ("Failed to save
    uploaded file") while /health stays green. Creating the path in the image
    fixes the ownership; this check makes the failure obvious when it does.
    """
    path = os.environ.get("FILE_STORAGE_PATH", "/tmp/raw_files")
    try:
        os.makedirs(path, exist_ok=True)
        probe = os.path.join(path, ".write-probe")
        with open(probe, "w", encoding="utf-8") as handle:
            handle.write("ok")
        os.remove(probe)
    except Exception as exc:  # noqa: BLE001
        uid = getattr(os, "getuid", lambda: -1)()
        _fail(f"storage path {path} is not writable by uid {uid}: {exc}")
    _log(f"storage path ready: {path}")


def main(argv: Sequence[str]) -> "None":
    command = list(argv)
    if not command:
        _fail("no command supplied to entrypoint (expected uvicorn ...)")

    _prepare_sqlite_database()
    _prepare_storage()

    project = (os.environ.get("GCP_PROJECT") or "").strip()
    if not project:
        _log("GCP_PROJECT unset — exec'ing with container environment (local dev).")
    else:
        _log(f"GCP_PROJECT={project} — loading secrets from Secret Manager.")
        _load_secrets(project)

    os.execvp(command[0], command)


if __name__ == "__main__":
    main(sys.argv[1:])
