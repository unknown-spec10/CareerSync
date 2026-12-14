import pathlib
import sys

from sqlalchemy import create_engine, text

# Ensure parent directory is in python path
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

from app.config import settings


def run_migration():
    if not settings.PG_DSN:
        print("Error: PG_DSN is not configured.")
        return

    print("Connecting to database to apply schema migration...")
    engine = create_engine(settings.PG_DSN)

    with engine.connect() as conn:
        print(
            "Adding column 'interviewer_persona' to 'interview_sessions' table (if not exists)..."
        )
        conn.execute(
            text("""
            ALTER TABLE interview_sessions 
            ADD COLUMN IF NOT EXISTS interviewer_persona VARCHAR(50) DEFAULT 'Friendly Senior Engineer';
        """)
        )
        conn.commit()
        print("Migration completed successfully!")


if __name__ == "__main__":
    run_migration()
