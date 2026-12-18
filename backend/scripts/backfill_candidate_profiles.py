import pathlib
import sys

# Ensure parent directory is in python path
p = pathlib.Path(__file__).resolve().parents[1]
if str(p) not in sys.path:
    sys.path.insert(0, str(p))

from sqlalchemy import select

from app.db import Applicant, LiveSession, SessionLocal
from app.live_interview.ai_guru import generate_live_ai_guru_profile


def backfill():
    db = SessionLocal()
    try:
        # Query READY live sessions to get unique applicant IDs
        ready_sessions = db.scalars(select(LiveSession).where(LiveSession.status == "ready")).all()
        applicant_ids = list(set([s.applicant_id for s in ready_sessions if s.applicant_id]))

        if not applicant_ids:
            print("No applicants with completed live interview sessions found.")
            return

        applicants_with_sessions = db.scalars(
            select(Applicant).where(Applicant.id.in_(applicant_ids))
        ).all()

        print(
            f"Found {len(applicants_with_sessions)} applicant(s) with completed live interview sessions."
        )

        for app in applicants_with_sessions:
            print(
                f"Generating AI Guru profile for Applicant ID {app.id} ({app.display_name or 'Candidate'})..."
            )
            profile = generate_live_ai_guru_profile(app.id, db)
            if profile:
                print(
                    f"Successfully generated profile for Applicant ID {app.id} (Sessions: {profile.get('sessions_count', 1)})"
                )
            else:
                print(f"Failed to generate profile for Applicant ID {app.id}")

        print("Backfill process finished!")
    except Exception as e:
        print(f"Backfill failed: {e}")
    finally:
        db.close()


if __name__ == "__main__":
    backfill()
