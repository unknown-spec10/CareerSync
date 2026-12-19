"""Regressions for the learning-path generator's validate-before-charge boundary.

The provider reply used to be trusted verbatim: a syntactically valid JSON object with a
string in ``roadmap_stages`` was persisted and paid for, then failed response validation
with a 500 on every read. The ledger key was bound only to the session, so a hard purge
left a stale spend that made regeneration free. Videos were copied straight from the
reply, and the per-applicant daily cap was an advisory COUNT.

Each test owns a private in-memory engine (tests never use ``SessionLocal``), and the
HTTP tests override both dependency seams the way the rest of the learning suite does.
"""

from __future__ import annotations

import datetime
import json
import sys
import threading
import uuid
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import app.api_deps as api_deps  # noqa: E402
import app.learning.generator as generator  # noqa: E402
import app.learning.prompts as prompts  # noqa: E402
from app.auth import get_current_user, get_current_user_optional  # noqa: E402
from app.config import settings  # noqa: E402
from app.core.time import utcnow  # noqa: E402
from app.db import (  # noqa: E402
    Applicant,
    Base,
    CreditAccount,
    CreditTransaction,
    CreditUsageStats,
    LiveDebrief,
    LiveProblem,
    LiveSession,
    SystemConfiguration,
    User,
)
from app.main import app, get_db  # noqa: E402


@pytest.fixture()
def env():
    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)
    factory = sessionmaker(autocommit=False, autoflush=False, bind=engine)
    db = factory()

    tag = uuid.uuid4().hex[:8]
    user = User(
        email=f"hardening_{tag}@example.com",
        password_hash="x",
        role="student",
        name="Hardening",
        is_active=True,
        is_verified=True,
    )
    db.add(user)
    db.commit()
    applicant = Applicant(
        user_id=user.id,
        applicant_id=f"app_{tag}",
        display_name="Hardening",
    )
    db.add(applicant)
    db.commit()
    db.refresh(applicant)

    account = CreditAccount(
        applicant_id=applicant.id,
        current_credits=50,
        total_earned=50,
        next_refill_at=utcnow() + datetime.timedelta(days=7),
        weekly_credit_limit=60,
    )
    db.add(account)
    db.commit()
    db.add(CreditUsageStats(account_id=account.id))
    db.commit()

    def _session_with_weak_skill(suffix: str) -> LiveSession:
        if db.get(LiveProblem, "rate-limiter") is None:
            db.add(LiveProblem(id="rate-limiter", title="Rate Limiter", statement="s"))
            db.flush()
        session = LiveSession(
            id=str(uuid.uuid4()),
            applicant_id=applicant.id,
            problem_id="rate-limiter",
            status="ready",
            overall_score=0.3,
            completed_at=utcnow(),
        )
        db.add(session)
        db.flush()
        db.add(
            LiveDebrief(
                session_id=session.id,
                payload={
                    "executive_summary": "Weak on Python concurrency.",
                    "rubric": {
                        "problem_solving": {
                            "score": 1,
                            "max": 5,
                            "summary": "Misunderstood the GIL.",
                        },
                        "code_quality": {"score": 3, "max": 5, "summary": "Adequate."},
                        "communication": {"score": 3, "max": 5, "summary": "Adequate."},
                        "ai_collaboration": {"score": 3, "max": 5, "summary": "Adequate."},
                    },
                    "key_moments": [
                        {
                            "id": "m1",
                            "timestamp": "01:00",
                            "headline": "Python GIL gaps",
                            "code_diff": "",
                            "note": "Shallow answer.",
                        }
                    ],
                    "study_plan": [
                        {"title": "GIL and threads", "detail": "Rehearse the GIL model."}
                    ],
                },
            )
        )
        db.commit()
        return session

    session = _session_with_weak_skill("a")
    session2 = _session_with_weak_skill("b")

    def override_db():
        yield db

    def override_user():
        return db.scalars(select(User).where(User.id == user.id)).first()

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[api_deps.get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user
    app.dependency_overrides[get_current_user_optional] = override_user

    client = TestClient(app)
    try:
        yield {
            "client": client,
            "db": db,
            "factory": factory,
            "engine": engine,
            "user": user,
            "applicant": applicant,
            "account": account,
            "session": session,
            "session2": session2,
        }
    finally:
        app.dependency_overrides.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)
        engine.dispose()


def _one_objective(**overrides):
    objective = {
        "id": "O1",
        "title": "Master the Python core",
        "evidence": "Misunderstood the GIL.",
        "youtube_queries": ["python core tutorial", "python core explained"],
        "leetcode_tags": ["array"],
        "leetcode_difficulty_hint": "Easy",
        "kind": "coding",
    }
    objective.update(overrides)
    return objective


def _offline(monkeypatch):
    """No YouTube key, no LeetCode call, no chat provider unless a test opts in."""
    monkeypatch.setattr(settings, "YOUTUBE_DATA_API_KEY", "")
    monkeypatch.setattr(
        generator,
        "diagnose_objectives",
        lambda **kw: [_one_objective()],
    )
    monkeypatch.setattr(generator, "fetch_leetcode_candidates", lambda *a, **k: [])


def _candidate_problem(**overrides):
    problem = {
        "title": "Two Sum",
        "platform": "LeetCode",
        "difficulty": "Easy",
        "url": "https://leetcode.com/problems/two-sum/",
        "slug": "two-sum",
        "tags": ["array", "hash table"],
        "objective_id": "O1",
    }
    problem.update(overrides)
    return problem


