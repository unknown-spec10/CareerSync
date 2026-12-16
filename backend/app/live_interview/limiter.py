"""Live-interview pacing: DB-counted start caps and per-turn pacing.

Start pace/cap reuse ``INTERVIEW_LIMITS`` (counted over live_sessions).
Turn/copilot pacing counts durable rows (live_turns / COPILOT events), so it
survives restarts on the single demo instance like the old limiter.
Ownership/state checks always run BEFORE these in the routes: a rejected
request must not spend the applicant's allowance.
"""

import datetime

from fastapi import HTTPException, status
from sqlalchemy import func, select
from sqlalchemy.orm import Session as DBSession

from ..config import INTERVIEW_LIMITS, LIVE_INTERVIEW_CONFIG
from ..core.time import utcnow
from ..db import LiveSession, LiveSessionEvent, LiveTurn


def check_live_start_limits(applicant_id: int, db: DBSession) -> None:
    """Max 1 session per SESSION_START_WINDOW_SECONDS; max
    SESSION_START_MAX_DAILY sessions per 24h (live sessions only)."""
    now = utcnow()
    window = datetime.timedelta(seconds=INTERVIEW_LIMITS["SESSION_START_WINDOW_SECONDS"])
    recent = db.scalars(
        select(LiveSession)
        .where(
            LiveSession.applicant_id == applicant_id,
            LiveSession.created_at >= now - window,
        )
        .order_by(LiveSession.created_at.desc())
    ).first()
    if recent is not None:
        wait = int((recent.created_at + window - now).total_seconds())
        if wait > 0:
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail=f"Please wait {wait} seconds before starting another live interview.",
            )

    daily_count = (
        db.scalar(
            select(func.count())
            .select_from(LiveSession)
            .where(
                LiveSession.applicant_id == applicant_id,
                LiveSession.created_at >= now - datetime.timedelta(hours=24),
            )
        )
        or 0
    )
    if daily_count >= INTERVIEW_LIMITS["SESSION_START_MAX_DAILY"]:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=(
                f"You have reached your daily limit of {INTERVIEW_LIMITS['SESSION_START_MAX_DAILY']} "
                "live interviews. Please try again tomorrow."
            ),
        )


def _seconds_since(ts) -> float:
    return (utcnow() - ts).total_seconds()


def check_live_turn_limits(db: DBSession, session_id: str) -> None:
    """Pacing + volume guard for POST /turn, checked before streaming.

    2s min interval since the last transcript turn (barge-in friendly: a
    quick follow-up after an interrupted turn is human, a machine-gun of
    turns is not) and a hard per-session turn cap.
    """
    count = (
        db.scalar(
            select(func.count()).select_from(LiveTurn).where(LiveTurn.session_id == session_id)
        )
        or 0
    )
    if count >= int(LIVE_INTERVIEW_CONFIG["MAX_TURNS_PER_SESSION"]):
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="This live session has reached its turn limit.",
        )
    last = db.scalars(
        select(LiveTurn)
        .where(LiveTurn.session_id == session_id)
        .order_by(LiveTurn.ts.desc(), LiveTurn.id.desc())
    ).first()
    if last is not None:
        gap = _seconds_since(last.ts)
        minimum = float(LIVE_INTERVIEW_CONFIG["TURN_MIN_INTERVAL_SECONDS"])
        if gap < minimum:
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail=f"Please wait {int(minimum - gap) + 1}s between interviewer turns.",
            )


def check_live_copilot_limits(db: DBSession, session_id: str) -> None:
    """Pacing + volume guard for POST /copilot, counted from durable COPILOT
    events (recorded before streaming starts)."""
    count = (
        db.scalar(
            select(func.count())
            .select_from(LiveSessionEvent)
            .where(
                LiveSessionEvent.session_id == session_id,
                LiveSessionEvent.type == "COPILOT",
            )
        )
        or 0
    )
    if count >= int(LIVE_INTERVIEW_CONFIG["MAX_COPILOT_CALLS_PER_SESSION"]):
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="This live session has reached its copilot call limit.",
        )
    last: LiveSessionEvent | None = db.scalars(
        select(LiveSessionEvent)
        .where(
            LiveSessionEvent.session_id == session_id,
            LiveSessionEvent.type == "COPILOT",
        )
        .order_by(LiveSessionEvent.created_at.desc(), LiveSessionEvent.id.desc())
    ).first()
    if last is not None:
        gap = _seconds_since(last.created_at)
        minimum = float(LIVE_INTERVIEW_CONFIG["COPILOT_MIN_INTERVAL_SECONDS"])
        if gap < minimum:
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail=f"Please wait {int(minimum - gap) + 1}s between copilot messages.",
            )


def check_live_events_limits(db: DBSession, session_id: str, incoming_count: int = 1) -> None:
    """Durable per-session volume cap for POST /events.

    Rejects an incoming batch cleanly with HTTP 429 if persisting it would
    cross ``MAX_EVENTS_PER_SESSION``, preventing partial inserts.
    """
    max_events = int(LIVE_INTERVIEW_CONFIG["MAX_EVENTS_PER_SESSION"])
    existing = (
        db.scalar(
            select(func.count())
            .select_from(LiveSessionEvent)
            .where(LiveSessionEvent.session_id == session_id)
        )
        or 0
    )
    if existing + max(0, incoming_count) > max_events:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="This live session has reached its event limit.",
        )


def check_live_execute_limits(db: DBSession, session_id: str) -> None:
    """Pacing + volume guard for POST /execute, counted from durable CODE_RUN
    events."""
    count = (
        db.scalar(
            select(func.count())
            .select_from(LiveSessionEvent)
            .where(
                LiveSessionEvent.session_id == session_id,
                LiveSessionEvent.type == "CODE_RUN",
            )
        )
        or 0
    )
    if count >= int(LIVE_INTERVIEW_CONFIG["MAX_EXECUTES_PER_SESSION"]):
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="This live session has reached its code execution limit.",
        )
    last: LiveSessionEvent | None = db.scalars(
        select(LiveSessionEvent)
        .where(
            LiveSessionEvent.session_id == session_id,
            LiveSessionEvent.type == "CODE_RUN",
        )
        .order_by(LiveSessionEvent.created_at.desc(), LiveSessionEvent.id.desc())
        .limit(1)
    ).first()
    if last is not None:
        gap = _seconds_since(last.created_at)
        minimum = float(LIVE_INTERVIEW_CONFIG["EXECUTE_MIN_INTERVAL_SECONDS"])
        if gap < minimum:
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail=f"Please wait {int(minimum - gap) + 1}s between code executions.",
            )


def check_live_retry_eval_limits(db: DBSession, session_id: str) -> None:
    """Cumulative per-session retry cap for POST /retry-eval, counted from
    durable EVAL_RETRY audit events so deleting LiveDebrief cannot reset it."""
    count = (
        db.scalar(
            select(func.count())
            .select_from(LiveSessionEvent)
            .where(
                LiveSessionEvent.session_id == session_id,
                LiveSessionEvent.type == "EVAL_RETRY",
            )
        )
        or 0
    )
    if count >= int(LIVE_INTERVIEW_CONFIG["MAX_DEBRIEF_RETRIES_PER_SESSION"]):
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="This live session has reached its evaluation retry limit.",
        )
