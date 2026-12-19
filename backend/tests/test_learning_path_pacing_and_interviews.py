"""Tests for learning-path target-date pacing, .ics calendar export, and live interview matching."""

from __future__ import annotations

import datetime
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import app.api_deps as api_deps  # noqa: E402
from app.auth import get_current_user, get_current_user_optional  # noqa: E402
from app.core.time import utcnow  # noqa: E402
from app.db import Applicant, Base, LearningPath, LiveProblem, LiveSession, User  # noqa: E402
from app.learning.paths import (  # noqa: E402
    build_ics_calendar,
    compute_schedule_pacing,
)
from app.main import app, get_db  # noqa: E402

STUDENT_ID = 811
OTHER_ID = 812

engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


@pytest.fixture()
def env():
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()

    db.add_all(
        [
            User(
                id=STUDENT_ID,
                email="lp.pacing@example.com",
                password_hash="x",
                role="student",
                is_active=True,
                is_verified=True,
            ),
            User(
                id=OTHER_ID,
                email="lp.pacing.other@example.com",
                password_hash="x",
                role="student",
                is_active=True,
                is_verified=True,
            ),
        ]
    )
    db.commit()

    student = Applicant(
        user_id=STUDENT_ID,
        applicant_id="app_" + "c" * 32,
        display_name="Student Pacing",
    )
    other = Applicant(
        user_id=OTHER_ID,
        applicant_id="app_" + "d" * 32,
        display_name="Student Other",
    )
    db.add_all([student, other])
    db.commit()
    db.refresh(student)
    db.refresh(other)

    # Seed bank problems referenced by LiveSession FK
    db.add_all(
        [
            LiveProblem(
                id="rate-limiter",
                title="Design a Sliding-Window Rate Limiter",
                statement="Design a rate limiter.",
                difficulty="medium",
                duration_sec=2700,
                mode="coding",
                starter_code={},
                test_harness={},
            ),
            LiveProblem(
                id="lru-cache",
                title="Design an LRU Cache",
                statement="Design an LRU cache.",
                difficulty="medium",
                duration_sec=2700,
                mode="coding",
                starter_code={},
                test_harness={},
            ),
        ]
    )
    db.commit()

    base_created = utcnow() - datetime.timedelta(days=10)
    path = LearningPath(
        applicant_id=student.id,
        title="DSA & System Design Learning Path",
        skill_gaps={
            "caching": "weak",
            "rate limiting": "weak",
            "distributed systems": "moderate",
            "quantum_telepathy": "weak",
        },
        priority_skills=["Caching", "Rate Limiting", "SQL"],
        topics_outline=[
            {
                "week": "Week 1",
                "skill_focus": "Rate Limiter Foundations",
                "action": "Review sliding-window algorithms.",
            },
            {
                "week": "Week 2",
                "skill_focus": "Caching & LRU Eviction",
                "action": "Implement O(1) cache eviction.",
            },
        ],
        recommended_courses=[
            {"title": "Caching Deep Dive", "url": "https://example.com/caching"},
        ],
        practice_problems=[
            {"title": "LRU Cache", "platform": "LeetCode", "difficulty": "Medium"},
        ],
        status="active",
        progress_percentage=0.0,
        completed_items=[],
        created_at=base_created,
    )
    other_path = LearningPath(
        applicant_id=other.id,
        title="Other Plan",
        skill_gaps={"caching": "weak"},
        priority_skills=["Caching"],
        topics_outline=[{"week": "Week 1", "skill_focus": "Caching", "action": "Read."}],
        status="active",
        progress_percentage=0.0,
        completed_items=[],
        created_at=base_created,
    )
    db.add_all([path, other_path])
    db.commit()
    db.refresh(path)
    db.refresh(other_path)

    state = {"user_id": STUDENT_ID}

    def override_db():
        yield db

    def override_user():
        return db.scalars(select(User).where(User.id == state["user_id"])).first()

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[api_deps.get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user
    app.dependency_overrides[get_current_user_optional] = override_user

    client = TestClient(app)
    try:
        yield {
            "client": client,
            "db": db,
            "student": student,
            "other": other,
            "path": path,
            "other_path": other_path,
            "state": state,
        }
    finally:
        app.dependency_overrides.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)


def test_legacy_path_without_schedule_loads_cleanly(env):
    path = env["path"]
    resp = env["client"].get(f"/api/learning-paths/{path.id}")
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["target_completion_date"] is None
    assert body["weekly_study_hours"] is None
    assert body["preferred_study_days"] is None
    assert body["pacing_status"] is None
    assert body["milestone_due_dates"] == {}