def _valid_payload(**overrides):
    """A grounded-assembly reply: stages pick resources by ref, never raw objects."""
    payload = {
        "roadmap_stages": [
            {
                "week": "Week 1",
                "objective_ref": "O1",
                "skill_focus": "Python",
                "action": "Master the language core.",
                "why_recommended": "Python is the weakest skill.",
                "what_it_achieves": "You can read and write idiomatic Python.",
                "video_ref": None,
                "problems": [],
            }
        ],
        "recommended_projects": [
            {
                "title": "Core drills",
                "description": "Build small core-language drills; done when each passes its checks.",
                "skills_practiced": ["Python"],
            }
        ],
    }
    payload.update(overrides)
    return payload


def _spends(db):
    return db.scalars(select(CreditTransaction).filter_by(transaction_type="spend")).all()


def _generate(client, session_id):
    return client.post(f"/api/interview/generate-learning-path/{session_id}")


# ---------------------------------------------------------------------------
# C1 — validate the provider's structure before persisting or charging
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("bad_payload", [{}, {"roadmap_stages": "oops"}])
def test_a_structurally_invalid_provider_reply_is_aborted_cleanly(env, monkeypatch, bad_payload):
    """Malformed-but-parseable JSON must be 4xx with no artefact and no debit."""
    _offline(monkeypatch)
    monkeypatch.setattr(generator, "assemble_curriculum", lambda **kw: bad_payload)
    db = env["db"]

    response = _generate(env["client"], env["session"].id)

    assert response.status_code == 422, response.text
    assert "could not be generated" in response.json()["detail"].lower()
    assert db.scalar(select(func.count()).select_from(Applicant)) == 1  # no collateral writes
    assert db.scalar(select(func.count()).select_from(generator.LearningPath)) == 0
    assert _spends(db) == []
    db.refresh(env["account"])
    assert env["account"].current_credits == 50


def test_a_valid_provider_reply_is_still_persisted_and_charged_once(env, monkeypatch):
    """The check -> work -> charge_for_success order is unchanged for good payloads."""
    _offline(monkeypatch)
    monkeypatch.setattr(generator, "assemble_curriculum", lambda **kw: _valid_payload())
    db = env["db"]

    response = _generate(env["client"], env["session"].id)

    assert response.status_code == 200, response.text
    assert response.json()["already_exists"] is False
    assert db.scalar(select(func.count()).select_from(generator.LearningPath)) == 1
    spends = _spends(db)
    assert len(spends) == 1
    assert spends[0].reference_id == response.json()["path_id"]
    db.refresh(env["account"])
    assert env["account"].current_credits == 40

    # Detail GET used to 500 on the malformed row; the valid one must serve.
    detail = env["client"].get(f"/api/learning-paths/{response.json()['path_id']}")
    assert detail.status_code == 200, detail.text


# ---------------------------------------------------------------------------
# M2 — resources come only from retrieval, and only by V*/P* ref
# ---------------------------------------------------------------------------


def test_a_hallucinated_video_ref_aborts_after_one_repair_when_no_key(env, monkeypatch):
    """An unknown V-ref can never hydrate: one repair attempt, then 422 unpaid."""
    payload = _valid_payload()
    payload["roadmap_stages"][0]["video_ref"] = "V9"
    _offline(monkeypatch)
    calls = []

    def _assemble(**kw):
        calls.append(kw)
        return payload

    monkeypatch.setattr(generator, "assemble_curriculum", _assemble)
    db = env["db"]

    response = _generate(env["client"], env["session"].id)

    assert response.status_code == 422, response.text
    assert len(calls) == 2  # initial attempt + exactly one repair
    assert "V9" in calls[1]["repair_feedback"]
    assert db.scalar(select(func.count()).select_from(generator.LearningPath)) == 0
    assert _spends(db) == []
    db.refresh(env["account"])
    assert env["account"].current_credits == 50


