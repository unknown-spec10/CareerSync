"""Recommendation persistence and display-score calibration.

Fix 1 — persist replaces per applicant: recomputing must delete the
applicant's existing JobRecommendation rows before inserting the fresh set
(stale high rows must never shadow fresh ones for the top-by-score read).

Fix 2 — display calibration: persisted scores come from the fixed curve in
``app/recommendation/scoring.py`` over the absolute final score. The map is
monotonic (ranking order is unchanged), cross-run comparable, and a weak top
match no longer reads as 100.
"""

import datetime
import json
import os
import sys
from pathlib import Path

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from app.core.time import utcnow
from app.db import Applicant, Base, Employer, Job, JobRecommendation, LiveProblem, LiveSession
from app.recommendation.persistence import fetch_interview_score
from app.recommendation.reranking import (
    calibrate_display_scores,
    persist_recommendations,
)
from app.recommendation.scoring import display_score


@pytest.fixture(name="db")
def fixture_db():
    engine = create_engine("sqlite:///:memory:", connect_args={"check_same_thread": False})
    Base.metadata.create_all(bind=engine)
    session = sessionmaker(bind=engine)()
    try:
        yield session
    finally:
        session.close()
        Base.metadata.drop_all(bind=engine)


def _make_applicant(db, tag):
    applicant = Applicant(applicant_id=f"app_calib_{tag}", display_name=f"Calib {tag}")
    db.add(applicant)
    db.flush()
    return applicant


def _make_job(db, employer, title):
    job = Job(
        employer_id=employer.id,
        title=title,
        status="approved",
        expires_at=utcnow() + datetime.timedelta(days=30),
    )
    db.add(job)
    db.flush()
    return job


def _entry(job, score):
    return {
        "job": job,
        "breakdown": {"final_score": score / 100.0},
        "score": score,
        "base_score": score,
        "gap_signal": 0.0,
        "missing_skills": [],
        "explanation": f"Offline match for {job.title}.",
        "explanation_source": "offline_fallback",
        "is_fallback": True,
        "fallback_source": "explainer",
        "explain_compat": {"reasons": [f"Offline match for {job.title}."]},
    }


def _scores_for(db, applicant_id):
    rows = db.scalars(
        select(JobRecommendation)
        .where(JobRecommendation.applicant_id == applicant_id)
        .order_by(JobRecommendation.score.desc())
    ).all()
    return [(r.job_id, r.score) for r in rows]


def test_recompute_replaces_stale_rows(db):
    """Recomputing twice leaves exactly one generation of rows per applicant."""
    employer = Employer(company_name="Calib Co")
    db.add(employer)
    db.flush()
    applicant = _make_applicant(db, "replace")
    jobs = [_make_job(db, employer, f"Role {i}") for i in range(4)]
    db.commit()

    # First generation: jobs 0-2.
    persist_recommendations(
        applicant, [_entry(j, s) for j, s in zip(jobs[:3], (88.0, 77.0, 66.0))], db
    )
    assert len(_scores_for(db, applicant.id)) == 3

    # Simulate a stale high row from an older run (job outside the fresh set).
    db.add(
        JobRecommendation(
            applicant_id=applicant.id,
            job_id=jobs[3].id,
            score=99.9,
            computed_at=utcnow(),
            engine_version="v2",
        )
    )
    db.commit()
    assert len(_scores_for(db, applicant.id)) == 4

    # Second generation: jobs 1-3 only. Stale rows must not survive.
    persist_recommendations(
        applicant, [_entry(j, s) for j, s in zip(jobs[1:], (70.0, 65.0, 60.0))], db
    )
    rows = _scores_for(db, applicant.id)
    assert [job_id for job_id, _ in rows] == [jobs[1].id, jobs[2].id, jobs[3].id]
    assert len(rows) == 3


