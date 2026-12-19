"""`normalized["skills"]` and `personal` have one owner: `app.resume.profile_view`.

Finding B1/B2 regression. ``profile_view.skills()`` used to be one of ~21 hand unwraps of
``normalized["skills"]``, and retrieval plus the profile route each carried their own
``personal`` / ``personal_info`` fallback. These tests pin the single owner: a mixed list of
dicts, strings and junk must resolve to the same names in the scorers and the same raw
entries in the profile route, and a record that carries only the legacy ``personal_info``
key must still resolve.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.db import Applicant, Base, LLMParsedRecord, User  # noqa: E402
from app.main import app, get_current_user, get_current_user_optional, get_db  # noqa: E402
from app.recommendation.reranking import missing_skills_for  # noqa: E402
from app.recommendation.retrieval import passes_hard_filters  # noqa: E402
from app.recommendation.scorers.semantic_scorer import SemanticScorer  # noqa: E402
from app.recommendation.scorers.tfidf_scorer import TfidfScorer  # noqa: E402
from app.resume import profile_view  # noqa: E402
from app.resume.ats_scorer import score_resume  # noqa: E402

# Dict entries, bare strings, a padded name, an unnameable dict, an empty string, a hole and
# a case-duplicate after the first five entries. This is the shape every reader must survive.
SKILLS = [
    {"name": "Python"},
    "SQL",
    {"name": " React "},
    {"nope": 1},
    "",
    None,
    {"name": "python"},
    "Go",
]
EXPECTED_NAMES = ["Python", "SQL", "React", "Go"]


class Record:
    """A parser-shaped record: ``normalized`` is all ``profile_view`` needs."""

    def __init__(self, normalized):
        self.normalized = normalized


class Job:
    id = 1
    title = "Backend Engineer"
    description = "Python SQL Go services"
    required_skills = [{"name": "Python"}, "SQL", {"name": "Go"}]
    optional_skills = []
    min_experience_years = 0.0
    work_type = "remote"
    location_city = ""
    location_state = ""


def _personal_info_only() -> Record:
    """A legacy row: no ``personal`` block, only ``personal_info``."""
    return Record(
        {
            "personal_info": {
                "name": "Legacy Person",
                "email": "legacy@example.com",
                "location": "Pune, MH",
            },
            "skills": SKILLS,
        }
    )


# ------------------------------------------------------------------ accessors


def test_skill_entries_owns_the_key_and_the_shape():
    record = Record({"skills": SKILLS})
    assert profile_view.skill_entries(record) == SKILLS
    assert profile_view.skills(record) == EXPECTED_NAMES
    # A non-list value is a parser glitch, not an iterable of characters/keys.
    assert profile_view.skill_entries({"skills": "Python"}) == []
    assert profile_view.skills({"skills": None}) == []


def test_personal_prefers_the_current_key_and_falls_back_to_the_legacy_one():
    both = Record({"personal": {"name": "Current"}, "personal_info": {"name": "Legacy"}})
    assert profile_view.personal(both)["name"] == "Current"
    assert profile_view.personal(_personal_info_only())["name"] == "Legacy Person"


# ------------------------------------------------------------------ scorers agree


def test_tfidf_scorer_sees_the_same_names_as_profile_view():
    scorer = TfidfScorer()
    scorer.build_corpus([Job()])
    record = Record({"skills": SKILLS})
    from_entries = scorer.score(profile_view.skill_entries(record), Job.id)
    from_names = scorer.score(profile_view.skills(record), Job.id)
    assert from_entries == from_names
    assert from_entries > 0.0


class _RecordingEmbedder:
    """Captures the text the semantic scorer builds; no model, no DB, no network."""

    def __init__(self):
        self.texts = []

    def embed(self, text, instruction=None):
        self.texts.append(text)
        return [1.0, 0.0]

    def get_applicant_embedding(self, applicant, text, suffix, instruction):
        self.texts.append(text)
        return [1.0, 0.0]

    def get_job_embedding(self, job_id, payload, job):
        self.texts.append(payload(job))
        return [1.0, 0.0]

    def cosine_similarity(self, left, right):
        return 1.0


def test_semantic_scorer_normalises_entries_through_the_same_accessor():
    record = Record({"skills": SKILLS})
    embedder = _RecordingEmbedder()
    assert SemanticScorer(embedder).score(profile_view.skill_entries(record), Job()) == 1.0
    expected = ", ".join(profile_view.skill_names(profile_view.skill_entries(record)))
    assert embedder.texts[0] == expected
    assert "Python" in expected and "React" in expected


def test_ats_scorer_reads_the_same_entries():
    result = score_resume({"skills": SKILLS}, job_skills=[{"name": "Python"}])
    assert result["breakdown"]["keyword_match"] == 100
    assert result["breakdown"]["completeness"] == 25


def test_reranking_missing_skills_uses_the_same_names():
    assert missing_skills_for(Record({"skills": SKILLS}), Job()) == []


# ------------------------------------------------------------------ route + legacy key


# Private engine: never the shared ``app.db.SessionLocal``.
engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)

STUDENT_ID = 41


@pytest.fixture()
def env():
    Base.metadata.create_all(bind=engine)
    db = TestingSessionLocal()
    db.add(
        User(
            id=STUDENT_ID,
            email="skills_owner@example.com",
            password_hash="x",
            role="student",
            name=None,
            is_active=True,
            is_verified=True,
        )
    )
    db.commit()
    applicant = Applicant(
        user_id=STUDENT_ID, applicant_id="app_skills_owner", display_name="Legacy Person"
    )
    db.add(applicant)
    db.commit()
    db.refresh(applicant)
    db.add(
        LLMParsedRecord(
            applicant_id=applicant.id,
            raw_llm_output={},
            normalized=_personal_info_only().normalized,
        )
    )
    db.commit()

    def override_db():
        yield db

    def override_user():
        return db.scalars(select(User).where(User.id == STUDENT_ID)).first()

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[get_current_user] = override_user
    app.dependency_overrides[get_current_user_optional] = override_user
    client = TestClient(app)  # no `with`: see the working agreement
    try:
        yield db, client, applicant
    finally:
        app.dependency_overrides.clear()
        db.close()
        Base.metadata.drop_all(bind=engine)


def test_profile_route_serves_the_owners_entries_and_resolves_personal_info(env):
    _, client, applicant = env
    response = client.get("/api/student/profile")
    assert response.status_code == 200, response.text
    body = response.json()

    # The route serialises exactly what the owner exposes: dicts and strings, junk included.
    assert body["skills"] == profile_view.skill_entries(_personal_info_only())
    assert body["skills"][0] == {"name": "Python"}
    assert body["skills"][1] == "SQL"
    # Names derived from those entries agree with profile_view.
    assert body["summary"] == "Legacy Person with skills in Python, SQL, React."
    # ORM records resolve too (no caller unwraps `.parsed_record` by hand).
    assert profile_view.skills(applicant) == EXPECTED_NAMES
    # A `personal_info`-only record still resolves its contact block.
    assert body["personal_info"]["name"] == "Legacy Person"
    assert body["personal_info"]["location"] == "Pune, MH"


def test_personal_info_only_record_still_resolves_for_retrieval():
    fields = profile_view.summary_fields(_personal_info_only())
    assert fields["name"] == "Legacy Person"
    assert fields["location"] == "Pune, MH"

    onsite = Job()
    onsite.work_type = "on-site"
    onsite.location_city = "Kolkata"
    onsite.location_state = "WB"
    assert passes_hard_filters(fields, onsite) is False