def test_only_retrieved_refs_hydrate_and_repair_can_fix_a_bad_ref(env, monkeypatch):
    query = f"python full tutorial {uuid.uuid4().hex}"
    monkeypatch.setattr(
        generator,
        "diagnose_objectives",
        lambda **kw: [_one_objective(youtube_queries=[query, f"{query} explained"])],
    )
    monkeypatch.setattr(
        generator,
        "fetch_leetcode_candidates",
        lambda *a, **k: [_candidate_problem()],
    )
    monkeypatch.setattr(settings, "YOUTUBE_DATA_API_KEY", "test-key")
    monkeypatch.setattr(
        generator,
        "search_youtube_with_rotation",
        lambda q, keys=None, max_results=5, timeout=10.0: [
            {
                "video_id": "discovered",
                "title": "Python Full Course",
                "channel": "freeCodeCamp.org",
                "published_at": utcnow().strftime("%Y-%m-%dT%H:%M:%SZ"),
            }
        ],
    )
    monkeypatch.setattr(
        generator,
        "fetch_video_stats_with_rotation",
        lambda ids, keys=None: {
            "discovered": {
                "view_count": 200_000,
                "like_count": 15_000,
                "duration_seconds": 2700,
            }
        },
    )
    bad = _valid_payload()
    bad["roadmap_stages"][0]["video_ref"] = "V99"
    bad["roadmap_stages"][0]["problems"] = [
        {"problem_ref": "P1", "practice_focus": "Narrate before coding."},
    ]
    bad["roadmap_stages"].append(
        {
            "week": "Week 2",
            "objective_ref": "O1",
            "skill_focus": "Python",
            "action": "Practise.",
            "why_recommended": "Because.",
            "what_it_achieves": "Skill.",
            "video_ref": "invented",
            "problems": [],
        }
    )
    fixed = _valid_payload()
    fixed["roadmap_stages"][0]["video_ref"] = "V1"
    fixed["roadmap_stages"][0]["problems"] = [
        {"problem_ref": "P1", "practice_focus": "Narrate before coding."},
    ]
    fixed["roadmap_stages"].append(
        {
            "week": "Week 2",
            "objective_ref": "O1",
            "skill_focus": "Python",
            "action": "Practise.",
            "why_recommended": "Because.",
            "what_it_achieves": "Skill.",
            "video_ref": None,
            "problems": [],
        }
    )
    replies = [bad, fixed]
    monkeypatch.setattr(
        generator,
        "assemble_curriculum",
        lambda **kw: replies.pop(0),
    )
    db = env["db"]

    response = _generate(env["client"], env["session"].id)

    assert response.status_code == 200, response.text
    row = db.scalars(select(generator.LearningPath)).first()
    assert [course["video_id"] for course in row.recommended_courses] == ["discovered"]
    assert row.topics_outline[0]["video"]["video_id"] == "discovered"
    assert "video" not in row.topics_outline[1]
    assert row.practice_problems[0]["title"] == "Two Sum"
    assert row.practice_problems[0]["practice_focus"] == "Narrate before coding."
    assert len(_spends(db)) == 1


def test_empty_primary_search_uses_the_backup_query(env, monkeypatch):
    """Real-run regression: the primary query returned zero items, so generation
    shipped a video-less path. The objective's backup query must be tried when
    the primary yields fewer than three floor survivors."""
    monkeypatch.setattr(settings, "YOUTUBE_DATA_API_KEY", "test-key")
    primary_query = f"obscure long tail query {uuid.uuid4().hex}"
    backup_query = f"python threading tutorial {uuid.uuid4().hex}"
    monkeypatch.setattr(
        generator,
        "diagnose_objectives",
        lambda **kw: [_one_objective(youtube_queries=[primary_query, backup_query])],
    )
    monkeypatch.setattr(
        generator,
        "fetch_leetcode_candidates",
        lambda *a, **k: [_candidate_problem()],
    )

    def fake_search(q, keys=None, max_results=5, timeout=10.0):
        if q == primary_query:
            return []
        return [
            {
                "video_id": "fallback1",
                "title": "Python threading tutorial",
                "channel": "Some Channel",
                "published_at": utcnow().strftime("%Y-%m-%dT%H:%M:%SZ"),
            }
        ]

    monkeypatch.setattr(generator, "search_youtube_with_rotation", fake_search)
    monkeypatch.setattr(
        generator,
        "fetch_video_stats_with_rotation",
        lambda ids, keys=None: {
            "fallback1": {"view_count": 5_000, "like_count": 100, "duration_seconds": 900}
        },
    )
    payload = _valid_payload()
    payload["roadmap_stages"][0]["video_ref"] = "V1"
    payload["roadmap_stages"][0]["problems"] = [
        {"problem_ref": "P1", "practice_focus": "Narrate before coding."},
    ]
    monkeypatch.setattr(generator, "assemble_curriculum", lambda **kw: payload)
    db = env["db"]

    response = _generate(env["client"], env["session"].id)

    assert response.status_code == 200, response.text
    row = db.scalars(select(generator.LearningPath)).first()
    assert [course["video_id"] for course in row.recommended_courses] == ["fallback1"]
    assert row.topics_outline[0]["video"]["video_id"] == "fallback1"


def test_hydrate_rejects_duplicates_uncovered_objectives_and_project_urls():
    """Quality validation replaces the old lexical attach: semantic refs either
    resolve uniquely and cover every objective, or the reply is rejected."""
    objectives = [_one_objective(), _one_objective(id="O2", title="Second objective")]
    video_by_ref = {"V1": {"video_id": "v1", "title": "T", "url": "u"}}
    problem_by_ref = {"P1": _candidate_problem()}

    def _stage(**over):
        stage = {
            "week": "Week 1",
            "objective_ref": "O1",
            "skill_focus": "S",
            "action": "Do.",
            "why_recommended": "W",
            "what_it_achieves": "A",
            "video_ref": "V1",
            "problems": [{"problem_ref": "P1", "practice_focus": "Focus."}],
        }
        stage.update(over)
        return stage

    def _payload(stages):
        return {
            "roadmap_stages": stages,
            "recommended_projects": [
                {
                    "title": "P",
                    "description": "Build it.",
                    "skills_practiced": ["Python"],
                }
            ],
        }

    def _hydrate(payload):
        return generator._hydrate_and_validate(
            payload,
            objectives=objectives,
            video_by_ref=video_by_ref,
            problem_by_ref=problem_by_ref,
            skill_gaps={},
        )

    # Duplicate video across stages.
    with pytest.raises(generator._AssemblyValidationError, match="more than one stage"):
        _hydrate(_payload([_stage(), _stage(objective_ref="O2")]))
    # Second objective uncovered.
    with pytest.raises(generator._AssemblyValidationError, match="no stage covers"):
        _hydrate(_payload([_stage()]))
    # Missing practice_focus on a selected problem.
    with pytest.raises(generator._AssemblyValidationError, match="practice_focus is required"):
        _hydrate(
            _payload(
                [
                    _stage(problems=[{"problem_ref": "P1", "practice_focus": " "}]),
                    _stage(objective_ref="O2", video_ref=None, problems=[]),
                ]
            )
        )
    # URL smuggled into a project description.
    bad_project = _payload([_stage(), _stage(objective_ref="O2", video_ref=None, problems=[])])
    bad_project["recommended_projects"][0]["description"] = "Build it, see https://example.com/x"
    with pytest.raises(generator._AssemblyValidationError, match="contains a URL"):
        _hydrate(bad_project)
    # Honest nulls validate when coverage and grounding hold.
    ok = _hydrate(
        _payload(
            [
                _stage(),
                _stage(objective_ref="O2", video_ref=None, problems=[]),
            ]
        )
    )
    assert ok["recommended_courses"][0]["video_id"] == "v1"
    assert "video" not in ok["roadmap_stages"][1]
    assert ok["practice_problems"][0]["practice_focus"] == "Focus."


