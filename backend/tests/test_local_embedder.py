"""Tests for the offline local embedder (all-MiniLM-L6-v2).

Covers: vector shape/provider, determinism, empty-input error, semantic
signal vs unrelated text, legacy 1536-dim cache invalidation, in-memory
cache reuse, dim-mismatch cosine guard, precompute wiring, end-to-end
ranking without the TF-IDF fallback flag, and the applicant cache's variant
key (``applicant_embeddings.embedding_model``).
"""
import datetime
import hashlib
import sys
import os
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from app.config import settings  # noqa: E402
from app.core.time import utcnow  # noqa: E402
from app.db import Applicant, Base, JobEmbedding  # noqa: E402
from app.db import ApplicantEmbedding, LLMParsedRecord  # noqa: E402
from app.recommendation.embedder import (  # noqa: E402
    EMBEDDING_DIM,
    Embedder,
    GeminiEmbeddingUnavailable,
    coerce_embedding_vector,
)


def make_mock_db():
    """Mock DB whose cache/interview lookups all miss."""
    mock_db = MagicMock()
    q = mock_db.query.return_value
    q.filter.return_value = q
    q.order_by.return_value = q
    q.first.return_value = None
    q.all.return_value = []
    return mock_db


def test_embed_returns_384_dim_local_vectors():
    embedder = Embedder(make_mock_db())
    # Fully offline: no API client attribute at all.
    assert not hasattr(embedder, "client")
    vec = embedder.embed("Python, Django, PostgreSQL")
    assert len(vec) == EMBEDDING_DIM == 384
    assert all(isinstance(x, float) for x in vec)


def test_embed_is_deterministic():
    embedder = Embedder(make_mock_db())
    assert embedder.embed("hello world") == embedder.embed("hello world")


def test_embed_empty_raises():
    embedder = Embedder(make_mock_db())
    with pytest.raises(GeminiEmbeddingUnavailable):
        embedder.embed("   ")


def test_embed_semantic_signal_beats_unrelated():
    embedder = Embedder(make_mock_db())
    match = Embedder.cosine_similarity(
        embedder.embed("Python, Django, PostgreSQL"),
        embedder.embed("Python Backend Developer with Django and PostgreSQL"),
    )
    unrelated = Embedder.cosine_similarity(
        embedder.embed("Python, Django, PostgreSQL"),
        embedder.embed("AWS Docker Kubernetes pipelines"),
    )
    assert match > 0.7
    assert unrelated < 0.3
    assert match - unrelated > 0.5


def test_cosine_similarity_dim_mismatch_is_zero():
    assert Embedder.cosine_similarity([1.0] * 384, [1.0] * 1536) == 0.0
    assert Embedder.cosine_similarity([0.0] * 384, [0.0] * 384) == 0.0


def test_legacy_1536_dim_cache_treated_as_miss():
    """A stale Gemini-era 1536-dim row must be ignored and replaced locally."""
    legacy_row = ApplicantEmbedding(
        applicant_id=7,
        embedding_vector=[0.1] * 1536,
        embedding_provider="gemini",
        embedding_model="_skills",
        source_hash="placeholder",  # replaced below with the real hash
    )
    mock_db = make_mock_db()
    q = mock_db.query.return_value
    applicant = MagicMock(spec=Applicant)
    applicant.id = 7

    text = "Python, Django"
    source_hash = Embedder._source_hash(text, "_skills")
    legacy_row.source_hash = source_hash
    # First .first() call (source_hash lookup) hits the legacy row;
    # second .first() call (stale model lookup) misses.
    q.first.side_effect = [legacy_row, None]

    embedder = Embedder(mock_db)
    vector = embedder.get_applicant_embedding(
        applicant=applicant, text=text, suffix="_skills"
    )
    assert len(vector) == 384
    persisted = mock_db.add.call_args[0][0]
    assert isinstance(persisted, ApplicantEmbedding)
    assert persisted.embedding_provider == "local"
    # Row key stays the applicant suffix (unique-constraint compatible).
    assert persisted.embedding_model == "_skills"
    assert len(persisted.embedding_vector) == 384