def test_schedule_patch_updates_and_computes_due_dates_and_pacing(env):
    path = env["path"]
    target = (utcnow().date() + datetime.timedelta(days=30)).isoformat()

    resp = env["client"].patch(
        f"/api/learning-paths/{path.id}/schedule",
        json={
            "target_completion_date": target,
            "weekly_study_hours": 4,
            "preferred_study_days": ["Saturday", "Tue", "thu", "tue"],
        },
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["target_completion_date"] == target
    assert body["weekly_study_hours"] == 4
    assert body["preferred_study_days"] == ["tue", "thu", "sat"]
    assert body["pacing_status"] in {"on_track", "behind", "ahead"}
    assert set(body["milestone_due_dates"].keys()) == {
        "milestone:0",
        "milestone:1",
        "course:0",
        "practice:0",
    }
    # Final item lands on target_completion_date
    assert body["milestone_due_dates"]["practice:0"] == target

    # Partial update preserves untouched fields
    partial = env["client"].patch(
        f"/api/learning-paths/{path.id}/schedule",
        json={"weekly_study_hours": 6},
    )
    assert partial.status_code == 200, partial.text
    assert partial.json()["weekly_study_hours"] == 6
    assert partial.json()["target_completion_date"] == target
    assert partial.json()["preferred_study_days"] == ["tue", "thu", "sat"]


def test_schedule_patch_validation_ownership_and_deleted_guards(env):
    path = env["path"]
    other_path = env["other_path"]

    # Invalid day / invalid hours -> 422
    assert (
        env["client"]
        .patch(f"/api/learning-paths/{path.id}/schedule", json={"preferred_study_days": ["funday"]})
        .status_code
        == 422
    )
    assert (
        env["client"]
        .patch(f"/api/learning-paths/{path.id}/schedule", json={"weekly_study_hours": 0})
        .status_code
        == 422
    )
    past_date = (utcnow().date() - datetime.timedelta(days=1)).isoformat()
    past_resp = env["client"].patch(
        f"/api/learning-paths/{path.id}/schedule",
        json={"target_completion_date": past_date},
    )
    assert past_resp.status_code == 422
    # Today (UTC) is allowed; yesterday is rejected.
    today_resp = env["client"].patch(
        f"/api/learning-paths/{path.id}/schedule",
        json={"target_completion_date": utcnow().date().isoformat()},
    )
    assert today_resp.status_code == 200, today_resp.text
    past_gen = env["client"].post(
        "/api/learning-paths/generate",
        json={"target_role": "Backend Engineer", "target_completion_date": past_date},
    )
    assert past_gen.status_code == 422

    # Another student's path -> 404
    assert (
        env["client"]
        .patch(f"/api/learning-paths/{other_path.id}/schedule", json={"weekly_study_hours": 5})
        .status_code
        == 404
    )

    # Soft-deleted path -> 409
    env["client"].post(f"/api/learning-paths/{path.id}/delete")
    assert (
        env["client"]
        .patch(f"/api/learning-paths/{path.id}/schedule", json={"weekly_study_hours": 5})
        .status_code
        == 409
    )


def test_compute_schedule_pacing_states():
    created = datetime.datetime(2026, 12, 1, 12, 0, 0)
    target = datetime.date(2026, 12, 21)  # 20-day span
    lp = LearningPath(
        id=1,
        applicant_id=1,
        skill_gaps={"caching": "weak"},
        topics_outline=[
            {"week": "Week 1", "skill_focus": "A", "action": "Do A"},
            {"week": "Week 2", "skill_focus": "B", "action": "Do B"},
            {"week": "Week 3", "skill_focus": "C", "action": "Do C"},
            {"week": "Week 4", "skill_focus": "D", "action": "Do D"},
        ],
        completed_items=[],
        target_completion_date=target,
        created_at=created,
    )

    # Halfway through (day 10 -> expected 0.50):
    midday = datetime.date(2026, 12, 11)
    lp.completed_items = ["milestone:0", "milestone:1"]  # 0.50 -> on_track
    due_dates, status = compute_schedule_pacing(lp, today=midday)
    assert status == "on_track"
    assert due_dates == {
        "milestone:0": "2026-12-06",
        "milestone:1": "2026-12-11",
        "milestone:2": "2026-12-16",
        "milestone:3": "2026-12-21",
    }

    lp.completed_items = []  # 0.0 vs 0.50 -> behind
    _, status = compute_schedule_pacing(lp, today=midday)
    assert status == "behind"

    lp.completed_items = ["milestone:0", "milestone:1", "milestone:2"]  # 0.75 vs 0.50 -> ahead
    _, status = compute_schedule_pacing(lp, today=midday)
    assert status == "ahead"

    # Past target date with incomplete items -> behind
    _, status = compute_schedule_pacing(lp, today=datetime.date(2026, 12, 25))
    assert status == "behind"


def test_matched_interviews_deterministic_and_verified_from_live_sessions(env):
    path = env["path"]
    db = env["db"]
    student = env["student"]

    # Active (non-ready) session for lru-cache must NOT mark verified;
    # ready session for rate-limiter MUST mark verified.
    db.add_all(
        [
            LiveSession(
                applicant_id=student.id,
                problem_id="lru-cache",
                status="active",
                mode="coding",
            ),
            LiveSession(
                applicant_id=student.id,
                problem_id="rate-limiter",
                status="ready",
                mode="coding",
                overall_score=0.84,
            ),
        ]
    )
    db.commit()

    resp = env["client"].get(f"/api/learning-paths/{path.id}")
    assert resp.status_code == 200, resp.text
    matched = resp.json()["matched_interviews"]
    by_skill = {item["skill"].lower(): item for item in matched}

    assert "caching" in by_skill
    assert by_skill["caching"]["problem_slug"] == "lru-cache"
    assert by_skill["caching"]["mode"] == "coding"
    assert by_skill["caching"]["verified"] is False

    assert "rate limiting" in by_skill
    assert by_skill["rate limiting"]["problem_slug"] == "rate-limiter"
    assert by_skill["rate limiting"]["verified"] is True

    assert "distributed systems" in by_skill
    assert by_skill["distributed systems"]["problem_slug"] == "notification-webhook-system"
    assert by_skill["distributed systems"]["mode"] == "discussion"
    assert by_skill["distributed systems"]["verified"] is False

    # Priority skill not in skill_gaps ("SQL") is also matched
    assert "sql" in by_skill
    assert by_skill["sql"]["problem_slug"] == "top-customers"

    # Unmatched skill produces no link/entry
    assert "quantum_telepathy" not in by_skill


def test_calendar_ics_export_is_valid_rfc5545_and_enforces_ownership(env):
    path = env["path"]
    other_path = env["other_path"]
    target = (utcnow().date() + datetime.timedelta(days=14)).isoformat()

    env["client"].patch(
        f"/api/learning-paths/{path.id}/schedule",
        json={
            "target_completion_date": target,
            "weekly_study_hours": 4,
            "preferred_study_days": ["tue", "thu", "sat"],
        },
    )

    resp = env["client"].get(f"/api/learning-paths/{path.id}/calendar.ics")
    assert resp.status_code == 200
    assert resp.headers["content-type"].startswith("text/calendar")
    assert f"careersync-learning-path-{path.id}.ics" in resp.headers["content-disposition"]

    body = resp.text
    assert "\r\n" in body
    assert body.startswith("BEGIN:VCALENDAR\r\n")
    assert "VERSION:2.0\r\n" in body
    assert "PRODID:-//CareerSync//Learning Path Schedule//EN\r\n" in body
    assert body.endswith("END:VCALENDAR\r\n")
    assert body.count("BEGIN:VEVENT\r\n") >= 4
    assert body.count("BEGIN:VEVENT\r\n") == body.count("END:VEVENT\r\n")
    assert "SUMMARY:Due: Rate Limiter Foundations" in body
    assert "SUMMARY:Study: DSA & System Design Learning Path" in body

    # Every content line respects the 75-octet RFC 5545 limit
    for raw_line in body.split("\r\n"):
        assert len(raw_line.encode("utf-8")) <= 75

    # Ownership & soft-deleted guards
    assert env["client"].get(f"/api/learning-paths/{other_path.id}/calendar.ics").status_code == 404
    env["client"].post(f"/api/learning-paths/{path.id}/delete")
    assert env["client"].get(f"/api/learning-paths/{path.id}/calendar.ics").status_code == 404


def test_build_ics_calendar_works_without_target_date():
    lp = LearningPath(
        id=99,
        applicant_id=1,
        title="Backend, SQL; Prep\\Track",
        skill_gaps={"sql": "weak"},
        topics_outline=[{"week": "Week 1", "skill_focus": "SQL Joins", "action": "Practice."}],
        completed_items=[],
        created_at=datetime.datetime(2026, 12, 19, 10, 0, 0),
    )
    ics = build_ics_calendar(lp, now=datetime.datetime(2026, 12, 19, 10, 0, 0))
    assert "X-WR-CALNAME:Backend\\, SQL\\; Prep\\\\Track\r\n" in ics
    assert "BEGIN:VEVENT\r\n" in ics
    assert "END:VCALENDAR\r\n" in ics