def test_hydrate_with_empty_pools_demands_null_and_empty_problems_in_its_errors():
    """Empty V/P pools: the repair feedback must state the only legal values,
    not invite a ref that cannot exist (which would burn the repair pass)."""
    objectives = [_one_objective()]

    def _payload(**stage_over):
        stage = {
            "week": "Week 1",
            "objective_ref": "O1",
            "skill_focus": "S",
            "action": "Do.",
            "why_recommended": "W",
            "what_it_achieves": "A",
            "video_ref": None,
            "problems": [],
        }
        stage.update(stage_over)
        return {
            "roadmap_stages": [stage],
            "recommended_projects": [
                {
                    "title": "P",
                    "description": "Build it.",
                    "skills_practiced": ["Python"],
                }
            ],
        }

    def _hydrate(payload):
        return generator._hydrate_and_validate(
            payload,
            objectives=objectives,
            video_by_ref={},
            problem_by_ref={},
            skill_gaps={},
        )

    with pytest.raises(generator._AssemblyValidationError, match="video_ref must be null"):
        _hydrate(_payload(video_ref="V1"))
    with pytest.raises(generator._AssemblyValidationError, match=r"problems must be \[\]"):
        _hydrate(_payload(problems=[{"problem_ref": "P1", "practice_focus": "Focus."}]))
    # The honest empty shape itself validates: the grounding floor is
    # min(2, 0) = 0 when no candidates exist at all.
    ok = _hydrate(_payload())
    assert ok["recommended_courses"] == []
    assert ok["practice_problems"] == []


def test_assemble_prompt_forbids_refs_when_candidate_pools_are_empty(monkeypatch):
    """Call #2 must be told explicitly that an empty list means null/[], or the
    V4/P2 examples in the generic instructions invite invented refs."""
    prompts_seen = []

    def _capture(**kwargs):
        prompts_seen.append(kwargs["messages"][0]["content"])
        return {"content": "{}"}

    monkeypatch.setattr(prompts.llm_router, "generate_chat_completion", _capture)
    habit_objective = _one_objective(kind="habit_drill", leetcode_tags=[])

    prompts.assemble_curriculum(
        objectives=[habit_objective],
        video_candidates=[],
        problem_candidates=[],
        target_role="Developer",
        experience_level="junior",
    )
    empty_prompt = prompts_seen.pop()
    assert "video candidate list is EMPTY" in empty_prompt
    assert '"video_ref" MUST be null' in empty_prompt
    assert 'never invent one, not even "V1"' in empty_prompt
    assert "practice problem candidate list is EMPTY" in empty_prompt
    assert '"problems" MUST be []' in empty_prompt
    assert 'never invent one, not even "P1"' in empty_prompt
    assert "habit-drill objectives too" in empty_prompt

    # With candidates present the prohibition must not appear.
    prompts.assemble_curriculum(
        objectives=[habit_objective],
        video_candidates=[{"ref": "V1", "title": "T"}],
        problem_candidates=[{"ref": "P1", "title": "P"}],
        target_role="Developer",
        experience_level="junior",
    )
    assert "candidate list is EMPTY" not in prompts_seen.pop()

    # And a repair pass on empty pools must not tell the model to keep refs.
    prompts.assemble_curriculum(
        objectives=[habit_objective],
        video_candidates=[],
        problem_candidates=[],
        target_role="Developer",
        experience_level="junior",
        repair_feedback="video_ref 'V1' cannot be used",
    )
    repair_prompt = prompts_seen.pop()
    assert "Set every video_ref to null and every problems list to []" in repair_prompt
    assert "Keep every video_ref/problem_ref a ref" not in repair_prompt