def test_coerce_embedding_vector_tolerates_stored_shapes():
    """Regression: stored embeddings come back in several shapes per backend.

    Pre-pgvector production rows are JSON lists; pgvector reads yield
    ndarrays. The loader must accept list / tuple / ndarray / vector-text /
    pgvector Vector without raising (production crashed with
    "'list' object has no attribute 'split'"), and reject garbage/NaN.
    """
    import numpy as np

    assert coerce_embedding_vector([0.1, 0.2]) == [0.1, 0.2]
    assert coerce_embedding_vector((0.1, 0.2)) == [0.1, 0.2]
    assert coerce_embedding_vector(np.array([0.1, 0.2])) == pytest.approx([0.1, 0.2])
    assert coerce_embedding_vector("[0.1, 0.2]") == pytest.approx([0.1, 0.2])
    assert coerce_embedding_vector(None) is None
    assert coerce_embedding_vector("") is None
    assert coerce_embedding_vector("not a vector") is None
    assert coerce_embedding_vector([float("nan"), 0.1]) is None


def test_tolerant_vector_processor_reads_json_lists():
    """ORM layer must not crash on legacy JSON-stored embedding lists."""
    from sqlalchemy.dialects import sqlite as sa_sqlite

    from app.db import _vector_column

    # result_processor() needs a real dialect, not the string "default".
    # SQLite is representative here: the demo DB stores vectors as JSON text.
    proc = _vector_column().column.type.result_processor(sa_sqlite.dialect(), None)
    decoded = proc("[0.1, 0.2]")
    assert decoded == [0.1, 0.2]
    assert all(isinstance(value, float) for value in decoded)


def test_job_embedding_in_memory_cache_reuses_vector():
    mock_db = make_mock_db()
    embedder = Embedder(mock_db)

    class FakeJob:
        id = 42
        required_skills = [{"name": "Python"}]

    job = FakeJob()
    first = embedder.get_job_embedding(job.id, lambda j: "Python", job)
    # Point the DB at a legacy row AFTER the first call: a cache hit must win
    # and the stale row must never be touched.
    q = mock_db.query.return_value
    q.first.side_effect = AssertionError("DB must not be hit on in-memory cache hit")
    second = embedder.get_job_embedding(job.id, lambda j: "Python", job)
    assert first == second
    assert mock_db.merge.call_count == 1


def test_precompute_wires_local_model():
    """ensure_*_embeddings persist 384-dim local vectors (parse/posting time)."""
    from app.recommendation.precompute import (
        ensure_applicant_embeddings,
        ensure_job_embeddings,
    )

    applicant = MagicMock(spec=Applicant)
    applicant.id = 11
    applicant.parsed_record = MagicMock(spec=LLMParsedRecord)
    applicant.parsed_record.normalized = {
        "personal": {"name": "Test User", "location": "Delhi, Delhi"},
        "skills": [{"name": "Python"}, {"name": "Django"}],
        "experience": [{"role": "Intern", "company": "Acme", "description": "Built APIs"}],
        "education": [{"degree": "B.Tech", "field": "CSE"}],
    }
    status = ensure_applicant_embeddings(applicant, make_mock_db())
    assert status == {"skills": "updated", "document": "updated"}

    class FakeJob:
        id = 99
        title = "Python Developer"
        description = "Build APIs"
        required_skills = [{"name": "Python"}]

    status = ensure_job_embeddings(FakeJob(), make_mock_db())
    assert status == {"skills": "updated", "document": "updated"}


