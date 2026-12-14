import datetime
from typing import TYPE_CHECKING, Any, List, Optional

from sqlalchemy import (
    JSON,
    Boolean,
    DateTime,
    Float,
    ForeignKey,
    Integer,
    String,
    UniqueConstraint,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from ..core.time import utcnow
from .base import LOCAL_EMBEDDING_DIM, Base, _vector_column

if TYPE_CHECKING:
    from .core import Applicant


class LLMParsedRecord(Base):
    """Normalized parse output plus provenance — the current parsed record"""

    __tablename__ = "llm_parsed_records"

    applicant_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("applicants.id", ondelete="CASCADE"), primary_key=True
    )
    raw_llm_output: Mapped[Any] = mapped_column(JSON, nullable=False)  # Store raw for audit
    normalized: Mapped[Any] = mapped_column(JSON, nullable=False)  # Validated shape
    per_section_confidence: Mapped[Optional[Any]] = mapped_column(
        JSON, nullable=True
    )  # Per-section heuristic scores
    llm_provenance: Mapped[Optional[Any]] = mapped_column(
        JSON, nullable=True
    )  # Model name, tokens, call id
    needs_review: Mapped[Optional[bool]] = mapped_column(Boolean, default=False, index=True)
    # State machine status: 'processing' | 'accepted' | 'pending_review' | 'failed'
    parse_status: Mapped[Optional[str]] = mapped_column(String(32), default="accepted", index=True)
    # Skills that fell through both normalization passes — not discarded, stored for taxonomy growth
    unrecognized_skills: Mapped[Optional[Any]] = mapped_column(
        JSON, nullable=True
    )  # [{"name": "K8s", "raw": "K8s"}]
    created_at: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime, default=utcnow)
    updated_at: Mapped[Optional[datetime.datetime]] = mapped_column(
        DateTime, default=utcnow, onupdate=utcnow
    )

    # Relationships
    applicant: Mapped[Optional["Applicant"]] = relationship(
        "Applicant", back_populates="parsed_record"
    )


class ApplicantEmbedding(Base):
    """Persisted applicant embedding generated asynchronously by worker."""

    __tablename__ = "applicant_embeddings"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    applicant_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("applicants.id", ondelete="CASCADE"), nullable=False
    )
    embedding_vector: Mapped[Optional[List[float]]] = _vector_column(
        LOCAL_EMBEDDING_DIM
    )  # vector(384) via pgvector
    embedding_provider: Mapped[Optional[str]] = mapped_column(String(32), nullable=True)
    # Cache variant, not a model name: "document" (full resume summary) or "_skills"
    # (skills-only text). Half of the unique key below; see
    # APPLICANT_EMBEDDING_VARIANTS in app/recommendation/embedder.py.
    embedding_model: Mapped[Optional[str]] = mapped_column(String(128), nullable=True)
    source_hash: Mapped[Optional[str]] = mapped_column(String(64), nullable=True, index=True)
    created_at: Mapped[Optional[datetime.datetime]] = mapped_column(DateTime, default=utcnow)
    updated_at: Mapped[Optional[datetime.datetime]] = mapped_column(
        DateTime, default=utcnow, onupdate=utcnow
    )

    applicant: Mapped[Optional["Applicant"]] = relationship("Applicant")

    __table_args__ = (
        # Starts with applicant_id, so applicant-only lookups use it too; the
        # retired single-column index added write amplification only.
        UniqueConstraint(
            "applicant_id", "embedding_model", name="uq_applicant_embeddings_applicant_model"
        ),
    )


# ============================================================
# ADMIN / AUXILIARY TABLES (taxonomy)
# ============================================================


class CanonicalSkill(Base):
    """Central skill ontology"""

    __tablename__ = "canonical_skills"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    name: Mapped[str] = mapped_column(String(128), unique=True, nullable=False, index=True)
    aliases: Mapped[Optional[Any]] = mapped_column(JSON, nullable=True)  # ["py", "python3"]
    category: Mapped[Optional[str]] = mapped_column(String(64))  # 'ml', 'frontend'
    market_score: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    demand_level: Mapped[Optional[str]] = mapped_column(String(32), nullable=True)
    # pgvector embedding for semantic skill normalization (Pass 2)
    # Populated once by seed_skill_embeddings.py, updated when new skills are added.
    embedding: Mapped[Optional[List[float]]] = _vector_column(768)


class UnrecognizedSkillQueue(Base):
    """Durable curation queue for skills the taxonomy could not match.

    Replaces the append-only JSONL file that used to live under ``backend/data/``:
    that path is read-only in the container image and per-instance ``/tmp`` is
    discarded on recycle, so the queue silently lost rows on Cloud Run. The
    offline curator reads this table; the parser only returns the names.
    """

    __tablename__ = "unrecognized_skills_queue"

    skill_normalized: Mapped[str] = mapped_column(String(255), primary_key=True)
    raw_example: Mapped[Optional[str]] = mapped_column(String(255), nullable=True)
    seen_count: Mapped[int] = mapped_column(Integer, default=1, nullable=False)
    first_seen_at: Mapped[datetime.datetime] = mapped_column(
        DateTime, default=utcnow, nullable=False
    )
    last_seen_at: Mapped[datetime.datetime] = mapped_column(
        DateTime, default=utcnow, nullable=False
    )
