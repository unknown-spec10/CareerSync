"""C11: the applicant-scoped learning-path list is bounded and projected.

``GET /api/learning-paths/applicant/{applicant_id}`` used to return every row with all
four generated JSON documents plus the full ``skill_gaps`` bookkeeping, so a 50-path
account shipped ~315 KB and the list page rendered six fields out of it. The list now
takes ``skip``/``limit`` and answers ``LearningPathSummary``; the by-id route keeps the
full ``LearningPathResponse`` for the detail page.

Measured with the fixture below before the change: 314,622 B for 50 rows; after:
~12 KB (the exact numbers are asserted as a ratio, not a byte count).
"""

from __future__ import annotations

import datetime as dt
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
from app.main import app, get_db  # noqa: E402
from app.schemas import LearningPathResponse  # noqa: E402

STUDENT_ID = 601
ROW_COUNT = 50

# What MyLearningPathsPage reads: the card (id/status/progress/created_at/priority_skills)
# and the trash split/countdown (the top-level is_deleted/deleted_at columns).
SUMMARY_FIELDS = {
    "id",
    "title",
    "skill_gaps",
    "priority_skills",
    "status",
    "progress_percentage",
    "is_deleted",
    "deleted_at",
    "created_at",
}
# Only the detail page renders these; the list must not serialise them.
HEAVY_FIELDS = {
    "topics_outline",
    "recommended_courses",
    "recommended_projects",
    "practice_problems",
}

engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


def _outline(seed: int) -> list:
    return [
        {
            "week": week,
            "skill_focus": f"Skill {seed}-{week}",
            "action": "Read the docs and build a small project. " * 8,
            "resources": [
                {
                    "title": f"Resource {seed}-{week}-{n}",
                    "url": "https://www.youtube.com/watch?v=" + "v" * 11,
                    "video_id": "v" * 11,
                    "thumbnail_url": "https://i.ytimg.com/vi/" + "v" * 11 + "/hqdefault.jpg",
                }
                for n in range(3)
            ],
        }
        for week in range(4)
    ]


@pytest.fixture()
def env():
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()

    db.add(
        User(
            id=STUDENT_ID,
            email="c11.student@example.com",
            password_hash="not-a-real-hash",
            role="student",
            is_active=True,
            is_verified=True,
        )
    )
    db.commit()

    applicant = Applicant(
        user_id=STUDENT_ID,
        applicant_id="app_" + "c" * 32,
        display_name="C11 Student",
    )
    db.add(applicant)
    db.commit()
    db.refresh(applicant)

    now = utcnow()
    paths = []
    for index in range(ROW_COUNT):
        skill_gaps = {
            "python": "weak",
            "dsa": "moderate",
            "sql": "weak",
        }
        trashed = index % 10 == 0
        path = LearningPath(
            applicant_id=applicant.id,
            skill_gaps=skill_gaps,
            is_deleted=trashed,
            # One trashed row per page-of-ten, so the summary must carry the flags.
            deleted_at=(now - dt.timedelta(days=2)) if trashed else None,
            recommended_courses=[
                {
                    "title": f"Course {index}-{n}: a long, realistic video title " + "c" * 60,
                    "url": "https://www.youtube.com/watch?v=" + "v" * 11,
                    "provider": "YouTube",
                    "video_id": "v" * 11,
                    "thumbnail_url": "https://i.ytimg.com/vi/" + "v" * 11 + "/hqdefault.jpg",
                    "duration_minutes": 42.5,
                }
                for n in range(3)
            ],
            recommended_projects=[
                {
                    "title": f"Project {index}",
                    "description": "Build a small service and document the trade-offs. " * 5,
                    "url": "https://example.com/project/" + "p" * 24,
                }
                for _ in range(2)
            ],
            practice_problems=[
                {
                    "title": f"Problem {index}-{n}: two-sum variant",
                    "url": "https://leetcode.com/problems/two-sum/",
                    "platform": "LeetCode",
                    "difficulty": "medium",
                }
                for n in range(4)
            ],
            topics_outline=_outline(index),
            priority_skills=["Python", "SQL", "System Design"],
            status="active",
            progress_percentage=float(index % 5) * 20,
            created_at=now - dt.timedelta(days=index),
        )
        db.add(path)
        paths.append(path)
    db.commit()
    for path in paths:
        db.refresh(path)

    def override_db():
        yield db

    def override_user():
        return db.scalars(select(User).where(User.id == STUDENT_ID)).first()

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[api_deps.get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user
    app.dependency_overrides[get_current_user_optional] = override_user

    client = TestClient(app)
    try:
        yield {
            "client": client,
            "db": db,
            "applicant": applicant,
            "paths": paths,
        }
    finally:
        app.dependency_overrides.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)


def _list_url(env) -> str:
    return f"/api/learning-paths/applicant/{env['applicant'].id}"


def test_default_limit_does_not_hide_the_demo_rows(env):
    response = env["client"].get(_list_url(env))

    assert response.status_code == 200, response.text
    assert len(response.json()) == ROW_COUNT