def test_ranking_uses_local_model_without_fallback():
    """End-to-end score_pair with the real local Embedder: no TF-IDF fallback."""
    from app.recommendation.ranking import RankingContext, score_pair
    from app.recommendation.scorers.document_scorer import DocumentScorer
    from app.recommendation.scorers.personalization_scorer import (
        PersonalizationScorer,
    )
    from app.recommendation.scorers.semantic_scorer import SemanticScorer
    from app.recommendation.scorers.temporal_scorer import TemporalScorer

    mock_db = make_mock_db()
    applicant = MagicMock(spec=Applicant)
    applicant.id = 21
    applicant.display_name = "Jane"
    applicant.location_city = "Bengaluru"
    applicant.location_state = "Karnataka"
    applicant.parsed_record = MagicMock(spec=LLMParsedRecord)
    applicant.parsed_record.normalized = {
        "personal": {"name": "Jane", "location": "Bengaluru, Karnataka"},
        "skills": [{"name": "Python"}, {"name": "Django"}],
        "experience": [{"title": "Backend Intern"}],
        "education": [{"degree": "B.Tech", "field": "CSE", "cgpa": 8.5}],
    }

    class FakeJob:
        id = 5
        title = "Python Backend Developer"
        description = "Build REST APIs with Python Django PostgreSQL"
        required_skills = [{"name": "Python"}, {"name": "Django"}]
        location_city = "Bengaluru"
        location_state = "Karnataka"
        work_type = "on-site"
        min_experience_years = 0.0
        meta = MagicMock()

    ctx = RankingContext.__new__(RankingContext)
    ctx.db = mock_db
    ctx.embedder = Embedder(mock_db)
    ctx.semantic_scorer = SemanticScorer(ctx.embedder)
    ctx.personalization_scorer = PersonalizationScorer(mock_db)
    ctx.personalization_scorer.preload_preferences = MagicMock()
    ctx.temporal_scorer = TemporalScorer()
    ctx.document_scorer = DocumentScorer(ctx.embedder)

    with patch.object(
        PersonalizationScorer, "get_multiplier", return_value=1.0
    ), patch.object(TemporalScorer, "opportunity_multiplier", return_value=1.0):
        breakdown = score_pair(applicant, FakeJob(), mock_db, ctx, 0.8, None)

    assert breakdown["embedding_fallback"] is False
    assert breakdown["semantic_skill_score"] is not None
    assert breakdown["semantic_skill_score"] > 0.5
    # A real local-encoder document match, not a placeholder: pin a concrete
    # range so a silent fallback to 0/None can no longer satisfy this test.
    assert breakdown["doc_similarity"] is not None
    assert 0.5 < breakdown["doc_similarity"] <= 1.0


def test_single_shared_encoder_is_the_only_embedding_path():
    """Both call sites must use the one ONNX encoder from core/minilm_onnx."""
    from app.core import minilm_onnx
    from app.core.semantic_matching import SemanticMatcher
    from app.recommendation import embedder as embedder_module

    encoder = minilm_onnx.get_encoder()
    assert embedder_module._get_model() is encoder

    matcher = SemanticMatcher()
    matcher._ensure_model()
    assert matcher.model is encoder

    vec = encoder.encode("Python, Django, PostgreSQL")
    assert vec.shape == (EMBEDDING_DIM,)
    # The model pipeline ends in Normalize (modules.json), so vectors are unit length.
    import numpy as np

    assert np.isclose(float(np.linalg.norm(vec)), 1.0, atol=1e-5)


def test_embedding_parity_with_pre_onnx_reference_vectors():
    """ONNX vectors must match the vectors the previous backend produced.

    The fixture holds MiniLM vectors captured from the old embedding stack on
    fixed sample texts (skills, job blurbs, a resume paragraph, a >256-token
    document, and an empty string). Parity is the swap's acceptance bar: any
    drift here would move recommendation rankings.
    """
    import json

    import numpy as np

    from app.core.minilm_onnx import get_encoder

    fixture_path = Path(__file__).parent / "minilm_parity_vectors.json"
    fixture = json.loads(fixture_path.read_text(encoding="utf-8"))
    encoder = get_encoder()

    worst_cos = 1.0
    worst_delta = 0.0
    compared = 0
    for text, expected in zip(fixture["texts"], fixture["vectors"]):
        if expected is None:  # empty input: the embedder rejects it upstream
            continue
        got = encoder.encode(text).astype(float)
        exp = np.asarray(expected, dtype=float)
        cos = float(got @ exp / (np.linalg.norm(got) * np.linalg.norm(exp)))
        worst_cos = min(worst_cos, cos)
        worst_delta = max(worst_delta, float(np.max(np.abs(got - exp))))
        compared += 1

    assert compared >= 10
    assert worst_cos >= 0.9999, f"worst cosine {worst_cos:.9f}"
    assert worst_delta <= 1e-4, f"worst element delta {worst_delta:.2e}"


