import datetime
import uuid
from typing import Any, Optional

from sqlalchemy import (
    JSON,
    Boolean,
    Date,
    DateTime,
    Enum,
    Float,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    false,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from ..core.time import utcnow
from .base import Base

# ============================================================
# INTERVIEW SYSTEM (v2 — DeepSeek-via-OpenCode chat, Groq STT, text-based, UUID PKs)
# ============================================================


class InterviewSession(Base):
    """Mock interview sessions — pre-generated questions, background evaluation."""

    __tablename__ = "interview_sessions"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    applicant_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("applicants.id", ondelete="CASCADE"), nullable=False, index=True
    )

    # Configuration
    interview_type: Mapped[str] = mapped_column(
        String(20), nullable=False
    )  # technical | hr | behavioral | mixed
    difficulty: Mapped[str] = mapped_column(String(10), nullable=False)  # easy | medium | hard
    total_questions: Mapped[int] = mapped_column(
        Integer, nullable=False
    )  # N configured + reserve pool
    voice_mode: Mapped[bool | None] = mapped_column(Boolean, default=False)
    topic_focus: Mapped[str | None] = mapped_column(
        String(255), nullable=True
    )  # Optional user-specified focus
    interviewer_persona: Mapped[str | None] = mapped_column(
        String(50), nullable=True, default="Friendly Senior Engineer"
    )

    # Status
    status: Mapped[str | None] = mapped_column(
        Enum("active", "completed", "abandoned", name="interview_session_status_v2"),
        default="active",
        index=True,
    )

    # Scoring — populated once all evaluations are complete
    overall_score: Mapped[float | None] = mapped_column(Float, nullable=True)
    study_plan: Mapped[str | None] = mapped_column(Text, nullable=True)

    # Timestamps
    created_at: Mapped[datetime.datetime | None] = mapped_column(
        DateTime, default=utcnow, index=True
    )
    completed_at: Mapped[datetime.datetime | None] = mapped_column(DateTime, nullable=True)

    # Relationships
    applicant: Mapped[Optional["Applicant"]] = relationship(
        "Applicant", back_populates="interview_sessions"
    )
    questions: Mapped[list["InterviewQuestion"]] = relationship(
        "InterviewQuestion", back_populates="session", cascade="all, delete-orphan"
    )
    answers: Mapped[list["InterviewAnswer"]] = relationship(
        "InterviewAnswer", back_populates="session", cascade="all, delete-orphan"
    )