def test_generation_with_no_key_empty_problem_pool_and_only_habit_drills(env, monkeypatch):
    """Edge: no YouTube key + empty LeetCode pool + every objective a habit
    drill. Assembly sees two empty pools and must ship honest null/[] stages
    (grounding floor 0), charged once — no invented refs, no repair needed."""
    _offline(monkeypatch)
    monkeypatch.setattr(
        generator,
        "diagnose_objectives",
        lambda **kw: [
            _one_objective(title="Narrate trade-offs aloud", kind="habit_drill", leetcode_tags=[]),
            _one_objective(
                id="O2",
                title="Explain pasted code before trusting it",
                kind="habit_drill",
                leetcode_tags=[],
            ),
        ],
    )
    captured = {}

    def _assemble(**kw):
        captured.update(kw)
        return _valid_payload(
            roadmap_stages=[
                {
                    "week": "Week 1",
                    "objective_ref": "O1",
                    "skill_focus": "Narrate trade-offs aloud",
                    "action": "Narrate constraints and complexity before coding.",
                    "why_recommended": "Communication was weak.",
                    "what_it_achieves": "Trade-offs are audible in the interview.",
                    "video_ref": None,
                    "problems": [],
                },
                {
                    "week": "Week 2",
                    "objective_ref": "O2",
                    "skill_focus": "Explain pasted code before trusting it",
                    "action": "Explain every pasted line before running it.",
                    "why_recommended": "AI collaboration was weak.",
                    "what_it_achieves": "No unexplained code is submitted.",
                    "video_ref": None,
                    "problems": [],
                },
            ]
        )

    monkeypatch.setattr(generator, "assemble_curriculum", _assemble)
    db = env["db"]

    response = _generate(env["client"], env["session"].id)

    assert response.status_code == 200, response.text
    assert captured["video_candidates"] == []
    assert captured["problem_candidates"] == []
    assert captured["repair_feedback"] is None  # no repair pass burned
    row = db.scalars(select(generator.LearningPath)).first()
    assert row.recommended_courses == []
    assert row.practice_problems == []
    assert len(row.topics_outline) == 2
    assert all("video" not in stage for stage in row.topics_outline)
    assert len(_spends(db)) == 1
    db.refresh(env["account"])
    assert env["account"].current_credits == 40


# ---------------------------------------------------------------------------
# M3 — the per-applicant daily cap is re-checked inside a process lock
# ---------------------------------------------------------------------------


def test_two_interleaved_generations_with_a_limit_of_one_charge_once(env, monkeypatch):
    _offline(monkeypatch)
    db = env["db"]
    db.add(SystemConfiguration(key="learning_path_daily_limit", value="1"))
    db.commit()
    db2 = env["factory"]()

    entered = threading.Event()
    release = threading.Event()
    b_resolved = threading.Event()
    b_in_lock = threading.Event()
    calls = []
    results: dict[str, object] = {}

    original_resolve = generator._applicant_id_for_generation
    original_spend_lookup = generator._existing_spend_for_session

    def tracked_resolve(session_id, db_):
        applicant_id = original_resolve(session_id, db_)
        if session_id == env["session2"].id:
            b_resolved.set()  # B is about to contend for the lock
        return applicant_id

    def tracked_spend_lookup(db_, applicant_id, session_id):
        if session_id == env["session2"].id:
            b_in_lock.set()  # B has acquired the lock and is past the idempotency read
        return original_spend_lookup(db_, applicant_id, session_id)

    monkeypatch.setattr(generator, "_applicant_id_for_generation", tracked_resolve)
    monkeypatch.setattr(generator, "_existing_spend_for_session", tracked_spend_lookup)

    def blocking_build(**kwargs):
        calls.append(kwargs)
        if len(calls) == 1:
            entered.set()
            assert release.wait(10), "the first generation was never released"
        return _valid_payload()

    monkeypatch.setattr(generator, "assemble_curriculum", blocking_build)

    def run_a():
        try:
            results["a"] = generator.generate_learning_path(env["session"].id, db)
        except BaseException as exc:  # pragma: no cover - surfaced by the assertions
            results["a_error"] = exc

    def run_b():
        try:
            results["b"] = generator.generate_learning_path(env["session2"].id, db2)
        except BaseException as exc:
            results["b_error"] = exc

    thread_a = threading.Thread(target=run_a)
    thread_b = threading.Thread(target=run_b)
    try:
        thread_a.start()
        assert entered.wait(10), "A never reached the provider call"
        thread_b.start()
        assert b_resolved.wait(10), "B never resolved its session"
        assert not b_in_lock.wait(0.05), "B passed the count check while A was working"
        release.set()
        thread_a.join(10)
        thread_b.join(10)
    finally:
        release.set()
        thread_a.join(10)
        thread_b.join(10)
        db2.close()

    assert not thread_a.is_alive() and not thread_b.is_alive()
    assert "a_error" not in results, results.get("a_error")
    assert isinstance(results.get("b_error"), ValueError), results
    assert "Daily limit reached" in str(results["b_error"])
    assert len(calls) == 1, "B must be rejected before it does any paid work"
    assert db.scalar(select(func.count()).select_from(generator.LearningPath)) == 1
    assert len(_spends(db)) == 1


# ---------------------------------------------------------------------------
# M4 — a hard-purged path must not make its spend an idempotent hit
# ---------------------------------------------------------------------------


def test_regenerating_after_a_purge_never_delivers_a_free_path(env, monkeypatch):
    _offline(monkeypatch)
    monkeypatch.setattr(generator, "assemble_curriculum", lambda **kw: _valid_payload())
    db = env["db"]

    first = _generate(env["client"], env["session"].id)
    assert first.status_code == 200, first.text
    path = db.get(generator.LearningPath, first.json()["path_id"])
    db.delete(path)  # the retention purge hard-deletes the row, not the ledger key
    db.commit()

    second = _generate(env["client"], env["session"].id)

    assert second.status_code == 409, second.text
    assert "start a new interview" in second.json()["detail"].lower()
    assert db.scalar(select(func.count()).select_from(generator.LearningPath)) == 0
    assert len(_spends(db)) == 1
    db.refresh(env["account"])
    assert env["account"].current_credits == 40


