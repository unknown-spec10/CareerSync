#!/usr/bin/env python3
"""Quick verification script for the student + recruiter data model."""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))

from sqlalchemy import func, select  # noqa: E402

from app.db import (  # noqa: E402
    Applicant,
    Employer,
    Job,
    JobApplication,
    JobRecommendation,
    SessionLocal,
    User,
)


def main():
    db = SessionLocal()
    try:
        print("COUNTS")
        print(f"Users: {db.scalar(select(func.count()).select_from(User))}")
        print(f"Students: {db.scalar(select(func.count()).select_from(Applicant))}")
        print(f"Recruiters: {db.scalar(select(func.count()).select_from(Employer))}")
        print(f"Jobs: {db.scalar(select(func.count()).select_from(Job))}")
        print(
            f"Job Recommendations: {db.scalar(select(func.count()).select_from(JobRecommendation))}"
        )
        print(f"Job Applications: {db.scalar(select(func.count()).select_from(JobApplication))}")

        print("\nSAMPLE JOBS")
        for job in db.scalars(select(Job).limit(5)).all():
            print(f"- {job.title} | {job.location_city} | status={job.status}")

        print("\nSAMPLE RECOMMENDATIONS")
        for rec in db.scalars(select(JobRecommendation).limit(5)).all():
            print(f"- applicant={rec.applicant_id} job={rec.job_id} score={rec.score}")
    finally:
        db.close()


if __name__ == "__main__":
    main()