# ---------------------------------------------------------------------------
# applicant_embeddings: embedding_model is the cache variant, and one owner writes it
# ---------------------------------------------------------------------------

APPLICANT_PROFILE = {
    "personal": {"name": "Variant Candidate", "location": "Pune, MH"},
    "skills": [{"name": "Python"}, {"name": "Django"}],
    "experience": [{"title": "Backend Intern", "company": "Acme"}],
    "education": [{"degree": "B.Tech", "field": "CSE"}],
}


def _fake_embed(self, text: str, instruction: str | None = None) -> list[float]:
    """Deterministic 384-dim vector: no ONNX session, no weights, no network."""
    seed = hashlib.sha256(f"{instruction or ''}|{text}".encode("utf-8")).digest()
    return [byte / 255.0 for byte in (seed * 12)[:EMBEDDING_DIM]]


@pytest.fixture(name="variant_db")
def fixture_variant_db(monkeypatch):
    """Private in-memory SQLite shared by every session the code opens.

    These rows carry a unique ``(applicant_id, embedding_model)`` constraint, so the
    variant key needs real SQL: a MagicMock session cannot fail the way a second writer
    label does.
    """
    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)
    factory = sessionmaker(autocommit=False, autoflush=False, bind=engine)
    monkeypatch.setattr(Embedder, "embed", _fake_embed)
    session = factory()
    try:
        yield SimpleNamespace(session=session, factory=factory)
    finally:
        session.close()
        Base.metadata.drop_all(bind=engine)


def _seed_parsed_applicant(db, applicant_id: str = "app_variants") -> Applicant:
    applicant = Applicant(applicant_id=applicant_id, display_name="Variant Candidate")
    db.add(applicant)
    db.flush()
    db.add(
        LLMParsedRecord(
            applicant_id=applicant.id,
            raw_llm_output={},
            normalized=APPLICANT_PROFILE,
        )
    )
    db.commit()
    return applicant


def _variant_rows(factory, applicant_id: int) -> list:
    """Every stored ``embedding_model`` label for one applicant."""
    with factory() as db:
        return [
            row.embedding_model
            for row in db.query(ApplicantEmbedding)
            .filter(ApplicantEmbedding.applicant_id == applicant_id)
            .all()
        ]


def test_precompute_writes_exactly_the_two_variant_rows(variant_db):
    from app.recommendation.precompute import ensure_applicant_embeddings

    applicant = _seed_parsed_applicant(variant_db.session)
    status = ensure_applicant_embeddings(applicant, variant_db.session)
    assert status == {"skills": "updated", "document": "updated"}
    assert sorted(_variant_rows(variant_db.factory, applicant.id)) == ["_skills", "document"]

    # A second run reads the same two rows back; it never appends a third.
    ensure_applicant_embeddings(applicant, variant_db.session)
    assert sorted(_variant_rows(variant_db.factory, applicant.id)) == ["_skills", "document"]


