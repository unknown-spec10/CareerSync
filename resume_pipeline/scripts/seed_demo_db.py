"""Copy a small, coherent slice of the production PostgreSQL database into the
demo SQLite file.

    # from resume_pipeline/
    DB_BACKEND=sqlite SQLITE_PATH=data/demo.db python scripts/seed_demo_db.py

Reads the source through PG_HOST/PG_USER/PG_PASSWORD/PG_DB (or PG_DSN) and only
ever SELECTs, so production is never modified. Rows are chosen parent-first so
the slice stays referentially coherent (jobs whose employer is included,
applicants whose user is included, ...). Embedding tables are skipped: they are
recomputed lazily by the app and would need pgvector on both sides.
"""

import os
import sys
from typing import Dict, List

from sqlalchemy import MetaData, create_engine, select
from sqlalchemy.engine import URL

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from resume_pipeline.db import Base, engine as target_engine  # noqa: E402
from resume_pipeline.config import settings  # noqa: E402

LIMIT = int(os.environ.get("SEED_ROWS", "20"))


def source_engine():
    dsn = os.environ.get("PG_DSN") or settings.PG_DSN
    if dsn and dsn.startswith(("postgresql", "postgres://")):
        return create_engine(dsn, future=True)
    url = URL.create(
        drivername="postgresql+psycopg2",
        username=os.environ.get("PG_USER") or settings.PG_USER,
        password=os.environ.get("PG_PASSWORD") or settings.PG_PASSWORD,
        host=os.environ.get("PG_HOST") or settings.PG_HOST,
        port=int(os.environ.get("PG_PORT") or settings.PG_PORT or 5432),
        database=os.environ.get("PG_DB") or settings.PG_DB,
        query={"sslmode": "require", "gssencmode": "disable"},
    )
    return create_engine(url, future=True)


def main() -> int:
    if settings.DB_BACKEND.lower() != "sqlite":
        print("Refusing to run: set DB_BACKEND=sqlite so the target is the SQLite file.")
        return 2

    src = source_engine()
    dst = target_engine
    metadata: MetaData = Base.metadata
    metadata.create_all(dst)

    # table -> (limit, filter builder receiving already-seeded ids)
    ids: Dict[str, List[int]] = {}
    copied: Dict[str, int] = {}

    def take(session, table_name: str, limit: int, where=None):
        table = metadata.tables[table_name]
        stmt = select(table).limit(limit)
        if where is not None:
            conditions = where if isinstance(where, (list, tuple)) else [where]
            for condition in conditions:
                stmt = stmt.where(condition)
            stmt = stmt.limit(limit)
        rows = [dict(r) for r in session.execute(stmt).mappings().all()]
        if rows:
            with dst.begin() as d:
                d.execute(table.insert(), rows)
            ids[table_name] = [r.get("id") for r in rows if r.get("id") is not None]
        copied[table_name] = len(rows)
        print(f"  {table_name:<24} {len(rows):>3} rows")
        return rows

    with src.connect() as s:
        print("copying:")
        take(s, "users", LIMIT)
        take(s, "employers", max(5, LIMIT // 2))
        take(
            s,
            "canonical_skills",
            LIMIT,
        )
        take(
            s,
            "applicants",
            LIMIT,
            metadata.tables["applicants"].c.user_id.in_(ids.get("users", [])),
        )
        take(
            s,
            "jobs",
            LIMIT,
            metadata.tables["jobs"].c.employer_id.in_(ids.get("employers", [])),
        )
        take(
            s,
            "job_metadata",
            LIMIT,
            metadata.tables["job_metadata"].c.job_id.in_(ids.get("jobs", [])),
        )
        take(
            s,
            "credit_accounts",
            LIMIT,
            metadata.tables["credit_accounts"].c.applicant_id.in_(ids.get("applicants", [])),
        )
        take(
            s,
            "credit_transactions",
            LIMIT,
            metadata.tables["credit_transactions"].c.account_id.in_(ids.get("credit_accounts", [])),
        )
        take(
            s,
            "uploads",
            LIMIT,
            metadata.tables["uploads"].c.applicant_id.in_(ids.get("applicants", [])),
        )
        take(
            s,
            "llm_parsed_records",
            LIMIT,
            metadata.tables["llm_parsed_records"].c.applicant_id.in_(ids.get("applicants", [])),
        )
        take(
            s,
            "job_applications",
            LIMIT,
            [
                metadata.tables["job_applications"].c.applicant_id.in_(ids.get("applicants", [])),
                metadata.tables["job_applications"].c.job_id.in_(ids.get("jobs", [])),
            ],
        )
        take(
            s,
            "job_recommendations",
            LIMIT,
            [
                metadata.tables["job_recommendations"].c.applicant_id.in_(ids.get("applicants", [])),
                metadata.tables["job_recommendations"].c.job_id.in_(ids.get("jobs", [])),
            ],
        )
        take(
            s,
            "interview_sessions",
            LIMIT,
            metadata.tables["interview_sessions"].c.applicant_id.in_(ids.get("applicants", [])),
        )
        take(s, "audit_logs", 10)
        take(s, "system_configurations", 10)

    total = sum(copied.values())
    print(f"\ntotal rows copied: {total}  ->  {settings.SQLITE_PATH}")

    # Verify the slice actually answers the dashboard queries.
    from sqlalchemy import func, text

    from resume_pipeline.db import SessionLocal

    with SessionLocal() as db:
        print(
            "verify: users=%s jobs=%s applicants=%s"
            % (
                db.execute(select(func.count()).select_from(metadata.tables["users"])).scalar(),
                db.execute(select(func.count()).select_from(metadata.tables["jobs"])).scalar(),
                db.execute(select(func.count()).select_from(metadata.tables["applicants"])).scalar(),
            )
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