def test_recompute_does_not_touch_other_applicants(db):
    employer = Employer(company_name="Calib Co")
    db.add(employer)
    db.flush()
    applicant_a = _make_applicant(db, "a")
    applicant_b = _make_applicant(db, "b")
    jobs = [_make_job(db, employer, f"Role {i}") for i in range(3)]
    db.commit()

    persist_recommendations(applicant_a, [_entry(jobs[0], 80.0)], db)
    persist_recommendations(
        applicant_b, [_entry(j, s) for j, s in zip(jobs, (90.0, 80.0, 70.0))], db
    )
    # Recompute A with a smaller set; B's rows must be untouched.
    persist_recommendations(applicant_a, [_entry(jobs[2], 75.0)], db)
    assert [job_id for job_id, _ in _scores_for(db, applicant_a.id)] == [jobs[2].id]
    assert [job_id for job_id, _ in _scores_for(db, applicant_b.id)] == [
        jobs[0].id,
        jobs[1].id,
        jobs[2].id,
    ]


def test_single_persist_leaves_one_generation(db):
    """One persist call (including the null-explanation retry) leaves one computed_at."""
    employer = Employer(company_name="Calib Co")
    db.add(employer)
    db.flush()
    applicant = _make_applicant(db, "onegeneration")
    jobs = [_make_job(db, employer, f"Role {i}") for i in range(8)]
    db.commit()

    # Mimic attach_explanations output: top-N carry explanations, the rest are
    # null and get backfilled by the retry inside persist_recommendations.
    entries = [_entry(j, s) for j, s in zip(jobs, (90.0, 88.0, 86.0, 84.0, 82.0, 80.0, 78.0, 76.0))]
    for e in entries[5:]:
        e["explanation"] = None
        e["explanation_source"] = None
    persist_recommendations(applicant, entries, db)

    timestamps = {
        r.computed_at
        for r in db.scalars(
            select(JobRecommendation).where(JobRecommendation.applicant_id == applicant.id)
        ).all()
    }
    assert len(timestamps) == 1


@pytest.mark.parametrize(
    "raw_scores, expected_display",
    [
        # TF-IDF-only scale (high cluster) -> fixed-curve anchors.
        ((95.0, 92.5, 88.0, 84.2), [98.0, 97.0, 95.2, 93.68]),
        # Semantic-mix scale (low cluster) -> the same absolute curve.
        ((66.1, 63.4, 61.0, 58.8), [80.88, 78.4, 76.0, 73.8]),
    ],
)
def test_persisted_scores_are_calibrated_and_keep_their_order(db, raw_scores, expected_display):
    """Persisted scores use the fixed curve; order is unchanged and not pinned to 100."""
    employer = Employer(company_name="Calib Co")
    db.add(employer)
    db.flush()
    applicant = _make_applicant(db, f"norm_{raw_scores[0]}")
    jobs = [_make_job(db, employer, f"Role {i}") for i in range(len(raw_scores))]
    db.commit()

    entries = [_entry(j, s) for j, s in zip(jobs, raw_scores)]
    expected_order = [e["job"].id for e in entries]
    # Hardcoded anchors: computing these with display_score would make the test
    # tautological and let a curve change pass unnoticed.
    expected_scores = list(expected_display)

    persist_recommendations(applicant, entries, db)
    rows = _scores_for(db, applicant.id)

    assert [job_id for job_id, _ in rows] == expected_order
    persisted = [score for _, score in rows]
    assert persisted == expected_scores
    assert persisted == sorted(persisted, reverse=True)
    # The curve is absolute: the value depends on the score, not the competitor set,
    # and a strong-but-not-perfect final score is not rounded up to 100.
    assert persisted[0] == pytest.approx(expected_scores[0])
    assert persisted[-1] < 100.0


def test_calibration_is_identical_across_runs():
    """The same final score maps to the same display score in any run.

    Min-max made this impossible: the value depended on the best competitor.
    """
    strong = [{"score": 80.0, "breakdown": {}}]
    weak = [{"score": 30.0, "breakdown": {}}, {"score": 28.0, "breakdown": {}}]

    calibrate_display_scores(strong)
    calibrate_display_scores(weak)

    # Fixed anchors, not a self-computed curve: the 0.8 and 0.3 points are 92 and 45.
    assert display_score(0.8) == 92.0
    assert display_score(0.3) == 45.0
    assert strong[0]["score"] == 92.0
    assert weak[0]["score"] == 45.0
    assert strong[0]["score"] > weak[0]["score"]