def test_precompute_drops_rows_labelled_with_a_model_name(variant_db):
    """The old applicant writer stored ``settings.EMBEDDING_MODEL`` in the variant column."""
    from app.recommendation.precompute import ensure_applicant_embeddings

    applicant = _seed_parsed_applicant(variant_db.session)
    variant_db.session.add(
        ApplicantEmbedding(
            applicant_id=applicant.id,
            embedding_vector=[0.5] * EMBEDDING_DIM,
            embedding_provider="local",
            embedding_model=settings.EMBEDDING_MODEL,
            source_hash="legacy-model-label",
        )
    )
    variant_db.session.commit()

    ensure_applicant_embeddings(applicant, variant_db.session)

    assert sorted(_variant_rows(variant_db.factory, applicant.id)) == ["_skills", "document"]


def test_resume_embedding_task_delegates_to_the_variant_owner(variant_db, monkeypatch):
    """The task must not write its own row: one owner, one variant vocabulary."""
    import app.embedding_tasks as embedding_tasks

    applicant = _seed_parsed_applicant(variant_db.session)
    monkeypatch.setattr(embedding_tasks, "SessionLocal", variant_db.factory)

    result = embedding_tasks.generate_resume_embedding_task(applicant.id)

    assert result["ok"] is True
    assert result["status"] == "updated"
    assert result["applicant_id"] == applicant.id
    labels = _variant_rows(variant_db.factory, applicant.id)
    assert sorted(labels) == ["_skills", "document"]
    assert settings.EMBEDDING_MODEL not in labels

    again = embedding_tasks.generate_resume_embedding_task(applicant.id)
    assert again["ok"] is True
    assert again["status"] == "skipped"
    assert sorted(_variant_rows(variant_db.factory, applicant.id)) == ["_skills", "document"]


def test_resume_embedding_task_keeps_the_parsed_record_guard(variant_db, monkeypatch):
    import app.embedding_tasks as embedding_tasks

    applicant = Applicant(applicant_id="app_unparsed", display_name="Unparsed")
    variant_db.session.add(applicant)
    variant_db.session.commit()
    monkeypatch.setattr(embedding_tasks, "SessionLocal", variant_db.factory)

    assert embedding_tasks.generate_resume_embedding_task(applicant.id) == {
        "ok": False,
        "reason": "parsed_record_not_found",
        "applicant_id": applicant.id,
    }
    assert _variant_rows(variant_db.factory, applicant.id) == []


def test_cached_raw_read_returns_the_requested_variant(variant_db):
    applicant = _seed_parsed_applicant(variant_db.session)
    db = variant_db.session
    embedder = Embedder(db)
    document = embedder.get_applicant_embedding(
        applicant=applicant, text="resume summary text", suffix=""
    )
    skills = embedder.get_applicant_embedding(
        applicant=applicant, text="Python, Django", suffix="_skills"
    )
    assert document != skills

    # Make the skills row the newest one: a latest-row read would answer with it.
    skills_row = (
        db.query(ApplicantEmbedding)
        .filter(
            ApplicantEmbedding.applicant_id == applicant.id,
            ApplicantEmbedding.embedding_model == "_skills",
        )
        .one()
    )
    skills_row.updated_at = utcnow() + datetime.timedelta(hours=1)
    db.commit()

    reader = Embedder(db)
    assert reader.get_cached_applicant_embedding_raw(applicant.id) == pytest.approx(document)
    assert reader.get_cached_applicant_embedding_raw(
        applicant.id, variant="_skills"
    ) == pytest.approx(skills)


def test_offline_explanation_does_not_read_the_applicant_vector():
    """The offline explanation is string matching; the stored vector never fed it."""
    from app.recommendation.explainer import _offline_explanation_with_embeddings

    applicant = MagicMock(spec=Applicant)
    applicant.id = 5
    parsed = MagicMock(spec=LLMParsedRecord)
    parsed.normalized = {"skills": [{"name": "Python"}]}
    applicant.parsed_record = parsed

    job = MagicMock()
    job.required_skills = [{"name": "Python"}, {"name": "React"}]

    session = MagicMock()
    session.query.side_effect = AssertionError("offline explanation queried the database")

    text = _offline_explanation_with_embeddings(applicant, job, db=session)

    session.query.assert_not_called()
    assert "Python" in text and "React" in text
