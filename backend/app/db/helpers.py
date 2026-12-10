from sqlalchemy import create_engine
from sqlalchemy.engine import URL as SA_URL
from sqlalchemy.orm import sessionmaker
from typing import Optional
from ..config import settings, IS_SUPABASE
from .base import Base
from .core import Applicant
from .jobs import Job
from .schema_version import SCHEMA_HEAD
import logging
import os


logger = logging.getLogger(__name__)


# ============================================================
# DATABASE SETUP
# ============================================================

# CI_SKIP_DB_VALIDATION: allow import without a real database for unit tests.
# Any test that actually tries to execute a query will fail at that point.
_ci_skip_db = os.environ.get("CI_SKIP_DB_VALIDATION", "").lower() in ("1", "true", "yes")

if settings.PG_DSN is None and not _ci_skip_db:
    raise RuntimeError("PG_DSN is not set in settings; cannot create engine")

if _ci_skip_db:
    # CI/test stub: a single shared in-memory SQLite database so that suites
    # which exercise real service logic through SessionLocal can run without
    # PostgreSQL. StaticPool keeps every session on the same connection-backed
    # database, and the full schema is created up front from the models.
    import sqlalchemy
    from sqlalchemy.pool import StaticPool
    engine = sqlalchemy.create_engine(
        "sqlite:///:memory:",
        echo=False,
        future=True,
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)
else:
    if settings.PG_DSN.startswith("sqlite"):
        # Demo profile: a single file on local disk. No network round trips, so
        # queries cost microseconds. Writes are per-instance and do not survive
        # a container restart — acceptable for a demo, never for production.
        from sqlalchemy import event

        engine = create_engine(
            settings.PG_DSN,
            echo=False,
            future=True,
            connect_args={"check_same_thread": False},
        )

        @event.listens_for(engine, "connect")
        def _sqlite_pragmas(dbapi_connection, _connection_record):
            cursor = dbapi_connection.cursor()
            cursor.execute("PRAGMA journal_mode=WAL")
            cursor.execute("PRAGMA synchronous=NORMAL")
            cursor.execute("PRAGMA foreign_keys=ON")
            cursor.close()

    elif IS_SUPABASE:
        # If a full PG_DSN or DATABASE_URL is set directly (e.g., in Render), use it.
        # Ensure it's prefixed with postgresql+psycopg2:// and has query options.
        _env_db_url = os.environ.get("DATABASE_URL") or settings.DATABASE_URL or settings.PG_DSN
        # Check if we should use this full DSN instead of building from parts.
        # We use this DSN if we don't have individual credentials (like PG_HOST).
        if _env_db_url and not os.environ.get("PG_HOST") and not settings.PG_HOST:
            dsn = _env_db_url
            if dsn.startswith("postgres://"):
                dsn = dsn.replace("postgres://", "postgresql+psycopg2://", 1)
            elif dsn.startswith("postgresql://"):
                dsn = dsn.replace("postgresql://", "postgresql+psycopg2://", 1)

            # Add query parameters if not present
            if "?" not in dsn:
                dsn += "?sslmode=require&gssencmode=disable"
            else:
                if "sslmode=" not in dsn:
                    dsn += "&sslmode=require"
                if "gssencmode=" not in dsn:
                    dsn += "&gssencmode=disable"
            engine = create_engine(
                dsn,
                echo=False,
                future=True,
                pool_size=settings.PG_POOL_SIZE,
                max_overflow=settings.PG_MAX_OVERFLOW,
                pool_timeout=settings.PG_POOL_TIMEOUT,
                pool_pre_ping=True,
                pool_recycle=settings.PG_POOL_RECYCLE,
            )
        else:
            # Use URL.create() to avoid any string-parsing issues with special chars in username/password.
            # Read directly from OS env vars as the ultimate source of truth.
            _pg_user = os.environ.get("PG_USER") or settings.PG_USER or "postgres"
            _pg_pass = os.environ.get("PG_PASSWORD") or settings.PG_PASSWORD or ""
            _pg_host = os.environ.get("PG_HOST") or settings.PG_HOST or "localhost"
            _pg_port = int(os.environ.get("PG_PORT") or settings.PG_PORT or 5432)
            _pg_db   = os.environ.get("PG_DB")   or settings.PG_DB   or "postgres"
            _url = SA_URL.create(
                drivername="postgresql+psycopg2",
                username=_pg_user,
                password=_pg_pass,
                host=_pg_host,
                port=_pg_port,
                database=_pg_db,
                query={"sslmode": "require", "gssencmode": "disable"},
            )
            engine = create_engine(
                _url,
                echo=False,
                future=True,
                pool_size=settings.PG_POOL_SIZE,
                max_overflow=settings.PG_MAX_OVERFLOW,
                pool_timeout=settings.PG_POOL_TIMEOUT,
                pool_pre_ping=True,
                pool_recycle=settings.PG_POOL_RECYCLE,
            )
    else:
        engine = create_engine(
            settings.PG_DSN,
            echo=False,
            future=True,
            pool_size=settings.PG_POOL_SIZE,
            max_overflow=settings.PG_MAX_OVERFLOW,
            pool_timeout=settings.PG_POOL_TIMEOUT,
            pool_pre_ping=True,
            pool_recycle=settings.PG_POOL_RECYCLE,
        )

