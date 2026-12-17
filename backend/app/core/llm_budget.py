"""Durable daily LLM-call budget.

The old counter was process-local: a Cloud Run cold start reset it, so a crash
loop could spend past ``LLM_MAX_CALLS_PER_DAY`` without anyone noticing. The
counter now lives in ``llm_call_budget`` and is consumed with one atomic
conditional upsert, which is also the concurrency guard across threads and
instances.

The budget is a cost ceiling, not a cache: if the database cannot answer, the
call is refused (fail closed) rather than allowed without a ceiling.
"""

from __future__ import annotations

import datetime
import logging

from sqlalchemy import delete, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

from ..core.time import utcnow
from ..db.helpers import SessionLocal
from ..db.rate_limit import LlmCallBudget

logger = logging.getLogger(__name__)


class LLMCallBudgetExceeded(RuntimeError):
    """Raised when the daily LLM call ceiling is exhausted or unavailable."""


def consume_llm_call(limit: int) -> int:
    """Consume one call and return the new daily count.

    ``limit <= 0`` means unlimited and performs no database work. An empty
    conditional upsert result means the limit was reached; a database error is
    also reported as ``LLMCallBudgetExceeded`` (fail closed).
    """
    try:
        limit = int(limit or 0)
    except (TypeError, ValueError):
        limit = 0
    if limit <= 0:
        return 0

    day = utcnow().date().isoformat()
    now = utcnow()
    try:
        db = SessionLocal()
    except Exception as exc:  # noqa: BLE001 — fail closed if the factory is broken
        logger.error("LLM call budget session unavailable; refusing the call: %s", exc)
        raise LLMCallBudgetExceeded(
            "LLM call budget unavailable; refusing the call rather than spending without a ceiling."
        ) from exc
    try:
        dialect = db.get_bind().dialect.name
        if dialect in ("sqlite", "postgresql"):
            insert_fn = sqlite_insert if dialect == "sqlite" else pg_insert
            statement = (
                insert_fn(LlmCallBudget)
                .values(day=day, calls=1, updated_at=now)
                .on_conflict_do_update(
                    index_elements=[LlmCallBudget.day],
                    set_={
                        "calls": LlmCallBudget.calls + 1,
                        "updated_at": now,
                    },
                    where=LlmCallBudget.calls < limit,
                )
                .returning(LlmCallBudget.calls)
            )
            used = db.scalar(statement)
            if used is None:
                current = (
                    db.scalar(select(LlmCallBudget.calls).where(LlmCallBudget.day == day)) or 0
                )
                db.rollback()
                raise LLMCallBudgetExceeded(
                    f"LLM_MAX_CALLS_PER_DAY={limit} reached ({current}/{limit}); "
                    "refusing further LLM calls today."
                )
            db.commit()
            return int(used)

        # Portable fallback for a dialect without ON CONFLICT.
        if db.scalars(select(LlmCallBudget).where(LlmCallBudget.day == day)).first() is None:
            db.add(LlmCallBudget(day=day, calls=0, updated_at=now))
            db.flush()

        # Atomic conditional increment: the loser waits on the row,
        # re-evaluates the predicate, and updates zero rows.
        updated = db.execute(
            update(LlmCallBudget)
            .where(
                LlmCallBudget.day == day,
                LlmCallBudget.calls < limit,
            )
            .values(
                calls=LlmCallBudget.calls + 1,
                updated_at=now,
            )
            .execution_options(synchronize_session=False)
        ).rowcount
        if not updated:
            used = db.scalar(select(LlmCallBudget.calls).where(LlmCallBudget.day == day)) or 0
            db.rollback()
            raise LLMCallBudgetExceeded(
                f"LLM_MAX_CALLS_PER_DAY={limit} reached ({used}/{limit}); "
                "refusing further LLM calls today."
            )

        used = db.scalar(select(LlmCallBudget.calls).where(LlmCallBudget.day == day)) or 0
        db.commit()
        return int(used)
    except LLMCallBudgetExceeded:
        raise
    except Exception as exc:  # noqa: BLE001 — fail closed on any storage error
        db.rollback()
        logger.error("LLM call budget unavailable; refusing the call: %s", exc)
        raise LLMCallBudgetExceeded(
            "LLM call budget unavailable; refusing the call rather than spending without a ceiling."
        ) from exc
    finally:
        db.close()


def prune_llm_budget(days: int = 7) -> int:
    """Delete budget rows older than ``days``; returns the deleted row count."""
    cutoff = (utcnow().date() - datetime.timedelta(days=max(1, days))).isoformat()
    db = SessionLocal()
    try:
        deleted = db.execute(
            delete(LlmCallBudget)
            .where(LlmCallBudget.day < cutoff)
            .execution_options(synchronize_session=False)
        ).rowcount
        db.commit()
        return int(deleted or 0)
    except Exception as exc:  # noqa: BLE001 — a cleanup must not fail startup
        db.rollback()
        logger.warning("LLM budget prune failed: %s", exc)
        return 0
    finally:
        db.close()
