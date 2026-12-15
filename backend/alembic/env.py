"""Alembic environment for the CareerSync schema.

The URL is read from :mod:`app.config` rather than ``alembic.ini`` so a migration
always targets the same database the application will open
(``DB_BACKEND=sqlite`` + ``SQLITE_PATH`` for the demo, ``PG_DSN`` for a Postgres
target). ``alembic.ini`` is therefore safe to commit with no credentials in it.

SQLite gets ``render_as_batch=True`` so future ``ALTER TABLE`` migrations are
rewritten as create-copy-drop-rename. The flag is harmless on Postgres.
"""

from __future__ import annotations

import sys
from logging.config import fileConfig
from pathlib import Path

from sqlalchemy import create_engine, pool

from alembic import context

# backend/ is the import root when Alembic runs from the backend directory, but
# `alembic -c backend/alembic.ini` from the repo root must work too.
BACKEND_ROOT = Path(__file__).resolve().parents[1]
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

from app.config import settings  # noqa: E402
from app.db import Base  # noqa: E402

config = context.config
if config.config_file_name is not None:
    # Keep the entrypoint's own logger alive: the bootstrap logs before and after
    # Alembic runs, and a migration failure should not silently disable them.
    fileConfig(config.config_file_name, disable_existing_loggers=False)

# The CLI and the container entrypoint share one machine-readable stream.
from app.core.logging_config import configure_logging  # noqa: E402

configure_logging()

target_metadata = Base.metadata


def _database_url() -> str:
    """The one URL the app itself would use, or a clear configuration error."""
    url = (settings.PG_DSN or "").strip()
    if not url:
        raise RuntimeError(
            "No database URL is configured. For the demo set DB_BACKEND=sqlite "
            "and SQLITE_PATH; for Postgres set PG_DSN or PG_HOST/PG_USER/PG_DB."
        )
    return url


def run_migrations_offline() -> None:
    """Emit SQL to stdout without opening a DB connection."""
    context.configure(
        url=_database_url(),
        target_metadata=target_metadata,
        literal_binds=True,
        dialect_opts={"paramstyle": "named"},
        render_as_batch=True,
        compare_type=True,
    )
    with context.begin_transaction():
        context.run_migrations()


def run_migrations_online() -> None:
    """Apply migrations against the configured database."""
    connectable = create_engine(_database_url(), poolclass=pool.NullPool)
    try:
        with connectable.connect() as connection:
            context.configure(
                connection=connection,
                target_metadata=target_metadata,
                render_as_batch=True,
                compare_type=True,
            )
            with context.begin_transaction():
                context.run_migrations()
    finally:
        connectable.dispose()


if context.is_offline_mode():
    run_migrations_offline()
else:
    run_migrations_online()
