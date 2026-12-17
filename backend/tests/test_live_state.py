"""Sync Notepad doorway (state.py): persist, rollback, 404, no lost updates."""

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.db.live_interview import LiveProblem, LiveSession
from app.live_interview.state import CopilotEntry, Notepad, edit_notepad


def _db_with_session():
    engine = create_engine("sqlite://")
    LiveProblem.__table__.create(engine)
    LiveSession.__table__.create(engine)
    db = sessionmaker(bind=engine)()
    db.add(LiveProblem(id="rate-limiter", title="RL", statement="s"))
    db.commit()
    session = LiveSession(
        id="11111111-1111-1111-1111-111111111111",
        applicant_id=1,
        problem_id="rate-limiter",
        notepad=Notepad().model_dump(mode="json"),
    )
    db.add(session)
    db.commit()
    return engine, db, session.id


def test_edit_notepad_persists_mutation():
    engine, db, sid = _db_with_session()
    try:
        with edit_notepad(db, sid) as (_session, notepad):
            notepad.probe_depth = 2
            notepad.copilot_log.append(CopilotEntry(prompt="how should I bound memory?"))

        fresh = db.get(LiveSession, sid)
        stored = Notepad(**fresh.notepad)
        assert stored.probe_depth == 2
        assert stored.copilot_log[0].prompt == "how should I bound memory?"
        assert stored.copilot_log[0].snippet_copied is False
    finally:
        db.close()
        engine.dispose()


def test_edit_notepad_rolls_back_on_exception():
    engine, db, sid = _db_with_session()
    try:
        with pytest.raises(RuntimeError, match="boom"):
            with edit_notepad(db, sid) as (_session, notepad):
                notepad.probe_depth = 3
                raise RuntimeError("boom")

        fresh = db.get(LiveSession, sid)
        assert Notepad(**fresh.notepad).probe_depth == 0

        # The session is still usable after the rollback (no poisoned state).
        with edit_notepad(db, sid) as (_session, notepad):
            notepad.probe_depth = 1
        assert Notepad(**db.get(LiveSession, sid).notepad).probe_depth == 1
    finally:
        db.close()
        engine.dispose()


def test_edit_notepad_unknown_session_is_404():
    engine, db, _sid = _db_with_session()
    try:
        with pytest.raises(HTTPException) as exc:
            with edit_notepad(db, "no-such-session"):
                pass
        assert exc.value.status_code == 404
    finally:
        db.close()
        engine.dispose()


def test_sequential_edits_do_not_lose_updates():
    engine, db, sid = _db_with_session()
    try:
        for i in range(3):
            with edit_notepad(db, sid) as (_session, notepad):
                notepad.copilot_log.append(CopilotEntry(prompt=f"q{i}"))
                notepad.record_run(passed=1, failed=1, exec_time_ms=10, error_summary="case x")

        stored = Notepad(**db.get(LiveSession, sid).notepad)
        assert [e.prompt for e in stored.copilot_log] == ["q0", "q1", "q2"]
        assert stored.execution_state.total_runs == 3
        assert stored.execution_state.consecutive_failures == 3
    finally:
        db.close()
        engine.dispose()


def test_lock_registry_same_lock_while_handle_held():
    """Regression (real run): returning the bare lock let the weak handle
    die, so each request minted a NEW lock and turn/debrief serialization
    silently didn't happen (duplicate debrief insert race)."""
    import asyncio
    import gc

    from app.live_interview.common import eval_locks, turn_locks

    # Sync registry (debrief grading)
    h1, lock1 = eval_locks.acquire_handle("sess-registry")
    h2, lock2 = eval_locks.acquire_handle("sess-registry")
    assert lock1 is lock2
    assert lock1.acquire(blocking=False)
    try:
        assert not lock2.acquire(blocking=False)
    finally:
        lock1.release()
    del h1, h2

    # Async registry (live interview turn streams)
    async def check_async_registry():
        ah1, alock1 = turn_locks.acquire_handle("sess-async-registry")
        ah2, alock2 = turn_locks.acquire_handle("sess-async-registry")
        assert alock1 is alock2
        await alock1.acquire()
        try:
            assert alock2.locked()
        finally:
            alock1.release()
        assert not alock2.locked()
        del ah1, ah2

    asyncio.run(check_async_registry())
    gc.collect()