SessionLocal = sessionmaker(bind=engine)


def init_db():
    """Create all tables"""
    Base.metadata.create_all(bind=engine)


def _shim_failure_is_expected(exc: Exception) -> bool:
    """True when the error just means the repair was already applied.

    The shim re-runs on every boot, so the two normal outcomes are "this column
    is already there" (``duplicate column``) and "this object already exists".
    Everything else is a real problem worth a warning, and is still tolerated so
    one broken repair cannot abort startup.
    """
    message = str(exc).lower()
    return "already exists" in message or "duplicate column" in message


def ensure_schema_shims(target_engine=None) -> None:
    """Apply the additive schema repairs that ``create_all`` cannot do.

    ``Base.metadata.create_all`` never alters an existing table, so a column added to a
    model is absent from a database that was created before it, and an index declared with
    ``unique=True`` keeps its old shape forever. Both cases are fixed here, idempotently,
    and every statement is individually tolerant so one failure cannot abort startup.

    Failures are not silent: an expected "already applied" outcome is logged at DEBUG,
    anything else at WARNING with the statement text, and the run ends with one INFO
    summary. A shim that has been silently failing for months is how the missing
    ``ix_users_login_subject`` survived.

    Called from ``main.startup_event``; exposed as a function so a test can prove the
    behaviour against a scratch database.
    """
    from sqlalchemy import text

    schema_engine = target_engine or engine
    statements = (
        # Columns added after the baked demo snapshot was produced.
        "ALTER TABLE users ADD COLUMN login_method VARCHAR(20) DEFAULT 'password'",
        "ALTER TABLE users ADD COLUMN login_subject VARCHAR(255)",
def current_schema_revision() -> Optional[str]:
    """The ``alembic_version`` row, or ``None`` when the database predates it."""
    from sqlalchemy import inspect, text

    with engine.connect() as connection:
        if not inspect(connection).has_table("alembic_version"):
            return None
        return connection.execute(
            text("SELECT version_num FROM alembic_version")
        ).scalar()


def verify_schema_at_head() -> str:
    """Raise unless the database is stamped at the revision this code expects.

    The container entrypoint runs the migration (or the one-time bootstrap for a
    baked/replicated database); startup must not run DDL itself. A missing or
    stale revision is a failed boot, not a warning: serving against a schema the
    models do not understand produces confusing query errors later.
    """
    current = current_schema_revision()
    if current is None:
        raise RuntimeError(
            "alembic_version is missing: this database was not migrated. Run "
            "'python -m app.db.alembic_bootstrap' from backend/ (the container "
            "entrypoint does this automatically)."
        )
    if current != SCHEMA_HEAD:
        raise RuntimeError(
            f"database schema is at revision {current!r}, expected {SCHEMA_HEAD!r}. "
            "Run 'python -m app.db.alembic_bootstrap' from backend/ before starting "
            "the app."
        )
    return current


        # Google login filters on login_subject. The model declares index=True, but
        # create_all cannot add an index to a table that already exists and an old
        # snapshot never got one, so every Google login scanned the users table.
        "CREATE INDEX IF NOT EXISTS ix_users_login_subject ON users (login_subject)",
        # uploads.file_hash was globally unique, so a byte-identical resume uploaded by a
        # second account short-circuited to the first owner's applicant. Re-scope the
        # constraint to the pair that actually identifies a duplicate.
        "DROP INDEX IF EXISTS ix_uploads_file_hash",
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_uploads_applicant_file_hash "
        "ON uploads (applicant_id, file_hash)",
        # Tables the models no longer define. Nothing ever wrote them, but the baked demo
        # file and every Litestream replica still carry them, so dropping them here is what
        # actually removes them from a running database.
        "DROP TABLE IF EXISTS resume_parsed",
        "DROP TABLE IF EXISTS embeddings_index",
        # Three more tables the models no longer define. Nothing read them and nothing
        # inserted into them (the only reference was a bulk DELETE in the legacy
        # seed_database.py, removed with the classes), yet every existing database and
        # Litestream replica still carries them. Child first: interview_feedbacks has an
        # FK to interview_schedules.
        "DROP TABLE IF EXISTS interview_feedbacks",
        "DROP TABLE IF EXISTS interview_schedules",
        "DROP TABLE IF EXISTS skill_assessments",
        # One recommendation row per (applicant, job). Concurrent generations could
        # interleave delete-then-insert and persist the same job twice; the router also
        # serializes generation per applicant, and this index is the backstop for a second
        # process. The delete keeps the newest row where old data already has duplicates.
        "DELETE FROM job_recommendations WHERE id NOT IN "
        "(SELECT MAX(id) FROM job_recommendations GROUP BY applicant_id, job_id)",
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_job_recommendations_applicant_job "
        "ON job_recommendations (applicant_id, job_id)",
        # One learning path per interview session. The generator used to find an
        # existing path by scanning skill_gaps JSON, which let two concurrent requests
        # both generate and charge; it now reads source_session_id and relies on this
        # index to reject the loser's insert. NULL is allowed and repeats freely, so
        # paths generated from other sources are unaffected.
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_learning_paths_source_session_id "
        "ON learning_paths (source_session_id)",
        # One applicant profile per user. Partial, because `user_id` is nullable and legacy
        # rows without an owner must survive. The model declares the same index, so a fresh
        # database gets it from create_all and an existing one gets it here.
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_applicants_user_id "
        "ON applicants (user_id) WHERE user_id IS NOT NULL",
    )
    applied = 0
    already_present = 0
    failed = 0
    for statement in statements:
        try:
            with schema_engine.begin() as connection:
                connection.execute(text(statement))
            applied += 1
        except Exception as exc:  # noqa: BLE001 — already applied, or not applicable to this engine
            if _shim_failure_is_expected(exc):
                already_present += 1
                logger.debug("schema shim already applied: %s", statement)
            else:
                failed += 1
                logger.warning("schema shim statement failed: %s", statement, exc_info=True)
    logger.info(
        "schema shims: %d/%d statements applied, %d already present, %d failed",
        applied,
        len(statements),
        already_present,
        failed,
    )


