import logging
import os
from collections.abc import Iterable

from sqlalchemy import and_, create_engine, exists, func, or_, select
from sqlalchemy.engine import URL as SA_URL
from sqlalchemy.orm import Session, sessionmaker

from ..config import IS_SUPABASE, settings
from .base import Base
from .core import Applicant, Upload
from .external import ExternalJobSource
from .jobs import Job
from .schema_version import SCHEMA_HEAD

logger = logging.getLogger(__name__)


# ============================================================
# DATABASE SETUP
# ============================================================

# CI_SKIP_DB_VALIDATION: allow import without a real database for unit tests.
# Any test that actually tries to execute a query will fail at that point.
_ci_skip_db = os.environ.get("CI_SKIP_DB_VALIDATION", "").lower() in ("1", "true", "yes")

if settings.PG_DSN is None and not _ci_skip_db:
    raise RuntimeError("PG_DSN is not set in settings; cannot create engine")


def _apply_sqlite_pragmas(dbapi_connection) -> None:
    """Apply the demo profile's per-connection SQLite settings.

    WAL + NORMAL are the throughput/durability pair; ``foreign_keys`` is required
    because SQLite defaults it off. ``busy_timeout`` makes a blocked writer wait
    for the single write lock instead of failing with "database is locked" at
    once.

    ``wal_autocheckpoint=0`` is only safe while Litestream is replicating: the
    replicator owns checkpointing, but without one the WAL would grow forever,
    so local development keeps SQLite's default. The deploy sets
    ``LITESTREAM_REPLICA_URL``; a plain ``uvicorn`` run does not.
    """
    cursor = dbapi_connection.cursor()
    try:
        cursor.execute("PRAGMA journal_mode=WAL")
        cursor.execute("PRAGMA synchronous=NORMAL")
        cursor.execute("PRAGMA foreign_keys=ON")
        cursor.execute("PRAGMA busy_timeout=10000")
        cursor.execute("PRAGMA temp_store=MEMORY")
        if os.environ.get("LITESTREAM_REPLICA_URL"):
            cursor.execute("PRAGMA wal_autocheckpoint=0")
    finally:
        cursor.close()


if _ci_skip_db:
    # CI/test stub: a single shared in-memory SQLite database so that suites
    # which exercise real service logic through SessionLocal can run without
    # PostgreSQL. StaticPool keeps every session on the same connection-backed
    # database. The schema is created by ``setup_ci_schema()`` once the db
    # package has imported every model module.
    import sqlalchemy
    from sqlalchemy.pool import StaticPool

    engine = sqlalchemy.create_engine(
        "sqlite:///:memory:",
        echo=False,
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
else:
    if settings.PG_DSN.startswith("sqlite"):
        # Demo profile: a single file on local disk. No network round trips, so
        # queries cost microseconds. Writes are per-instance and do not survive
        # a container restart — acceptable for a demo, never for production.
        from sqlalchemy import event

        engine = create_engine(
            settings.PG_DSN,
            echo=False,
            connect_args={"check_same_thread": False},
            # Starlette runs sync (``def``) handlers in anyio's 40-thread pool, so
            # the pool has to absorb a request burst and fail fast rather than park
            # a worker for SQLAlchemy's 30 s default. Still one instance over one
            # SQLite file; nothing here assumes a second process.
            pool_size=10,
            max_overflow=20,
            pool_timeout=5,
        )

        @event.listens_for(engine, "connect")
        def _sqlite_pragmas(dbapi_connection, _connection_record):
            _apply_sqlite_pragmas(dbapi_connection)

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
            _pg_db = os.environ.get("PG_DB") or settings.PG_DB or "postgres"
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
            pool_size=settings.PG_POOL_SIZE,
            max_overflow=settings.PG_MAX_OVERFLOW,
            pool_timeout=settings.PG_POOL_TIMEOUT,
            pool_pre_ping=True,
            pool_recycle=settings.PG_POOL_RECYCLE,
        )

SessionLocal = sessionmaker(bind=engine)


def setup_ci_schema() -> None:
    """Create the full in-memory schema after every model is registered."""
    if _ci_skip_db:
        Base.metadata.create_all(bind=engine)