def test_ai_guru_evaluate_parses_and_uses_debrief_sized_budget(monkeypatch):
    """Regression (real run): 1500 tokens truncated the profile JSON."""
    import app.live_interview.ai_guru as ai_guru_module
    from app.core.llm_router import llm_router

    seen = {}

    def fake_completion(**kwargs):
        seen.update(kwargs)
        return {"content": '```json\n{"summary": "ok", "sessions_count": 3}\n```'}

    monkeypatch.setattr(llm_router, "generate_chat_completion", fake_completion)
    profile = ai_guru_module._evaluate_with_llm("{}", "{}", "{}", "[]")
    assert profile == {"summary": "ok", "sessions_count": 3}
    assert seen["max_tokens"] == 4000


def test_copilot_entry_persists_response_and_ts():
    engine, db, sid = _db_with_session()
    try:
        with edit_notepad(db, sid) as (_session, notepad):
            notepad.copilot_log.append(
                CopilotEntry(
                    ts="03:45",
                    prompt="How do I evict expired timestamps?",
                    response="Use a deque and pop from the left while timestamps are stale.",
                )
            )

        stored = Notepad(**db.get(LiveSession, sid).notepad)
        assert len(stored.copilot_log) == 1
        assert stored.copilot_log[0].ts == "03:45"
        assert "deque" in stored.copilot_log[0].response
    finally:
        db.close()
        engine.dispose()


def test_copilot_messages_includes_bounded_tail_of_six_exchanges():
    from app.live_interview.prompts import COPILOT_HISTORY_MAX_EXCHANGES, copilot_messages

    problem = LiveProblem(id="rate-limiter", title="Rate Limiter", statement="Build a limiter.")
    history = [
        CopilotEntry(ts=f"00:{i:02d}", prompt=f"Question {i}", response=f"Answer {i}")
        for i in range(8)
    ]

    messages = copilot_messages(problem, "def allow(): pass", "Latest question", history=history)

    assert COPILOT_HISTORY_MAX_EXCHANGES == 6
    # 2 system + 6*2 history + 1 latest user = 15 messages
    assert len(messages) == 15
    assert messages[2] == {"role": "user", "content": "Question 2"}
    assert messages[3] == {"role": "assistant", "content": "Answer 2"}
    assert messages[-3] == {"role": "user", "content": "Question 7"}
    assert messages[-2] == {"role": "assistant", "content": "Answer 7"}
    assert messages[-1] == {"role": "user", "content": "Latest question"}


def test_whiteboard_state_persists_and_defaults_for_legacy_notepads():
    # Legacy notepad dict without whiteboard_state deserializes cleanly.
    legacy = Notepad.model_validate({"code_state": {"language": "notes", "current_code": "hi"}})
    assert legacy.whiteboard_state.scene_json == ""
    assert legacy.whiteboard_state.summary == ""
    assert legacy.whiteboard_state.element_count == 0

    engine, db, sid = _db_with_session()
    try:
        scene = '{"version":1,"elements":[{"id":"r1","type":"rectangle"}]}'
        with edit_notepad(db, sid) as (_session, notepad):
            notepad.whiteboard_state.scene_json = scene
            notepad.whiteboard_state.summary = "Components: API Gateway"
            notepad.whiteboard_state.element_count = 1

        stored = Notepad(**db.get(LiveSession, sid).notepad)
        assert stored.whiteboard_state.scene_json == scene
        assert stored.whiteboard_state.summary == "Components: API Gateway"
        assert stored.whiteboard_state.element_count == 1
    finally:
        db.close()
        engine.dispose()
