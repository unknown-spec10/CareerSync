"""Tests for incremental learning-path item progress tracking and path titles."""

from __future__ import annotations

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
from app.db import Applicant, Base, LearningPath, User  # noqa: E402
from app.learning.paths import (  # noqa: E402
    _collect_item_summaries,
    build_default_title,
    collect_item_keys,
)
from app.main import app, get_db  # noqa: E402

STUDENT_ID = 701
OTHER_ID = 702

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
                email="lp.progress@example.com",
                password_hash="x",
                role="student",
                is_active=True,
                is_verified=True,
            ),
            User(
                id=OTHER_ID,
                email="lp.other@example.com",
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
        applicant_id="app_" + "a" * 32,
        display_name="Student A",
    )
    other = Applicant(
        user_id=OTHER_ID,
        applicant_id="app_" + "b" * 32,
        display_name="Student B",
    )
    db.add_all([student, other])
    db.commit()
    db.refresh(student)
    db.refresh(other)

    path = LearningPath(
        applicant_id=student.id,
        title=None,  # Legacy row without stored title
        skill_gaps={"sql": "weak", "system_design": "moderate"},
        priority_skills=["System Design", "SQL", "Caching"],
        topics_outline=[
            {"week": "Week 1", "skill_focus": "Caching", "action": "Review cache-aside."},
        ],
        recommended_courses=[
            {"title": "SQL Indexing", "url": "https://example.com/sql"},
        ],
        recommended_projects=[
            {"title": "Rate Limiter", "description": "Build a token bucket."},
        ],
        practice_problems=[
            {"title": "LRU Cache", "platform": "LeetCode", "difficulty": "Medium"},
        ],
        status="active",
        progress_percentage=0.0,
        completed_items=[],
        created_at=utcnow(),
    )
    other_path = LearningPath(
        applicant_id=other.id,
        title="Other Student Plan",
        skill_gaps={"python": "weak"},
        priority_skills=["Python"],
        topics_outline=[{"week": "Week 1", "skill_focus": "Python", "action": "Practice."}],
        status="active",
        progress_percentage=0.0,
        completed_items=[],
        created_at=utcnow(),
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


def test_legacy_null_title_gets_readable_fallback_on_detail_and_list(env):
    path = env["path"]
    detail = env["client"].get(f"/api/learning-paths/{path.id}")
    assert detail.status_code == 200, detail.text
    assert detail.json()["title"] == "System Design & SQL Learning Path"
    assert detail.json()["completed_items"] == []

    summary = env["client"].get(f"/api/learning-paths/applicant/{env['student'].id}")
    assert summary.status_code == 200, summary.text
    assert summary.json()[0]["title"] == "System Design & SQL Learning Path"


def test_build_default_title_fallbacks():
    assert build_default_title(["Python", "SQL", "Docker"]) == "Python & SQL Learning Path"
    assert build_default_title([], {"system_design": "weak", "sql": "weak"}) == (
        "System Design & Sql Learning Path"
    )
    assert build_default_title([], {"is_deleted": True}, path_id=42) == "Learning Path #42"
    assert build_default_title([], {}) == "Personalized Learning Path"


def test_progress_toggle_transitions_active_in_progress_completed_and_back(env):
    path = env["path"]
    keys = collect_item_keys(path)
    assert keys == ["milestone:0", "course:0", "project:0", "practice:0"]

    # 1 of 4 -> 25.0%, in_progress
    r1 = env["client"].patch(
        f"/api/learning-paths/{path.id}/progress",
        json={"item_key": "milestone:0"},
    )
    assert r1.status_code == 200, r1.text
    body = r1.json()
    assert body["completed_items"] == ["milestone:0"]
    assert body["progress_percentage"] == 25.0
    assert body["status"] == "in_progress"

    # Reload via GET to verify persistence (flag_modified worked)
    reloaded = env["client"].get(f"/api/learning-paths/{path.id}")
    assert reloaded.status_code == 200
    assert reloaded.json()["completed_items"] == ["milestone:0"]
    assert reloaded.json()["status"] == "in_progress"

    # Complete remaining 3 items -> 100.0%, completed
    for key in ["course:0", "project:0", "practice:0"]:
        resp = env["client"].patch(
            f"/api/learning-paths/{path.id}/progress",
            json={"item_key": key, "completed": True},
        )
        assert resp.status_code == 200, resp.text
    assert resp.json()["progress_percentage"] == 100.0
    assert resp.json()["status"] == "completed"
    assert set(resp.json()["completed_items"]) == set(keys)

    # Uncheck one item -> 75.0%, back to in_progress
    r_uncheck = env["client"].patch(
        f"/api/learning-paths/{path.id}/progress",
        json={"item_key": "practice:0", "completed": False},
    )
    assert r_uncheck.status_code == 200, r_uncheck.text
    assert r_uncheck.json()["progress_percentage"] == 75.0
    assert r_uncheck.json()["status"] == "in_progress"

    # Uncheck the rest -> 0.0%, back to active
    for key in ["milestone:0", "course:0", "project:0"]:
        resp = env["client"].patch(
            f"/api/learning-paths/{path.id}/progress",
            json={"item_key": key, "completed": False},
        )
        assert resp.status_code == 200
    assert resp.json()["completed_items"] == []
    assert resp.json()["progress_percentage"] == 0.0
    assert resp.json()["status"] == "active"


def test_complete_endpoint_records_all_item_keys(env):
    path = env["path"]
    resp = env["client"].post(f"/api/learning-paths/{path.id}/complete")
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["status"] == "completed"
    assert body["progress_percentage"] == 100.0
    assert body["completed_items"] == ["milestone:0", "course:0", "project:0", "practice:0"]


def test_progress_validation_ownership_and_soft_delete_guards(env):
    path = env["path"]
    other_path = env["other_path"]

    # Unknown item key -> 400
    bad_key = env["client"].patch(
        f"/api/learning-paths/{path.id}/progress",
        json={"item_key": "course:99"},
    )
    assert bad_key.status_code == 400

    # Unknown path id -> 404
    missing = env["client"].patch(
        "/api/learning-paths/999999/progress",
        json={"item_key": "milestone:0"},
    )
    assert missing.status_code == 404

    # Another student's path -> 404
    foreign = env["client"].patch(
        f"/api/learning-paths/{other_path.id}/progress",
        json={"item_key": "milestone:0"},
    )
    assert foreign.status_code == 404

    # Soft-deleted path -> 409
    env["client"].post(f"/api/learning-paths/{path.id}/delete")
    deleted = env["client"].patch(
        f"/api/learning-paths/{path.id}/progress",
        json={"item_key": "milestone:0"},
    )
    assert deleted.status_code == 409


def test_rename_learning_path_and_guards(env):
    path = env["path"]
    other_path = env["other_path"]

    # Valid rename (with extra whitespace normalized)
    renamed = env["client"].patch(
        f"/api/learning-paths/{path.id}",
        json={"title": "  System Design & SQL Interview Prep  "},
    )
    assert renamed.status_code == 200, renamed.text
    assert renamed.json()["title"] == "System Design & SQL Interview Prep"

    # Reflected on list endpoint
    summary = env["client"].get(f"/api/learning-paths/applicant/{env['student'].id}")
    assert summary.status_code == 200
    assert summary.json()[0]["title"] == "System Design & SQL Interview Prep"

    # Empty / whitespace-only / too long -> 422
    assert (
        env["client"].patch(f"/api/learning-paths/{path.id}", json={"title": ""}).status_code == 422
    )
    assert (
        env["client"].patch(f"/api/learning-paths/{path.id}", json={"title": "   "}).status_code
        == 422
    )
    assert (
        env["client"].patch(f"/api/learning-paths/{path.id}", json={"title": "a" * 161}).status_code
        == 422
    )

    # Ownership & unknown id -> 404
    assert (
        env["client"].patch("/api/learning-paths/999999", json={"title": "New"}).status_code == 404
    )
    assert (
        env["client"]
        .patch(f"/api/learning-paths/{other_path.id}", json={"title": "New"})
        .status_code
        == 404
    )

    # Soft-deleted -> 409
    env["client"].post(f"/api/learning-paths/{path.id}/delete")
    assert (
        env["client"].patch(f"/api/learning-paths/{path.id}", json={"title": "New"}).status_code
        == 409
    )


def test_collect_item_keys_matches_summaries_across_sections_and_malformed_entries():
    lp = LearningPath(
        applicant_id=1,
        topics_outline=[
            None,
            "not-a-dict",
            {"week": "Week 1", "skill_focus": "Caching", "action": "Review cache-aside."},
            {
                "topic": "SQL Indexing",
                "why_it_matters": "Query performance",
                "subtopics": [
                    {"title": "B-Tree Internals", "details": "Page splits"},
                    "ignored-subtopic",
                    {"details": "missing title"},
                ],
            },
            {"skill_focus": "Sharding", "why_recommended": "Scale writes"},
        ],
        recommended_courses=[
            {"title": "Distributed Systems"},
            None,
            "raw-course-string",
        ],
        recommended_projects=[
            {"title": "Rate Limiter", "description": "Token bucket"},
            42,
            None,
        ],
        practice_problems=[
            {"title": "LRU Cache", "practice_focus": "Hash map + DLL"},
            ["unexpected-list"],
            None,
        ],
        skill_gaps={"sql": "weak"},
    )

    summaries = _collect_item_summaries(lp)
    keys = collect_item_keys(lp)

    expected_keys = [
        "milestone:0",
        "topic:0",
        "topic:1",
        "milestone:1",
        "course:0",
        "course:1",
        "course:2",
        "project:0",
        "project:1",
        "project:2",
        "practice:0",
        "practice:1",
        "practice:2",
    ]
    assert keys == expected_keys
    assert [key for key, _, _ in summaries] == keys
    assert summaries[4:7] == [
        ("course:0", "Distributed Systems", "Recommended course"),
        ("course:1", "Course 2", "Recommended course"),
        ("course:2", "Course 3", "Recommended course"),
    ]
    assert summaries[7:10] == [
        ("project:0", "Rate Limiter", "Token bucket"),
        ("project:1", "Project 2", ""),
        ("project:2", "Project 3", ""),
    ]
    assert summaries[10:13] == [
        ("practice:0", "LRU Cache", "Hash map + DLL"),
        ("practice:1", "Practice 2", "Practice problem"),
        ("practice:2", "Practice 3", "Practice problem"),
    ]


def test_collect_item_keys_matches_summaries_for_skill_gaps_fallback():
    lp = LearningPath(
        applicant_id=1,
        topics_outline=[],
        recommended_courses=None,
        recommended_projects=None,
        practice_problems=None,
        skill_gaps={
            "is_deleted": False,
            "deleted_at": None,
            "session_id": "abc",
            "sql": "weak",
            "caching": "weak",
            "indexing": "moderate",
            "sharding": "weak",
            "replication": "weak",
            "transactions": "weak",
            "extra_seventh_skill": "weak",
        },
    )

    summaries = _collect_item_summaries(lp)
    keys = collect_item_keys(lp)

    assert keys == [f"topic:{idx}" for idx in range(6)]
    assert [key for key, _, _ in summaries] == keys
    assert [title for _, title, _ in summaries] == [
        "sql",
        "caching",
        "indexing",
        "sharding",
        "replication",
        "transactions",
    ]