def latest_applicant_for_user(db, user_id, *, with_parsed: bool = False):
    """Return the applicant row that represents this user, or None.

    One definition replaces fourteen inline variants that disagreed about which row is
    "theirs": some took the newest (`order_by(desc(id))`), some took an arbitrary
    `first()`. A user can legitimately have more than one row (two concurrent first
    uploads used to race), and the profile page and the credit balance resolving different
    rows is undebuggable after the fact. Newest wins; the partial unique index below is the
    real fix for the duplicates.

    ``with_parsed=True`` eager-loads ``parsed_record`` for callers that serialise it, so the
    resolver does not turn one joined query into two.
    """
    if user_id is None:
        return None
    query = db.query(Applicant)
    if with_parsed:
        from sqlalchemy.orm import joinedload

        query = query.options(joinedload(Applicant.parsed_record))
    return query.filter(Applicant.user_id == user_id).order_by(Applicant.id.desc()).first()


def active_job_criteria(now):
    """Return SQLAlchemy filter clauses for publicly visible jobs.

    Dedupe of five identical ``status == 'approved'`` + ``expires_at`` blocks
    previously repeated in ``routers/jobs.py``, ``recommendation/engine.py``
    (x3) and ``resume/ats_scorer.py``. Zero behavior change — same predicates.
    """
    return [
        Job.status == 'approved',
        ((Job.expires_at.is_(None)) | (Job.expires_at > now)),
    ]
