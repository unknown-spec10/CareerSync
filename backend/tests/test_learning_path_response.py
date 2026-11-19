"""Regression tests for the learning-path response contract.

`LearningPathResponse.source_session_id` was typed ``Optional[int]`` while
``learning_paths.source_session_id`` is a ``String(36)`` holding an interview-session UUID.
Pydantic coerces on construction, so the mismatch only surfaced at response time: every
interview-generated learning path returned HTTP 500 ``int_parsing`` on read, list, complete,
delete and restore — all five routes carry this response model.

These tests pin the contract from both ends: the model accepts a UUID string, and each route
still declares the model.
"""
from __future__ import annotations

import uuid
from datetime import datetime

import pytest

from app.schemas import LearningPathResponse

SESSION_ID = str(uuid.uuid4())


def _payload(**overrides):
    payload = {
        "id": 1,
        "applicant_id": 7,
        "job_id": None,
        "generated_from": "interview",
        "source_session_id": SESSION_ID,
        "skill_gaps": {"python": 0.4},
        "recommended_courses": [],
        "recommended_projects": [],
        "practice_problems": [],
        "topics_outline": [],
        "priority_skills": ["python"],
        "status": "active",
        "progress_percentage": 0.0,
        "created_at": datetime.utcnow(),
        "updated_at": datetime.utcnow(),
    }
    payload.update(overrides)
    return payload


def test_response_accepts_a_uuid_session_id():
    """The column holds a UUID string; the model must not demand an integer."""
    model = LearningPathResponse(**_payload())
    assert model.source_session_id == SESSION_ID
    assert isinstance(model.source_session_id, str)


def test_response_round_trips_the_session_id_as_a_string():
    """Serialisation must not coerce the UUID into an int (the 500 came from here)."""
    dumped = LearningPathResponse(**_payload()).model_dump()
    assert dumped["source_session_id"] == SESSION_ID


def test_response_still_allows_no_session():
    """Manually generated paths have no source session."""
    model = LearningPathResponse(**_payload(source_session_id=None))
    assert model.source_session_id is None


def test_every_learning_path_route_declares_this_model():
    """Guards the blast radius: all five routes serialize through this schema."""
    import app.main  # noqa: F401  — loads the router graph in dependency order
    from app.learning.router import interview_learning_router, router

    responses = []
    for candidate in (router, interview_learning_router):
        for route in candidate.routes:
            model = getattr(route, "response_model", None)
            if model is LearningPathResponse:
                responses.append(route.path)
            elif getattr(model, "__origin__", None) is list:
                if LearningPathResponse in getattr(model, "__args__", ()):
                    responses.append(route.path)
    assert len(set(responses)) >= 5, f"expected five routes, found {sorted(set(responses))}"
