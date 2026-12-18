"""Live-interview schema guards + problem-bank seeding (Phase 1).

Pins the two Postgres-portability guards on the models (callable JSON
default, plain-String status) and proves the code-sourced dual-mode bank seeds
idempotently: a starter + harness + case IDs for every coding language, and a
statement-only scenario for every discussion slug.
"""

from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.types import Enum as SAEnum
from sqlalchemy.types import String as SAString

from app.db.live_interview import LiveProblem, LiveSession
from app.live_interview.problems import BANK_DIR, CASE_IDS, PROBLEMS, harness_for
from app.live_interview.seed import seed_live_problems

# The four starter discussion scenarios and six curated behavioral STAR scenarios.
DISCUSSION_SLUGS = {
    "notification-webhook-system",
    "rag-pipeline-architecture",
    "realtime-dashboard-architecture",
    "production-latency-incident",
}

BEHAVIORAL_SLUGS = {
    "cross-functional-roadmap-conflict",
    "leading-under-ambiguity",
    "recovering-from-a-failure",
    "resolving-team-conflict",
    "prioritizing-competing-deadlines",
    "mentoring-and-raising-the-bar",
}


def _session():
    engine = create_engine("sqlite://")
    LiveProblem.__table__.create(engine)
    return engine, sessionmaker(bind=engine)()


def test_seed_is_idempotent_and_complete():
    engine, db = _session()
    try:
        assert seed_live_problems(db) == len(PROBLEMS)
        assert seed_live_problems(db) == len(PROBLEMS)
        rows = db.execute(select(LiveProblem)).scalars().all()
        assert len(rows) == len(PROBLEMS)
        assert db.execute(select(func.count()).select_from(LiveProblem)).scalar() == len(PROBLEMS)

        for slug, spec in PROBLEMS.items():
            row = db.get(LiveProblem, slug)
            assert row is not None
            assert row.title == spec["title"]
            expected_mode = (
                "discussion"
                if slug in DISCUSSION_SLUGS
                else "behavioral"
                if slug in BEHAVIORAL_SLUGS
                else "coding"
            )
            assert row.mode == spec["mode"] == expected_mode
            assert row.statement.strip(), slug
            if spec["mode"] in ("discussion", "behavioral"):
                # No editor, no runner: nothing to start from and no case
                # contract to validate against.
                assert row.starter_code == {}
                assert row.test_harness == {}
                assert harness_for(slug) == {}
                continue
            assert set(row.starter_code) == {"python", "javascript", "cpp"}
            assert all(row.starter_code.values())
            harness = row.test_harness
            for language in ("python", "javascript", "cpp"):
                assert harness[language].strip(), slug
            assert harness["case_ids"] == CASE_IDS[slug]
            # The DB row carries exactly what harness_for reads from disk.
            assert harness == harness_for(slug)
    finally:
        db.close()
        engine.dispose()


def test_seed_restores_edited_rows():
    engine, db = _session()
    try:
        seed_live_problems(db)
        row = db.get(LiveProblem, "rate-limiter")
        row.statement = "tampered"
        db.commit()

        seed_live_problems(db)
        db.refresh(row)
        assert row.statement == PROBLEMS["rate-limiter"]["statement"]
    finally:
        db.close()
        engine.dispose()


def test_registry_and_bank_directories_agree():
    # The loader fails loudly when a registry slug has no directory; this
    # pins the other direction — a directory without a registry row would
    # be silently dead weight the picker never shows.
    on_disk = {p.name for p in BANK_DIR.iterdir() if p.is_dir()}
    assert on_disk == set(PROBLEMS)


def test_live_session_status_is_plain_string_not_native_enum():
    status_col = LiveSession.__table__.c.status
    assert isinstance(status_col.type, SAString)
    assert not isinstance(status_col.type, SAEnum)


def test_live_session_notepad_default_is_callable_dict():
    notepad_col = LiveSession.__table__.c.notepad
    assert notepad_col.default is not None
    # CallableColumnDefault wraps the callable (invoked with an execution
    # context by SQLAlchemy), so assert callable-ness, not identity/call.
    assert callable(notepad_col.default.arg)
    # Two rows built without a notepad must not share one mutable dict.
    engine, db = _session()
    try:
        LiveSession.__table__.create(engine)
        db.add(LiveProblem(id="p", title="t", statement="s"))
        db.commit()
        a = LiveSession(applicant_id=1, problem_id="p")
        b = LiveSession(applicant_id=1, problem_id="p")
        db.add_all([a, b])
        db.flush()
        assert a.notepad == {} and b.notepad == {}
        assert a.notepad is not b.notepad
    finally:
        db.close()
        engine.dispose()