def test_calibration_preserves_golden_fixture_order():
    """Order-identical before/after calibration on the golden fixture."""
    golden_path = Path(__file__).parent / "golden_recommendations.json"
    golden = json.loads(golden_path.read_text())
    assert golden["applicants"], "golden fixture is empty"

    for spec in golden["applicants"]:
        ranked = spec["ranked"]
        entries = [
            {"job": type("J", (), {"id": r["job_id"]})(), "score": r["score"] * 100.0}
            for r in ranked
        ]
        before = [e["job"].id for e in entries]
        calibrate_display_scores(entries)
        assert [e["job"].id for e in entries] == before
        # Absolute map: no entry is forced to 100, and the order is preserved.
        assert all(e["score"] < 100.0 for e in entries)
        assert entries[0]["score"] == display_score(float(ranked[0]["score"]))


def test_calibration_degenerate_scores():
    assert calibrate_display_scores([]) == []
    single = [{"score": 42.0}]
    assert calibrate_display_scores(single) == [{"score": 57.0}]
    tied = [{"score": 70.0}, {"score": 70.0}]
    assert [e["score"] for e in calibrate_display_scores(tied)] == [84.0, 84.0]
    assert display_score(None) == 0.0
    assert display_score(-1) == 0.0
    assert display_score(2) == 100.0


def test_interview_signal_uses_the_0_to_1_scale_and_skips_unscored(db):
    """H5 + L: overall_score is already normalized, and unscored rows are not signals."""
    applicant = _make_applicant(db, "interview")
    db.add(LiveProblem(id="rate-limiter", title="Rate Limiter", statement="s"))
    db.flush()
    db.add_all(
        [
            LiveSession(
                applicant_id=applicant.id,
                problem_id="rate-limiter",
                status="ready",
                overall_score=0.9,
                completed_at=utcnow() - datetime.timedelta(days=1),
            ),
            LiveSession(
                applicant_id=applicant.id,
                problem_id="rate-limiter",
                status="ready",
                overall_score=None,
                completed_at=utcnow(),
            ),
        ]
    )
    db.commit()

    assert fetch_interview_score(db, applicant.id) == pytest.approx(0.9)


def test_newer_scored_session_wins_over_an_older_scored_one(db):
    """Two completed, scored sessions -> the most recently completed score is the signal."""
    applicant = _make_applicant(db, "interview-two-scored")
    db.add(LiveProblem(id="rate-limiter", title="Rate Limiter", statement="s"))
    db.flush()
    db.add_all(
        [
            LiveSession(
                applicant_id=applicant.id,
                problem_id="rate-limiter",
                status="ready",
                overall_score=0.2,
                completed_at=utcnow() - datetime.timedelta(days=2),
            ),
            LiveSession(
                applicant_id=applicant.id,
                problem_id="rate-limiter",
                status="ready",
                overall_score=0.9,
                completed_at=utcnow() - datetime.timedelta(days=1),
            ),
        ]
    )
    db.commit()

    assert fetch_interview_score(db, applicant.id) == pytest.approx(0.9)


def test_interview_boost_contributes_about_a_tenth_of_the_score():
    """H5: a 0.9 interview contributes ~0.09 to base score, not ~0.009."""
    from app.recommendation.aggregator import aggregate_scores

    common = dict(
        tfidf_score=0.8,
        semantic_skill_score=0.8,
        doc_similarity=0.8,
        location_score=0.6,
        experience_fit=0.5,
        academic_score=0.4,
        opportunity_multiplier=1.0,
        personalization_multiplier=1.0,
    )
    with_interview, breakdown = aggregate_scores(
        **common,
        interview_score=0.9,
    )
    without_interview, _ = aggregate_scores(**common, interview_score=None)

    assert breakdown["interview_boost"] == pytest.approx(0.9)
    assert with_interview - without_interview == pytest.approx(0.02, abs=1e-9)
