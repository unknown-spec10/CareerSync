"""One-time Alembic bootstrap for databases created before migrations existed.

The demo database is baked into the image and every Litestream replica was built
from it. Both already contain the application tables but have no ``alembic_version`` table,
so a plain ``alembic upgrade head`` would fail with "table users already exists".

The rule is deliberately narrow:

* a database with no tables is upgraded to head;
* a database already stamped is upgraded from its revision to head;
* a database that has the legacy application tables but no version row gets the
  old schema convergence pass (the same idempotent repairs the app used to run on
  every boot) and is then stamped at head;
* anything partial or foreign fails loudly instead of being stamped into a lie.

This runs in the container entrypoint before uvicorn starts, never in
``app.main``'s lifespan. For a Postgres target, the same function can be called
from a release job; the actual DDL lives in ``alembic/versions``.
"""
from __future__ import annotations

import logging
from pathlib import Path
from typing import Optional

from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, inspect, text

from ..config import settings
from .schema_version import SCHEMA_BASELINE, SCHEMA_BASELINE_TABLES, SCHEMA_HEAD

logger = logging.getLogger(__name__)

BACKEND_ROOT = Path(__file__).resolve().parents[2]
ALEMBIC_INI = BACKEND_ROOT / "alembic.ini"




def alembic_config() -> Config:
    """A Config whose URL is supplied by ``alembic/env.py`` from app settings."""
    if not ALEMBIC_INI.is_file():
        raise RuntimeError(
            f"alembic.ini not found at {ALEMBIC_INI}; the image must copy it "
            "next to the alembic/ directory."
        )
    config = Config(str(ALEMBIC_INI))
    config.set_main_option("script_location", str(BACKEND_ROOT / "alembic"))
    return config


def _current_revision(engine) -> Optional[str]:
    """The single version row, or None when the database predates Alembic."""
    if not inspect(engine).has_table("alembic_version"):
        return None
    with engine.connect() as connection:
        return connection.execute(
            text("SELECT version_num FROM alembic_version")
        ).scalar()


def _require_head(engine) -> str:
    current = _current_revision(engine)
    if current != SCHEMA_HEAD:
        raise RuntimeError(
            f"schema is at revision {current!r}, expected {SCHEMA_HEAD!r}; "
            "the migration did not reach the head"
        )
    return current


def bootstrap() -> str:
    """Bring the configured database to the application's expected head.

    Returns the head revision. Raises ``RuntimeError`` with a specific reason
    when the database is not recognized; startup must fail rather than serve
    against a schema the code does not understand.
    """
    url = (settings.PG_DSN or "").strip()
    if not url:
        raise RuntimeError(
            "No database URL is configured. For the demo set DB_BACKEND=sqlite "
            "and SQLITE_PATH; for Postgres set PG_DSN or PG_HOST/PG_USER/PG_DB."
        )

    config = alembic_config()
    engine = create_engine(url)
    try:
        tables = set(inspect(engine).get_table_names())
        current = _current_revision(engine)

        if current == SCHEMA_HEAD:
            logger.info("database schema already at head %s", current)
            return current

        if current is not None:
            logger.info("database schema at %s; upgrading to %s", current, SCHEMA_HEAD)
            command.upgrade(config, "head")
            return _require_head(engine)

        if not tables:
            logger.info("blank database; creating schema at %s", SCHEMA_HEAD)
            command.upgrade(config, "head")
            return _require_head(engine)

        if "users" not in tables:
            raise RuntimeError(
                "database has tables but no 'users' table and no alembic_version; "
                "refusing to stamp an unrecognized schema. Rebuild it with "
                "'alembic upgrade head' or point SQLITE_PATH at the demo database."
            )

        missing = SCHEMA_BASELINE_TABLES - tables
        if missing:
            raise RuntimeError(
                "database looks like a partial pre-Alembic schema; missing "
                f"{', '.join(sorted(missing))}. Refusing to stamp it. Rebuild it "
                "with 'alembic upgrade head'."
            )

        logger.info(
            "legacy database without alembic_version; running the one-time "
            "convergence pass, stamping %s and upgrading to %s",
            SCHEMA_BASELINE,
            SCHEMA_HEAD,
        )
        # Idempotent repairs the app used to run on every startup. This is the
        # only place they are allowed now; after every known replica is stamped,
        # the helper can be deleted.
        from .helpers import ensure_schema_shims

        ensure_schema_shims(engine)
        command.stamp(config, SCHEMA_BASELINE)
        command.upgrade(config, "head")
        return _require_head(engine)
    finally:
        engine.dispose()


def main() -> int:
    logging.basicConfig(level=logging.INFO)
    try:
        bootstrap()
    except Exception as exc:  # noqa: BLE001 — the entrypoint turns this into a failed boot
        logger.error("alembic bootstrap failed: %s", exc, exc_info=True)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