def init_db():
    """Create all tables directly from the models.

    Test and script scaffolding only. Application startup verifies the Alembic
    head instead; a schema change belongs in ``alembic/versions`` (plus the
    model), so existing databases converge through a versioned migration rather
    than a fresh ``create_all``.
    """
    Base.metadata.create_all(bind=engine)


def current_schema_revision() -> str | None:
    """The ``alembic_version`` row, or ``None`` when the database predates it."""
    from sqlalchemy import inspect, text

    with engine.connect() as connection:
        if not inspect(connection).has_table("alembic_version"):
            return None
        return connection.execute(text("SELECT version_num FROM alembic_version")).scalar()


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


def _shim_failure_is_expected(exc: Exception) -> bool:
    """True when the error just means the repair was already applied.

    The shim re-runs on every boot, so the two normal outcomes are "this column
    is already there" (``duplicate column``) and "this object already exists".
    Everything else is a real problem worth a warning, and is still tolerated so
    one broken repair cannot abort startup.
    """
    message = str(exc).lower()
    return (
        "already exists" in message or "duplicate column" in message or "no such column" in message
    )


def ensure_schema_shims(target_engine=None) -> None:
    """Apply the one-time repairs for a database created before Alembic.

    ``Base.metadata.create_all`` never alters an existing table, so a column added to a
    model is absent from a database that was created before it, an index declared with
    ``unique=True`` keeps its old shape forever, and an index removed from a model is
    never dropped. All three cases are fixed here, idempotently, and every statement is
    individually tolerant so one failure cannot abort the convergence pass.

    This is **legacy bootstrap scaffolding only**: ``app.db.alembic_bootstrap`` calls it
    once for a baked/replicated database that has no ``alembic_version`` row, then stamps
    the baseline. It is never called from the application lifespan. Once every known
    replica has been stamped, this function can be deleted.

    Failures are not silent: an expected "already applied" outcome is logged at DEBUG,
    anything else at WARNING with the statement text, and the run ends with one INFO
    summary.
    """
    from sqlalchemy import text

    schema_engine = target_engine or engine
    statements = (
        # Columns added after the baked demo snapshot was produced.
        "ALTER TABLE users ADD COLUMN login_method VARCHAR(20) DEFAULT 'password'",
        "ALTER TABLE users ADD COLUMN login_subject VARCHAR(255)",
        # Columns retired before the Alembic baseline. They are absent from the
        # models and from a fresh database; dropping them from a legacy file lets
        # `alembic check` compare like with like. A current database simply logs
        # "no such column" at DEBUG.
        "ALTER TABLE job_recommendations DROP COLUMN scoring_breakdown",
        "ALTER TABLE llm_parsed_records DROP COLUMN field_confidences",
        # Learning-path soft delete moved out of ``skill_gaps`` JSON and onto the row.
        # The normaliser in app.learning.paths (called from the lifespan, after this)
        # copies any legacy JSON bookkeeping into these columns and strips the keys.
        "ALTER TABLE learning_paths ADD COLUMN is_deleted BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE learning_paths ADD COLUMN deleted_at DATETIME",
        "CREATE INDEX IF NOT EXISTS ix_learning_paths_is_deleted ON learning_paths (is_deleted)",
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
        # /api/jobs filters status='approved' and orders by created_at. Every database
        # created before the composite index existed has only ix_jobs_status, so the
        # count and the first page sorted the whole approved set into a temp B-tree.
        # The model declares the same name, so a fresh create_all database gets it too.
        "CREATE INDEX IF NOT EXISTS ix_jobs_status_created_at ON jobs (status, created_at)",
        # /api/credits/transactions filters account_id and orders by created_at. The
        # three-column idx_account_type_date cannot serve that order unless activity_type
        # is constrained, so every page sorted the account history into a temp B-tree.
        # The model declares the same name, so a fresh create_all database gets it too.
        "CREATE INDEX IF NOT EXISTS ix_credit_transactions_account_created "
        "ON credit_transactions (account_id, created_at)",
        # Single-column applicant_id indexes retired because a unique composite already
        # starts with that column and serves exactly the same lookups. create_all no
        # longer declares them, but every database built before the retirement still
        # carries them; the composite is what keeps the lookup path. Each of these
        # tables' composites is verified present in the shipped demo.db.
        "DROP INDEX IF EXISTS ix_uploads_applicant_id",
        "DROP INDEX IF EXISTS ix_job_recommendations_applicant_id",
        "DROP INDEX IF EXISTS ix_job_applications_applicant_id",
        "DROP INDEX IF EXISTS ix_applicant_embeddings_applicant_id",
        # Two more indexes a composite already covers exactly. idx_applicant_job is a
        # plain (applicant_id, job_id) copy of uq_job_recommendations_applicant_job, and
        # ix_credit_transactions_account_id is a prefix of the
        # (account_id, created_at) composite created above. Both are declared nowhere in
        # the models now; databases and Litestream replicas built with them are dropped
        # here, after the covering composites exist.
        "DROP INDEX IF EXISTS idx_applicant_job",
        "DROP INDEX IF EXISTS ix_credit_transactions_account_id",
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
    stmt = select(Applicant)
    if with_parsed:
        from sqlalchemy.orm import joinedload

        stmt = stmt.options(joinedload(Applicant.parsed_record))
    return db.scalars(
        stmt.where(Applicant.user_id == user_id).order_by(Applicant.id.desc())
    ).first()


def latest_applicant_ids_for_users(
    db: Session,
    user_ids: Iterable[int | None],
) -> dict[int, int]:
    """Return ``{user_id: applicant.id}`` for the newest applicant row per user.

    Batched counterpart to :func:`latest_applicant_for_user` for list endpoints
    that only need each user's integer ``applicants.id``. Uses ``MAX(id)``
    grouped by ``user_id`` so legacy databases with duplicate applicant rows
    per user resolve to the exact same newest row.
    """
    valid_ids = list(dict.fromkeys(uid for uid in user_ids if uid is not None))
    if not valid_ids:
        return {}
    rows = db.execute(
        select(Applicant.user_id, func.max(Applicant.id))
        .where(Applicant.user_id.in_(valid_ids))
        .group_by(Applicant.user_id)
    ).all()
    return {user_id: applicant_id for user_id, applicant_id in rows}


def _active_resumes_stmt(applicant_id: int):
    return (
        select(Upload)
        .where(
            Upload.applicant_id == applicant_id,
            Upload.file_type == "resume",
            Upload.archived_at.is_(None),
        )
        .order_by(Upload.is_primary.desc(), Upload.created_at.desc(), Upload.id.desc())
    )


def active_resumes_for_applicant(db: Session, applicant_id: int) -> list[Upload]:
    """Return all active resumes for an applicant, primary-first then newest."""
    return list(db.scalars(_active_resumes_stmt(applicant_id)).all())


def primary_active_resume_for_applicant(db: Session, applicant_id: int) -> Upload | None:
    """Return the applicant's primary active resume (newest active resume as fallback)."""
    return db.scalars(_active_resumes_stmt(applicant_id).limit(1)).first()


def active_job_criteria(now, external_joined: bool = False):
    """Return SQLAlchemy filter clauses for publicly visible jobs.

    Internal listings are visible when approved/unexpired. External listings get
    one extra source-aware gate: they must be active and flagged India-eligible
    on their ``external_job_sources`` row. By default this is expressed as a
    correlated EXISTS so callers that do not join ``external_job_sources`` never
    drop internal jobs or duplicate rows. Callers that already outer-join
    ``ExternalJobSource`` on ``ExternalJobSource.job_id == Job.id`` can pass
    ``external_joined=True`` to evaluate the predicate directly on the joined
    row without a duplicate per-row lookup.
    """
    external_clause = (
        and_(
            ExternalJobSource.is_active.is_(True),
            ExternalJobSource.is_india_eligible.is_(True),
        )
        if external_joined
        else exists(
            select(ExternalJobSource.job_id)
            .where(
                ExternalJobSource.job_id == Job.id,
                ExternalJobSource.is_active.is_(True),
                ExternalJobSource.is_india_eligible.is_(True),
            )
            .correlate(Job)
        )
    )
    return [
        Job.status == "approved",
        ((Job.expires_at.is_(None)) | (Job.expires_at > now)),
        or_(Job.source_type == "internal", external_clause),
    ]


def escape_like(value: str) -> str:
    """Make a literal LIKE/ILIKE substring out of user-supplied text.

    ``%`` and ``_`` are wildcards to SQL, so a search for "%" must match only
    values that actually contain that character — not every row.
    """
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
