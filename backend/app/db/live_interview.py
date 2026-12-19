"""Live (Cadence-style) interview models: problems, sessions, turns, events, debriefs.

Ported shapes (see docs/architecture/interview.md): one coding problem per
session, the interviewer's Notepad as a JSON column on the session row, a
durable telemetry/event log, and one debrief payload per session.

Portability guards for the future Postgres port:
- ``status`` is a plain ``String``, never a native Enum, so Alembic creates
  no Postgres enum type.
- JSON columns use the callable ``default=dict``, never a shared ``{}``.
- No SQLite-only types or SQL anywhere in this module.
"""

from __future__ import annotations

import datetime
import uuid
from typing import Any

from sqlalchemy import JSON, DateTime, Float, ForeignKey, Index, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column, relationship

from ..core.time import utcnow
from .base import Base

DEFAULT_DURATION_SEC = 2700  # 45 minutes; the phase machine scales from this


class LiveProblem(Base):
    """One problem or discussion scenario in the bank (slug PK, seeded from code)."""

    __tablename__ = "live_problems"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)  # slug
    title: Mapped[str] = mapped_column(String(200), nullable=False)
    statement: Mapped[str] = mapped_column(Text, nullable=False)
    difficulty: Mapped[str] = mapped_column(String(20), nullable=False, default="medium")
    duration_sec: Mapped[int] = mapped_column(Integer, nullable=False, default=DEFAULT_DURATION_SEC)
    # "coding" | "discussion" (plain String: no native Postgres enum).
    mode: Mapped[str] = mapped_column(
        String(20), nullable=False, default="coding", server_default="coding"
    )
    # {"python": "...", "javascript": "...", "cpp": "..."}; {} for discussion.
    starter_code: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    # Per-language harness sources plus "case_ids" (see live_interview.problems);
    # {} for discussion scenarios, which have no runner contract.
    test_harness: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)


class LiveSession(Base):
    """One live interview. ``notepad`` is the Interviewer's Notepad JSON:
    phase, probe depth, code/execution state, copilot log, rubric signals."""

    __tablename__ = "live_sessions"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    applicant_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("applicants.id", ondelete="CASCADE"), nullable=False, index=True
    )
    problem_id: Mapped[str] = mapped_column(
        String(64), ForeignKey("live_problems.id"), nullable=False, index=True
    )
    # Plain String by design (see module docstring): created | active | paused |
    # evaluating | ready | abandoned.
    status: Mapped[str] = mapped_column(String(20), nullable=False, default="created", index=True)
    # "coding" | "discussion"; derived from the chosen problem at create time.
    mode: Mapped[str] = mapped_column(
        String(20), nullable=False, default="coding", server_default="coding"
    )
    duration_sec: Mapped[int] = mapped_column(Integer, nullable=False, default=DEFAULT_DURATION_SEC)
    notepad: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    # Role snapshot taken at create time (never a live join): an expired,
    # edited or deleted job must not rewrite what the interview was for.
    job_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("jobs.id", ondelete="SET NULL"), nullable=True, index=True
    )
    # "job" | "resume" | "manual"; NULL when the student practised without a role.
    role_source: Mapped[str | None] = mapped_column(String(20), nullable=True)
    role_title: Mapped[str | None] = mapped_column(String(80), nullable=True)
    # {job_id, title, company, skills, source} — the immutable snapshot the
    # interviewer prompt, the debrief and the lobby banner read.
    role_context: Mapped[Any | None] = mapped_column(JSON, nullable=True)
    # Mean rubric score / 5 once READY (0.0-1.0); null until then. This is the
    # column the recommendation pipeline reads as the interview signal.
    overall_score: Mapped[float | None] = mapped_column(Float, nullable=True)
    started_at: Mapped[datetime.datetime | None] = mapped_column(DateTime, nullable=True)
    paused_at: Mapped[datetime.datetime | None] = mapped_column(DateTime, nullable=True)
    paused_total_sec: Mapped[int] = mapped_column(
        Integer, nullable=False, default=0, server_default="0"
    )
    ended_at: Mapped[datetime.datetime | None] = mapped_column(DateTime, nullable=True)
    completed_at: Mapped[datetime.datetime | None] = mapped_column(DateTime, nullable=True)
    created_at: Mapped[datetime.datetime] = mapped_column(
        DateTime, nullable=False, default=utcnow, index=True
    )

    applicant: Mapped[Applicant] = relationship("Applicant", back_populates="live_sessions")
    problem: Mapped[LiveProblem] = relationship("LiveProblem")
    turns: Mapped[list[LiveTurn]] = relationship(
        "LiveTurn", back_populates="session", cascade="all, delete-orphan"
    )
    events: Mapped[list[LiveSessionEvent]] = relationship(
        "LiveSessionEvent", back_populates="session", cascade="all, delete-orphan"
    )
    debrief: Mapped[LiveDebrief | None] = relationship(
        "LiveDebrief", back_populates="session", uselist=False, cascade="all, delete-orphan"
    )


class LiveTurn(Base):
    """One transcript turn (candidate or interviewer)."""

    __tablename__ = "live_turns"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    session_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("live_sessions.id", ondelete="CASCADE"), nullable=False, index=True
    )
    role: Mapped[str] = mapped_column(String(20), nullable=False)  # candidate | interviewer
    text: Mapped[str] = mapped_column(Text, nullable=False)
    ts: Mapped[datetime.datetime] = mapped_column(DateTime, nullable=False, default=utcnow)

    session: Mapped[LiveSession] = relationship("LiveSession", back_populates="turns")


class LiveSessionEvent(Base):
    """Durable telemetry history — evaluation material for the debrief."""

    __tablename__ = "live_session_events"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    session_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("live_sessions.id", ondelete="CASCADE"), nullable=False, index=True
    )
    type: Mapped[str] = mapped_column(String(40), nullable=False)
    payload: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime, nullable=False, default=utcnow)

    session: Mapped[LiveSession] = relationship("LiveSession", back_populates="events")


class LiveDebrief(Base):
    """The single debrief payload for a session (or an ``{"error": ...}`` row
    while evaluation is retryable)."""

    __tablename__ = "live_debriefs"

    session_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("live_sessions.id", ondelete="CASCADE"), primary_key=True
    )
    payload: Mapped[Any] = mapped_column(JSON, nullable=False, default=dict)
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime, nullable=False, default=utcnow)

    session: Mapped[LiveSession] = relationship("LiveSession", back_populates="debrief")


class AiGuruCoachMessage(Base):
    """One persisted turn in a candidate's AI Guru coaching thread."""

    __tablename__ = "ai_guru_coach_messages"
    __table_args__ = (Index("ix_ai_guru_coach_messages_applicant_id_id", "applicant_id", "id"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    applicant_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("applicants.id", ondelete="CASCADE"), nullable=False, index=True
    )
    role: Mapped[str] = mapped_column(String(20), nullable=False)  # user | assistant
    text: Mapped[str] = mapped_column(Text, nullable=False)
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime, nullable=False, default=utcnow)

    applicant: Mapped[Applicant] = relationship(
        "Applicant", back_populates="ai_guru_coach_messages"
    )