def test_a_spend_pointing_at_another_sessions_path_fails_fast_without_generating(env, monkeypatch):
    """Fail-fast purge guard: this session's spend key references a path that
    belongs to a different session (row-id reuse after a replacement). The
    charge-time guard used to discover this only after a full generation;
    the request must now 409 before any LLM work runs."""
    _offline(monkeypatch)
    db = env["db"]
    other_path = generator.LearningPath(
        applicant_id=env["applicant"].id,
        generated_from="interview",
        source_session_id="00000000-0000-0000-0000-000000000000",
        skill_gaps={},
        status="active",
        progress_percentage=0.0,
    )
    db.add(other_path)
    db.flush()
    db.add(
        CreditTransaction(
            account_id=env["account"].id,
            transaction_type="spend",
            amount=-10,
            balance_after=40,
            activity_type="learning_path_generation",
            reference_id=other_path.id,
            description="prior spend keyed to this session",
            idempotency_key=f"learning_path:{env['session'].id}",
        )
    )
    db.commit()

    def _must_not_assemble(**_kwargs):
        raise AssertionError("generation ran despite the mismatched prior spend")

    monkeypatch.setattr(generator, "assemble_curriculum", _must_not_assemble)

    response = _generate(env["client"], env["session"].id)

    assert response.status_code == 409, response.text
    assert "start a new interview" in response.json()["detail"].lower()
    assert (
        db.scalar(select(func.count()).select_from(generator.LearningPath)) == 1
    )  # only the other session's row
    assert len(_spends(db)) == 1  # the seeded prior spend; nothing new charged


def test_by_session_probe_resolves_active_path_and_hides_trashed(env):
    """The debrief page's read-only probe: none -> null, active -> its id,
    trashed -> null (the trigger route restores it when chosen), unknown
    session -> 404. The probe itself never generates or charges."""
    db = env["db"]
    session_id = env["session"].id

    probe = env["client"].get(f"/api/learning-paths/by-session/{session_id}")
    assert probe.status_code == 200, probe.text
    assert probe.json() == {"path_id": None}

    path = generator.LearningPath(
        applicant_id=env["applicant"].id,
        generated_from="interview",
        source_session_id=str(session_id),
        skill_gaps={},
        status="active",
        progress_percentage=0.0,
    )
    db.add(path)
    db.commit()
    db.refresh(path)

    probe = env["client"].get(f"/api/learning-paths/by-session/{session_id}")
    assert probe.status_code == 200, probe.text
    assert probe.json() == {"path_id": path.id}

    path.is_deleted = True
    path.deleted_at = utcnow()
    db.commit()

    probe = env["client"].get(f"/api/learning-paths/by-session/{session_id}")
    assert probe.status_code == 200, probe.text
    assert probe.json() == {"path_id": None}

    unknown = env["client"].get(
        "/api/learning-paths/by-session/00000000-0000-0000-0000-000000000000"
    )
    assert unknown.status_code == 404, unknown.text
    assert _spends(db) == []


# ---------------------------------------------------------------------------
# L5 — diagnose output is validated/bounded; provider failure falls back
# ---------------------------------------------------------------------------


def test_diagnose_objectives_are_validated_normalised_and_clamped(monkeypatch):
    items = [
        "not a dict",
        {"title": ""},
        {"title": "Handle empty input before looping", "kind": "coding"},
        {
            "title": "Narrate complexity aloud",
            "kind": "habit_drill",
            "youtube_queries": "explain big-o aloud",
            "leetcode_tags": [],
            "is_coding": False,
        },
        {"title": "Handle empty input before looping"},  # duplicate title dropped
        {"title": "A third objective"},
        {"title": "A fourth objective"},
        {"title": "A fifth objective that must be clamped away"},
    ]
    monkeypatch.setattr(
        prompts.llm_router,
        "generate_chat_completion",
        lambda **kw: {"content": json.dumps({"objectives": items})},
    )

    result = prompts.diagnose_objectives(
        digest={"rubric": [], "study_plan": [], "key_moments": []},
        target_role="Developer",
        experience_level="junior",
    )

    assert [obj["id"] for obj in result] == ["O1", "O2", "O3", "O4"]
    assert result[0]["title"] == "Handle empty input before looping"
    assert len(result[0]["youtube_queries"]) == 2  # primary generated + backup padded
    assert result[1]["kind"] == "habit_drill"
    assert result[1]["youtube_queries"][0] == "explain big-o aloud"