class InterviewQuestion(Base):
    """Pre-generated interview questions — one chat-provider call per session."""

    __tablename__ = "interview_questions"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    session_id: Mapped[str] = mapped_column(
        String(36),
        ForeignKey("interview_sessions.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )

    # Position in interview
    order_index: Mapped[int] = mapped_column(
        Integer, nullable=False
    )  # 0-based; reserve questions have high indices
    is_reserve: Mapped[bool | None] = mapped_column(
        Boolean, default=False
    )  # True for adaptive pool questions
    is_followup: Mapped[bool | None] = mapped_column(Boolean, default=False)

    # Question content
    question_text: Mapped[str] = mapped_column(Text, nullable=False)
    skill_tag: Mapped[str] = mapped_column(
        String(128), nullable=False, index=True
    )  # e.g. 'React', 'System Design'
    difficulty_level: Mapped[str] = mapped_column(
        String(10), nullable=False
    )  # may differ from session default (adaptive)
    expected_keywords: Mapped[Any | None] = mapped_column(
        JSON, nullable=True
    )  # list of key concepts
    question_type: Mapped[str | None] = mapped_column(
        String(20), default="open_ended"
    )  # conceptual | practical | scenario

    created_at: Mapped[datetime.datetime | None] = mapped_column(DateTime, default=utcnow)

    # Relationships
    session: Mapped[Optional["InterviewSession"]] = relationship(
        "InterviewSession", back_populates="questions"
    )
    answer: Mapped[Optional["InterviewAnswer"]] = relationship(
        "InterviewAnswer", back_populates="question", uselist=False, cascade="all, delete-orphan"
    )


class InterviewAnswer(Base):
    """Candidate answers — evaluated asynchronously in background via llm_router."""

    __tablename__ = "interview_answers"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    session_id: Mapped[str] = mapped_column(
        String(36),
        ForeignKey("interview_sessions.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    question_id: Mapped[str] = mapped_column(
        String(36),
        ForeignKey("interview_questions.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )

    # Answer content
    answer_text: Mapped[str | None] = mapped_column(Text, nullable=True)

    # Evaluation — populated by background task
    score: Mapped[float | None] = mapped_column(Float, nullable=True)  # 0.0 to 1.0
    feedback: Mapped[str | None] = mapped_column(Text, nullable=True)  # AI narrative feedback
    strength: Mapped[str | None] = mapped_column(Text, nullable=True)  # What candidate did well
    missing_concepts: Mapped[Any | None] = mapped_column(
        JSON, nullable=True
    )  # List of concepts not covered
    hint_for_next: Mapped[str | None] = mapped_column(
        Text, nullable=True
    )  # Optional nudge for next question
    status: Mapped[str | None] = mapped_column(
        Enum("pending_evaluation", "evaluated", "evaluation_failed", name="answer_eval_status"),
        default="pending_evaluation",
        index=True,
    )
    # Number of evaluation attempts made (retry-on-poll recovery, see
    # interview/router.py get_results). After MAX_EVAL_RETRIES the answer is
    # reported as a partial result instead of blocking results forever.
    evaluation_attempts: Mapped[int] = mapped_column(Integer, nullable=False, default=0)

    created_at: Mapped[datetime.datetime | None] = mapped_column(DateTime, default=utcnow)
    evaluated_at: Mapped[datetime.datetime | None] = mapped_column(DateTime, nullable=True)

    # Relationships
    session: Mapped[Optional["InterviewSession"]] = relationship(
        "InterviewSession", back_populates="answers"
    )
    question: Mapped[Optional["InterviewQuestion"]] = relationship(
        "InterviewQuestion", back_populates="answer"
    )

    __table_args__ = (
        UniqueConstraint("session_id", "question_id", name="uq_session_question_answer_v2"),
    )


class LearningPath(Base):
    """Personalized learning recommendations based on skill gaps"""

    __tablename__ = "learning_paths"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    applicant_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("applicants.id", ondelete="CASCADE"), nullable=False, index=True
    )
    job_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("jobs.id", ondelete="SET NULL"), nullable=True, index=True
    )

    # Source of learning path
    generated_from: Mapped[str | None] = mapped_column(
        Enum("interview", "assessment", "manual", "job", name="path_source"), default="interview"
    )
    # UUID string id of the interview session this path was generated from.
    # v2 sessions use UUIDs, so the column is a string (String(36)).
    source_session_id: Mapped[str | None] = mapped_column(String(36), nullable=True)

    # Provenance of the paid payload: the LLM reply, a live YouTube-backed path,
    # or the offline template fallback. Kept on the row so a fallback stays
    # auditable after the response (and its in-memory ``source``) is gone.
    generation_source: Mapped[str] = mapped_column(
        String(32),
        nullable=False,
        default="llm_generated",
        server_default="llm_generated",
    )

    # Path details
    title: Mapped[str | None] = mapped_column(String(160), nullable=True)
    skill_gaps: Mapped[Any] = mapped_column(
        JSON, nullable=False
    )  # {"python": "weak", "dsa": "moderate", "dbms": "weak"}
    recommended_courses: Mapped[Any | None] = mapped_column(
        JSON, nullable=True
    )  # [{"title": "...", "url": "...", "provider": "Udemy"}]
    recommended_projects: Mapped[Any | None] = mapped_column(
        JSON, nullable=True
    )  # [{"title": "...", "description": "..."}]
    practice_problems: Mapped[Any | None] = mapped_column(
        JSON, nullable=True
    )  # Coding problems from Google Search
    topics_outline: Mapped[Any | None] = mapped_column(
        JSON, nullable=True
    )  # Structured topics tree with videos/resources

    # Priority areas
    priority_skills: Mapped[Any | None] = mapped_column(
        JSON, nullable=True
    )  # ["DSA", "DBMS"] - top 3 skills to focus on

    # Soft-delete bookkeeping. It used to live inside ``skill_gaps`` JSON, which is the
    # skill -> level map the API and the UI render; every reader had to strip the keys and
    # ``restore`` had to rewrite the JSON and flag it modified. The columns are the one
    # owner: ``app.learning.paths`` reads them, and the startup normaliser
    # (``normalize_legacy_bookkeeping``) moves rows written by older code.
    is_deleted: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=False,
        server_default=false(),
        index=True,
    )
    deleted_at: Mapped[datetime.datetime | None] = mapped_column(DateTime, nullable=True)

    # Status tracking
    status: Mapped[str | None] = mapped_column(
        Enum("active", "in_progress", "completed", name="path_status"), default="active"
    )
    progress_percentage: Mapped[float | None] = mapped_column(Float, default=0.0)
    completed_items: Mapped[list[str]] = mapped_column(
        JSON,
        nullable=False,
        default=list,
        server_default=text("'[]'"),
    )

    # Target-date pacing & study schedule (all optional; legacy rows stay NULL)
    target_completion_date: Mapped[datetime.date | None] = mapped_column(Date, nullable=True)
    weekly_study_hours: Mapped[int | None] = mapped_column(Integer, nullable=True)
    preferred_study_days: Mapped[list[str] | None] = mapped_column(JSON, nullable=True)

    created_at: Mapped[datetime.datetime | None] = mapped_column(DateTime, default=utcnow)
    updated_at: Mapped[datetime.datetime | None] = mapped_column(
        DateTime, default=utcnow, onupdate=utcnow
    )

    # Relationships
    applicant: Mapped[Optional["Applicant"]] = relationship(
        "Applicant", back_populates="learning_paths"
    )
    job: Mapped[Optional["Job"]] = relationship("Job", back_populates="learning_paths")

    __table_args__ = (
        # One learning path per source interview session. The generator reads this
        # column for idempotency; the unique index is what makes a concurrent second
        # request lose the insert instead of persisting (and charging) a duplicate.
        # Name must match ensure_schema_shims()'s CREATE UNIQUE INDEX ... IF NOT EXISTS.
        Index("uq_learning_paths_source_session_id", "source_session_id", unique=True),
    )
