"""Regression tests for the learning-path response contract.

`LearningPathResponse.source_session_id` was typed ``Optional[int]`` while
``learning_paths.source_session_id`` is a ``String(36)`` holding an interview-session UUID.
Pydantic coerces on construction, so the mismatch only surfaced at response time: every
interview-generated learning path returned HTTP 500 ``int_parsing`` on read, list, complete,
delete and restore — all five routes carry this response model.

These tests pin the contract from both ends: the model accepts a UUID string, and each route
still declares its model. The list route now answers ``LearningPathSummary`` (C11) while the
four document routes keep ``LearningPathResponse``, so the route guard distinguishes them.
"""

from __future__ import annotations

import uuid

from app.core.time import utcnow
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
        "created_at": utcnow(),
        "updated_at": utcnow(),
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


def test_generation_source_defaults_and_round_trips():
    """The GET must expose the provenance captured at generation time."""
    model = LearningPathResponse(**_payload())
    assert model.generation_source == "llm_generated"
    assert model.model_dump()["generation_source"] == "llm_generated"
    marked = LearningPathResponse(**_payload(generation_source="template_fallback"))
    assert marked.generation_source == "template_fallback"


def test_soft_delete_bookkeeping_is_top_level_not_in_skill_gaps():
    """The list page splits on these fields, and ``skill_gaps`` stays a pure map."""
    model = LearningPathResponse(
        **_payload(
            skill_gaps={"python": 0.4},
            is_deleted=True,
            deleted_at=utcnow(),
        )
    )

    assert model.is_deleted is True
    assert model.deleted_at is not None
    assert model.skill_gaps == {"python": 0.4}


def test_roadmap_stage_accepts_the_prompt_shape_and_legacy_rows():
    """``week`` is "Week 3" in the prompt and an int in older offline rows.

    Legacy topic-tree rows (``topic``/``subtopics``) must still validate and keep
    their extra keys: the detail route has to keep serving paths generated before
    the stage model existed.
    """
    from app.schemas import RoadmapStage

    stage = RoadmapStage(
        week="Week 3",
        skill_focus="Graphs",
        action="Practise BFS",
        why_recommended="Graph questions are common",
        what_it_achieves="You can traverse a graph",
        video={"video_id": "abc123", "title": "Graphs"},
    )
    assert stage.week == "Week 3"
    assert stage.video["video_id"] == "abc123"

    legacy = RoadmapStage.model_validate(
        {
            "topic": "DBMS",
            "subtopics": [{"title": "Indexing", "details": "B-trees"}],
        }
    )
    assert legacy.week is None
    assert legacy.model_dump()["topic"] == "DBMS"

    numeric = RoadmapStage.model_validate({"week": 2, "skill_focus": "SQL"})
    assert numeric.week == 2


def test_every_learning_path_route_declares_its_model():
    """Four document routes use LearningPathResponse; the list uses the summary."""
    import app.main  # noqa: F401  — loads the router graph in dependency order
    from app.learning.router import interview_learning_router, router
    from app.schemas import LearningPathSummary

    full_documents = []
    summaries = []
    for candidate in (router, interview_learning_router):
        for route in candidate.routes:
            model = getattr(route, "response_model", None)
            args = getattr(model, "__args__", ())
            if model is LearningPathResponse or LearningPathResponse in args:
                full_documents.append(route.path)
            if model is LearningPathSummary or LearningPathSummary in args:
                summaries.append(route.path)

    assert set(full_documents) == {
        "/api/learning-paths/{path_id}",
        "/api/learning-paths/{path_id}/progress",
        "/api/learning-paths/{path_id}/schedule",
        "/api/learning-paths/{path_id}/complete",
        "/api/learning-paths/{path_id}/delete",
        "/api/learning-paths/{path_id}/restore",
    }, f"full-document routes changed: {sorted(set(full_documents))}"
    assert set(summaries) == {
        "/api/learning-paths/me",
        "/api/learning-paths/applicant/{applicant_id}",
    }, f"the list must not serialise the full document: {sorted(set(summaries))}"