def test_limit_bounds_the_list(env):
    response = env["client"].get(_list_url(env), params={"limit": 10})

    assert response.status_code == 200, response.text
    assert len(response.json()) == 10


def test_skip_walks_every_row_once_newest_first(env):
    base = _list_url(env)
    everything = env["client"].get(base)
    assert everything.status_code == 200, everything.text

    paged_ids = []
    for skip in range(0, ROW_COUNT, 10):
        page = env["client"].get(base, params={"skip": skip, "limit": 10})
        assert page.status_code == 200, page.text
        paged_ids.extend(row["id"] for row in page.json())

    assert paged_ids == [row["id"] for row in everything.json()]
    assert len(paged_ids) == ROW_COUNT


def test_list_carries_every_field_the_list_page_renders(env):
    response = env["client"].get(_list_url(env))

    assert response.status_code == 200, response.text
    rows = response.json()
    assert len(rows) == ROW_COUNT
    for row in rows:
        assert set(row) == SUMMARY_FIELDS, row
        assert isinstance(row["title"], str) and row["title"]
        assert row["status"] in {"active", "in_progress", "completed"}
        assert isinstance(row["priority_skills"], list)
        assert isinstance(row["progress_percentage"], (int, float))
        assert row["created_at"]

    trashed = [row for row in rows if row["is_deleted"]]
    assert len(trashed) == ROW_COUNT // 10
    assert all(row["deleted_at"] for row in trashed)
    active = [row for row in rows if not row["is_deleted"]]
    assert len(active) == ROW_COUNT - len(trashed)
    assert all(row["deleted_at"] is None for row in active)


def test_list_payload_is_materially_smaller_than_the_detail_documents(env):
    response = env["client"].get(_list_url(env))
    assert response.status_code == 200, response.text
    summary_bytes = len(response.content)

    detail_bytes = 0
    for row in response.json():
        if row["is_deleted"]:
            continue  # the detail route 404s trashed rows by design
        detail = env["client"].get(f"/api/learning-paths/{row['id']}")
        assert detail.status_code == 200, detail.text
        detail_bytes += len(detail.content)

    # The pre-fix list was ~314 KB for this fixture; the summary is ~12 KB. Assert a
    # ratio rather than a byte count so the test survives fixture tweaks.
    assert summary_bytes < detail_bytes * 0.10, (
        f"list payload {summary_bytes} B is not materially smaller than "
        f"{detail_bytes} B of detail documents"
    )


def test_detail_still_returns_the_full_document(env):
    full = next(path for path in env["paths"] if not path.is_deleted)
    response = env["client"].get(f"/api/learning-paths/{full.id}")

    assert response.status_code == 200, response.text
    body = response.json()
    assert set(body) == set(LearningPathResponse.model_fields)
    for field in HEAVY_FIELDS:
        assert body[field], f"{field} missing from the by-id response"


@pytest.mark.parametrize(
    "params",
    [{"limit": 0}, {"limit": -1}, {"limit": 101}, {"skip": -1}],
)
def test_out_of_range_pagination_is_rejected(env, params):
    response = env["client"].get(_list_url(env), params=params)

    assert response.status_code == 422, response.text


def test_me_route_matches_applicant_summary_projection_and_pagination(env):
    applicant_all = env["client"].get(_list_url(env))
    me_all = env["client"].get("/api/learning-paths/me")

    assert applicant_all.status_code == 200, applicant_all.text
    assert me_all.status_code == 200, me_all.text
    assert me_all.json() == applicant_all.json()

    paged_ids = []
    for skip in range(0, ROW_COUNT, 10):
        page = env["client"].get("/api/learning-paths/me", params={"skip": skip, "limit": 10})
        assert page.status_code == 200, page.text
        rows = page.json()
        assert len(rows) == 10
        for row in rows:
            assert set(row) == SUMMARY_FIELDS
        paged_ids.extend(row["id"] for row in rows)

    assert paged_ids == [row["id"] for row in me_all.json()]


@pytest.mark.parametrize(
    "params",
    [{"limit": 0}, {"limit": -1}, {"limit": 101}, {"skip": -1}],
)
def test_me_route_rejects_out_of_range_pagination(env, params):
    response = env["client"].get("/api/learning-paths/me", params=params)

    assert response.status_code == 422, response.text


def test_me_route_returns_404_without_applicant_profile(env):
    db = env["db"]
    no_profile_user = User(
        id=STUDENT_ID + 1,
        email="c11.noprofile@example.com",
        password_hash="not-a-real-hash",
        role="student",
        is_active=True,
        is_verified=True,
    )
    db.add(no_profile_user)
    db.commit()

    def override_no_profile_user():
        return db.scalars(select(User).where(User.id == STUDENT_ID + 1)).first()

    app.dependency_overrides[get_current_user] = override_no_profile_user
    app.dependency_overrides[get_current_user_optional] = override_no_profile_user

    response = env["client"].get("/api/learning-paths/me")
    assert response.status_code == 404, response.text