def test_diagnose_falls_back_deterministically_when_the_provider_fails(monkeypatch):
    def _boom(**kwargs):
        raise RuntimeError("provider down")

    monkeypatch.setattr(prompts.llm_router, "generate_chat_completion", _boom)
    digest = {
        "executive_summary": "Weak on concurrency.",
        "overall_score": 0.3,
        "problem_attempted": None,
        "rubric": [
            {
                "key": "problem_solving",
                "label": "Problem Solving",
                "score": 1,
                "max": 5,
                "fraction": 0.2,
                "summary": "Misunderstood the GIL.",
            },
            {
                "key": "communication",
                "label": "Communication",
                "score": 2,
                "max": 5,
                "fraction": 0.4,
                "summary": "Did not narrate trade-offs.",
            },
        ],
        "key_moments": [{"headline": "Pasted helper unverified", "note": "", "timestamp": ""}],
        "study_plan": [{"title": "GIL and threads", "detail": "Rehearse the GIL model."}],
    }

    result = prompts.diagnose_objectives(
        digest=digest,
        target_role="Developer",
        experience_level="junior",
    )

    assert [obj["id"] for obj in result] == ["O1", "O2", "O3", "O4"]
    assert result[0]["title"] == "Misunderstood the GIL."
    assert result[1]["kind"] == "habit_drill"
    assert result[2]["title"] == "GIL and threads"
    assert result[3]["title"] == "Pasted helper unverified"
    assert all(len(obj["youtube_queries"]) == 2 for obj in result)


# ---------------------------------------------------------------------------
# L6 — existence is resolved before ownership on the applicant list route
# ---------------------------------------------------------------------------


def test_unknown_applicant_is_404_and_another_applicant_is_still_403(env):
    db = env["db"]
    other = Applicant(
        user_id=None,
        applicant_id="app_" + "b" * 32,
        display_name="Other",
    )
    db.add(other)
    db.commit()
    db.refresh(other)

    unknown = env["client"].get("/api/learning-paths/applicant/999999")
    assert unknown.status_code == 404, unknown.text
    assert unknown.json()["detail"] == "Applicant not found."

    foreign = env["client"].get(f"/api/learning-paths/applicant/{other.id}")
    assert foreign.status_code == 403, foreign.text
    assert foreign.json()["detail"] == "Unauthorized access to applicant learning paths."

    own = env["client"].get(f"/api/learning-paths/applicant/{env['applicant'].id}")
    assert own.status_code == 200, own.text


# ---------------------------------------------------------------------------
# C1 / C2 — the structuring call aborts; it never charges for a template
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "reply",
    [
        '{"skill_gaps": {"Python": "weak"}, "roadmap_stages": [',  # truncated JSON
        "Not JSON at all",
    ],
)
def test_unparseable_provider_reply_is_a_clean_502_with_no_charge(env, monkeypatch, reply):
    """No artefact, no ledger row and no balance change on malformed output."""
    _offline(monkeypatch)
    monkeypatch.setattr(
        prompts.llm_router,
        "generate_chat_completion",
        lambda **kw: {"content": reply},
    )
    db = env["db"]

    response = _generate(env["client"], env["session"].id)

    assert response.status_code == 502, response.text
    assert "try again" in response.json()["detail"].lower()
    assert db.scalar(select(func.count()).select_from(generator.LearningPath)) == 0
    assert _spends(db) == []
    db.refresh(env["account"])
    assert env["account"].current_credits == 50


def test_provider_exception_is_mapped_without_echoing_its_secret_detail(env, monkeypatch):
    """The provider's raw error text never reaches the client."""
    _offline(monkeypatch)

    def _boom(**kwargs):
        raise RuntimeError("SECRET-PROVIDER-CONTENT-must-not-leak")

    monkeypatch.setattr(prompts.llm_router, "generate_chat_completion", _boom)
    db = env["db"]

    response = _generate(env["client"], env["session"].id)

    assert response.status_code == 502, response.text
    assert "SECRET-PROVIDER-CONTENT" not in response.text
    assert db.scalar(select(func.count()).select_from(generator.LearningPath)) == 0
    assert _spends(db) == []


def test_assembly_call_uses_json_mode_and_one_bounded_provider_attempt_on_success(env, monkeypatch):
    """Fenced/prosed JSON is repaired, with json_object mode and one bounded call."""
    _offline(monkeypatch)
    calls = []

    def _fenced_reply(**kwargs):
        calls.append(kwargs)
        return {
            "content": (
                "Sure, here is the roadmap:\n```json\n"
                + json.dumps(_valid_payload())
                + "\n```\nHope this helps!"
            )
        }

    monkeypatch.setattr(prompts.llm_router, "generate_chat_completion", _fenced_reply)

    response = _generate(env["client"], env["session"].id)

    assert response.status_code == 200, response.text
    assert len(calls) == 1, "no repair retry after a successful assembly"
    assert calls[0]["response_format"] == {"type": "json_object"}
    assert 3000 <= calls[0]["max_tokens"] <= 4096
    assert response.json()["generation_source"] == "llm_generated"


def test_a_parseable_but_invalid_reply_gets_one_repair_with_the_error_fed_back(env, monkeypatch):
    """First reply hallucinates V9: the repair prompt must carry that exact error."""
    _offline(monkeypatch)
    bad = _valid_payload()
    bad["roadmap_stages"][0]["video_ref"] = "V9"
    prompts_seen = []
    replies = [bad, _valid_payload()]

    def _reply(**kwargs):
        prompts_seen.append(kwargs["messages"][0]["content"])
        return {"content": json.dumps(replies.pop(0))}

    monkeypatch.setattr(prompts.llm_router, "generate_chat_completion", _reply)
    db = env["db"]

    response = _generate(env["client"], env["session"].id)

    assert response.status_code == 200, response.text
    assert len(prompts_seen) == 2
    assert "V9" in prompts_seen[1]
    assert "failed validation" in prompts_seen[1]
    assert len(_spends(db)) == 1  # charged once, for the repaired artefact


