import sys, pathlib
p = pathlib.Path(__file__).resolve().parents[1]
if str(p) not in sys.path:
    sys.path.insert(0, str(p))
from app.db import engine
from app.db.alembic_bootstrap import bootstrap

if __name__ == "__main__":
    print("=" * 70)
    print("WARNING: DESTRUCTIVE SCRIPT — DEV/CI USE ONLY")
    print("This script DROPS THE ENTIRE public schema (all data is lost).")
    print("For real databases use the migration workflow instead:")
    print("    alembic upgrade head      (from backend/)")
    print("=" * 70)

    # Mask password in DSN output if not already masked
    url_str = str(engine.url)
    safe_url = url_str
    if '@' in url_str and '://' in url_str:
        try:
            prefix, rest = url_str.split('://', 1)
            auth, host = rest.split('@', 1)
            if ':' in auth:
                user, _pwd = auth.split(':', 1)
                safe_url = f"{prefix}://{user}:***@{host}"
        except Exception:
            pass
    print(f"Using DSN: {safe_url}")
    
    # Enable pgvector extension before creating tables
    from sqlalchemy import text
    try:
        with engine.connect() as conn:
            # Wipe public schema to clear partially created enum types from the previous failed run
            conn.execute(text("DROP SCHEMA public CASCADE; CREATE SCHEMA public;"))
            conn.execute(text("CREATE EXTENSION IF NOT EXISTS vector;"))
            conn.commit()
            print("OK: public schema cleaned and pgvector extension enabled successfully")
    except Exception as e:
        print(f"WARNING: Could not clean public schema or enable pgvector: {e}")
        
    head = bootstrap()
    print(f"DB schema at Alembic head {head}.")