def test_parse_json_payload_recovers_fences_and_surrounding_prose():
    """The shared repair takes the JSON span, not the whole provider message."""
    assert prompts.parse_json_payload('Here you go: ```json\n{"a": 1}\n```\nDone.') == {"a": 1}
    assert prompts.parse_json_payload('Intro\n[{"skill": "Python"}]\nBye') == [{"skill": "Python"}]
    with pytest.raises(ValueError):
        prompts.parse_json_payload('{"a": 1')


# ---------------------------------------------------------------------------
# C3 — provenance is captured from the builder and persisted on the row
# ---------------------------------------------------------------------------


def test_generation_source_is_llm_generated_and_exposed_by_both_routes(env, monkeypatch):
    """A successful grounded assembly is model output; a stray ``source`` key in
    the reply can never relabel it (e.g. as a template) on the persisted row."""
    _offline(monkeypatch)
    payload = _valid_payload()
    payload["source"] = "template_fallback"
    monkeypatch.setattr(generator, "assemble_curriculum", lambda **kw: payload)
    db = env["db"]

    posted = _generate(env["client"], env["session"].id)

    assert posted.status_code == 200, posted.text
    assert posted.json()["generation_source"] == "llm_generated"
    row = db.get(generator.LearningPath, posted.json()["path_id"])
    assert row.generation_source == "llm_generated"
    detail = env["client"].get(f"/api/learning-paths/{row.id}")
    assert detail.status_code == 200, detail.text
    assert detail.json()["generation_source"] == "llm_generated"


# ---------------------------------------------------------------------------
# C4 — a discovered video hydrates by ref, whatever the objective wording
# ---------------------------------------------------------------------------


def test_discovered_video_hydrates_by_ref_regardless_of_wording(env, monkeypatch):
    """The old canonical-key/token attach is gone: assembly chose V1 by reading
    the candidate card, so hydration attaches that exact discovered video even
    though objective, stage focus and video title share no tokens."""
    query = f"python full tutorial {uuid.uuid4().hex}"
    monkeypatch.setattr(settings, "YOUTUBE_DATA_API_KEY", "test-key")
    monkeypatch.setattr(
        generator,
        "diagnose_objectives",
        lambda **kw: [
            _one_objective(
                title="Verify snippets instead of trusting generated code",
                youtube_queries=[query, f"{query} explained"],
            )
        ],
    )
    monkeypatch.setattr(
        generator,
        "fetch_leetcode_candidates",
        lambda *a, **k: [_candidate_problem()],
    )
    monkeypatch.setattr(
        generator,
        "search_youtube_with_rotation",
        lambda q, keys=None, max_results=5, timeout=10.0: [
            {
                "video_id": "discovered",
                "title": "Python Full Course",
                "channel": "freeCodeCamp.org",
                "published_at": utcnow().strftime("%Y-%m-%dT%H:%M:%SZ"),
            }
        ],
    )
    monkeypatch.setattr(
        generator,
        "fetch_video_stats_with_rotation",
        lambda ids, keys=None: {
            "discovered": {
                "view_count": 200_000,
                "like_count": 15_000,
                "duration_seconds": 2700,
            }
        },
    )
    payload = _valid_payload()
    payload["roadmap_stages"][0]["skill_focus"] = "Verify before trusting"
    payload["roadmap_stages"][0]["video_ref"] = "V1"
    payload["roadmap_stages"][0]["problems"] = [
        {"problem_ref": "P1", "practice_focus": "Explain each line aloud before submitting."},
    ]
    monkeypatch.setattr(generator, "assemble_curriculum", lambda **kw: payload)
    db = env["db"]

    response = _generate(env["client"], env["session"].id)

    assert response.status_code == 200, response.text
    row = db.scalars(select(generator.LearningPath)).first()
    assert [c["video_id"] for c in row.recommended_courses] == ["discovered"]
    assert row.topics_outline[0]["video"]["video_id"] == "discovered"
    assert row.topics_outline[0]["skill_focus"] == "Verify before trusting"
    assert row.skill_gaps["Problem Solving"] == "weak"  # deterministic, from the rubric
    assert len(_spends(db)) == 1


def test_a_session_role_becomes_the_learning_path_target_role(env, monkeypatch):
    """The role interviewed for beats the resume's older target role.

    A debrief is evidence *for a role*: the plan should close the gaps that
    interview exposed, not the ones the resume was written for.
    """
    seen = {}
    monkeypatch.setattr(settings, "YOUTUBE_DATA_API_KEY", "")
    monkeypatch.setattr(generator, "fetch_leetcode_candidates", lambda *a, **k: [])

    def _capture_diagnose(**kwargs):
        seen.update(kwargs)
        return [_one_objective()]

    monkeypatch.setattr(generator, "diagnose_objectives", _capture_diagnose)
    monkeypatch.setattr(generator, "assemble_curriculum", lambda **kw: _valid_payload())

    session = env["session"]
    session.mode = "discussion"
    session.role_title = "Payments Engineer"
    session.role_context = {
        "job_id": None,
        "title": "Payments Engineer",
        "company": "Acme",
        "skills": ["Redis", "idempotency"],
        "source": "manual",
    }
    env["db"].commit()

    response = _generate(env["client"], session.id)

    assert response.status_code == 200, response.text
    assert seen["target_role"] == "Payments Engineer"
