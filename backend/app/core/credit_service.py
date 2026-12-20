"""
Credit Management Service - Handles quota, spending, and refills

Note: Pylance warnings about SQLAlchemy column assignments are expected.
SQLAlchemy uses descriptors that allow runtime assignment even though static type checking shows warnings.
These are not runtime errors - the code works correctly.
"""

# pyright: reportAttributeAccessIssue=false
import contextlib
import datetime
import logging
from collections.abc import Iterator

from sqlalchemy import case, func, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session
from sqlalchemy.sql.elements import ColumnElement

from ..config import CREDIT_CONFIG
from ..db import CreditAccount, CreditTransaction, CreditUsageStats, SystemConfiguration
from .time import utcnow

logger = logging.getLogger(__name__)

# Charge-before-work reservations. ``charge_for_attempt`` stamps the spend row's
# ``transaction_metadata`` with a state so a process that dies between the spend
# and its refund leaves a recoverable record instead of a silent loss:
#
#   reserved  -> the charge landed, the work is not settled yet
#   committed -> the body succeeded; the charge is final
#   released  -> the body failed (or a reconciler released it) and the refund landed
#
# The reconciler (backend/scripts/reconcile_credit_reservations.py) refunds rows
# left in ``reserved`` past a grace period. A released spend records the refund
# row's id so a second run is a no-op.
RESERVATION_STATE_KEY = "reservation"
RESERVATION_RESERVED = "reserved"
RESERVATION_COMMITTED = "committed"
RESERVATION_RELEASED = "released"
RELEASE_REFERENCE_TYPE = "charge_reservation_release"


class InsufficientCreditsError(Exception):
    """Raised when an atomic spend finds the balance too low.

    This is raised AFTER a conditional row-level update matched zero rows,
    which means another concurrent request already consumed the balance
    (TOCTOU protection) or the balance was genuinely insufficient.
    """

    def __init__(
        self,
        applicant_id: int,
        cost: int,
        current_credits: int,
        *,
        reason: str | None = None,
        payload: dict | None = None,
    ):
        self.applicant_id = applicant_id
        self.cost = cost
        self.current_credits = current_credits
        self.reason = reason
        self.payload = payload
        super().__init__(
            reason
            or (
                f"Insufficient credits for applicant {applicant_id}: "
                f"need {cost}, have {current_credits}"
            )
        )


def next_daily_reset_at(now: datetime.datetime | None = None) -> datetime.datetime:
    """Return the next UTC midnight, matching ``reset_daily_stats_if_needed``."""
    ref = now or utcnow()
    next_day = ref.date() + datetime.timedelta(days=1)
    return datetime.datetime.combine(next_day, datetime.time.min)


def _to_utc_iso(value: datetime.datetime | None) -> str | None:
    """Serialize a naive or aware UTC datetime as an ISO-8601 string with ``Z``."""
    if value is None:
        return None
    if value.tzinfo is None:
        return value.replace(tzinfo=datetime.UTC).isoformat().replace("+00:00", "Z")
    return value.astimezone(datetime.UTC).isoformat().replace("+00:00", "Z")


def build_credit_error_payload(
    *,
    message: str,
    reason: str,
    account,
    stats=None,
    cost: int | None = None,
    now: datetime.datetime | None = None,
    credits_used_today: int | None = None,
    max_daily_credits: int | None = None,
) -> dict:
    """Build the structured HTTP 402 error detail payload."""
    ref_now = now or utcnow()
    is_premium = bool(getattr(account, "is_premium", False))
    used_today = (
        int(credits_used_today)
        if credits_used_today is not None
        else int(getattr(stats, "credits_used_today", 0) or 0)
        if stats is not None
        else 0
    )
    max_daily = (
        int(max_daily_credits)
        if max_daily_credits is not None
        else int(CREDIT_CONFIG.get("MAX_DAILY_CREDITS_USAGE", 0) or 0)
    )
    remaining_today = max(0, max_daily - used_today) if max_daily > 0 else 0
    daily_blocked = reason in (
        "daily_limit_reached",
        "daily_generation_limit_reached",
    ) or (max_daily > 0 and cost is not None and used_today + cost > max_daily)
    can_upgrade_to_resolve = (not is_premium) and (not daily_blocked)
    next_refill = getattr(account, "next_refill_at", None)

    payload: dict = {
        "message": message,
        "reason": reason,
        "is_premium": is_premium,
        "can_upgrade_to_resolve": can_upgrade_to_resolve,
        "daily_reset_at": _to_utc_iso(next_daily_reset_at(ref_now)),
        "next_refill_at": _to_utc_iso(next_refill),
        "credits_used_today": used_today,
        "max_daily_credits": max_daily,
        "remaining_today": remaining_today,
    }
    if cost is not None:
        payload["cost"] = cost
    current_credits = getattr(account, "current_credits", None)
    if current_credits is not None:
        payload["credits"] = int(current_credits)
    return payload


_STRUCTURED_CREDIT_ERROR_KEYS = (
    "message",
    "reason",
    "is_premium",
    "can_upgrade_to_resolve",
    "daily_reset_at",
    "next_refill_at",
    "credits_used_today",
    "max_daily_credits",
    "remaining_today",
    "credits",
    "cost",
)


def credit_error_detail(message: str, context: dict | None = None) -> dict | str:
    """Extract the structured HTTP 402 detail dict from a ``check_eligibility`` result."""
    if not isinstance(context, dict) or "reason" not in context:
        return message
    payload = {k: context[k] for k in _STRUCTURED_CREDIT_ERROR_KEYS if k in context}
    payload.setdefault("message", message)
    return payload


def _premium_limit(account, premium_value: int, config_key: str) -> int:
    """Return the premium cap when the account is premium, else the configured default.

    Dedupe of eight identical ``X if is_premium else CREDIT_CONFIG[...]`` ternaries
    previously repeated in ``check_eligibility`` and ``get_account_summary``.
    """
    return premium_value if getattr(account, "is_premium", False) else CREDIT_CONFIG[config_key]


def _clamped_subtract(column: ColumnElement, amount: int) -> ColumnElement:
    """Return the portable SQL expression ``max(0, column - amount)``.

    ``CASE`` rather than the dialect-split scalar forms (SQLite's ``max(a, b)`` vs
    Postgres's ``greatest(a, b)``) keeps the atomic counter update portable. A NULL
    counter is treated as zero, matching the ``getattr(..., 0)`` reads elsewhere.
    """
    current = func.coalesce(column, 0)
    return case((current >= amount, current - amount), else_=0)


def commit_credits(db: Session, *, context: str) -> None:
    """Commit the transaction the caller owns, logging and re-raising any failure.

    Every ``CreditService`` writer only flushes (see the class docstring), so the
    call site is the transaction boundary. Committing there must not turn a failed
    commit into a success response: the error is logged with its traceback, the
    session is rolled back so no half-applied state survives, and the exception is
    re-raised for the route to answer honestly.
    """
    try:
        db.commit()
    except Exception:
        logger.error("Credit transaction commit failed (%s); rolling back", context, exc_info=True)
        try:
            db.rollback()
        except Exception:
            logger.error("Rollback failed after a credit commit error (%s)", context, exc_info=True)
        raise


class CreditService:
    """
    Service for managing interview credits and usage quotas.

    Transaction contract: **the caller owns the transaction boundary.**

    Every write method here — :meth:`get_or_create_account`, :meth:`check_and_refill`,
    :meth:`reset_daily_stats_if_needed`, :meth:`reset_weekly_stats_if_needed`,
    :meth:`check_eligibility`, :meth:`spend_credits`, :meth:`refund_credits`,
    :meth:`add_bonus_credits` and :meth:`record_transaction` — only ``flush()``es what
    it stages; none of them commit. A caller may therefore compose a spend (or a
    refund, refill or account creation) with its own writes in one transaction and
    roll the whole unit back if anything fails, which was impossible while each
    method committed on its own. Call sites call :func:`commit_credits` once their
    unit of work is complete.

    The charge helpers are complete boundaries in themselves and commit where they
    historically did: :meth:`charge_for_success` commits right after its spend, and
    :meth:`charge_for_attempt` commits on entry (so the charge lands before the
    work) and again after its compensating refund.

    Read helpers that may write (``get_or_create_account``, ``check_and_refill``,
    ``get_account_summary``) follow the same rule: their callers commit.
    """

    def __init__(self, db: Session):
        self.db = db

    def get_or_create_account(self, applicant_id: int) -> CreditAccount:
        """
        Get credit account for applicant, create if doesn't exist.
        """
        account = self.db.scalars(
            select(CreditAccount).where(CreditAccount.applicant_id == applicant_id)
        ).first()

        if not account:
            # Calculate next refill date (7 days from now)
            next_refill = utcnow() + datetime.timedelta(days=CREDIT_CONFIG["CREDITS_REFILL_DAYS"])

            account = CreditAccount(
                applicant_id=applicant_id,
                current_credits=CREDIT_CONFIG["DEFAULT_WEEKLY_CREDITS"],
                total_earned=CREDIT_CONFIG["DEFAULT_WEEKLY_CREDITS"],
                next_refill_at=next_refill,
                weekly_credit_limit=CREDIT_CONFIG["DEFAULT_WEEKLY_CREDITS"],
            )
            self.db.add(account)
            self.db.flush()  # Populate account.id

            # Create usage stats
            stats = CreditUsageStats(account_id=account.id)
            self.db.add(stats)

            # The caller commits (class docstring). Flushing keeps the new stats row
            # visible to the caller's next query even when its session disables
            # autoflush, so a second stats row cannot be staged.
            self.db.flush()
            self.db.refresh(account)

        return account

    def check_and_refill(self, account: CreditAccount) -> bool:
        """
        Check if refill is due and apply it.
        Returns True if refilled.
        """
        now = utcnow()

        # Compare dates - handle SQLAlchemy column safely
        next_refill = getattr(account, "next_refill_at", None)
        if next_refill and now >= next_refill:
            # Apply refill. The ledger must record what was *applied*, not the nominal
            # allowance: the balance is capped at two weeks, so a refill at the cap applies
            # 0 credits. Logging the nominal 60 made every reconciliation of
            # `total_earned` against `sum(credit_transactions.amount)` wrong.
            refill_amount = account.weekly_credit_limit
            before = getattr(account, "current_credits", 0) or 0
            after = min(before + refill_amount, account.weekly_credit_limit * 2)
            applied = after - before

            account.current_credits = after
            account.total_earned = (getattr(account, "total_earned", 0) or 0) + applied
            account.last_refill_at = now
            account.next_refill_at = now + datetime.timedelta(
                days=CREDIT_CONFIG["CREDITS_REFILL_DAYS"]
            )

            # Only write a ledger row when credits actually moved.
            if applied > 0:
                transaction = CreditTransaction(
                    account_id=account.id,
                    transaction_type="refill",
                    amount=applied,
                    balance_after=account.current_credits,
                    activity_type="weekly_refill",
                    description=f"Weekly refill of {applied} credits",
                )
                self.db.add(transaction)
            self.db.flush()

            return True

        return False

    def reset_daily_stats_if_needed(self, stats: CreditUsageStats) -> None:
        """Reset daily counters if it's a new day."""
        now = utcnow()
        last_reset = getattr(stats, "last_daily_reset", None) or now

        # Check if last reset was yesterday or earlier
        if last_reset.date() < now.date():
            stats.credits_used_today = 0
            stats.micro_sessions_today = 0
            stats.coding_questions_today = 0
            stats.last_daily_reset = now
            self.db.flush()

    def reset_weekly_stats_if_needed(self, stats: CreditUsageStats) -> None:
        """Reset weekly counters if 7 days have passed."""
        now = utcnow()
        last_reset = getattr(stats, "last_weekly_reset", None) or now

        days_diff = (now - last_reset).days
        if days_diff >= 7:
            stats.credits_used_this_week = 0
            stats.full_interviews_this_week = 0
            stats.project_ideas_this_week = 0
            stats.last_weekly_reset = now
            self.db.flush()

    def check_eligibility(
        self, applicant_id: int, activity_type: str, custom_cost: int | None = None
    ) -> tuple[bool, str, dict]:
        """
        Check if user can perform activity based on credits and rate limits.

        Returns:
            (can_proceed: bool, message: str, context: dict)
        """
        account = self.get_or_create_account(applicant_id)

        # Check for refill
        self.check_and_refill(account)

        # Get usage stats
        stats = self.db.scalars(
            select(CreditUsageStats).where(CreditUsageStats.account_id == account.id)
        ).first()

        if not stats:
            stats = CreditUsageStats(account_id=account.id)
            self.db.add(stats)
            self.db.flush()  # Caller commits (class docstring)
            self.db.refresh(stats)

        # Reset counters if needed
        self.reset_daily_stats_if_needed(stats)
        self.reset_weekly_stats_if_needed(stats)

        # Determine cost and limits
        if activity_type == "full_interview":
            cost = (
                custom_cost
                if custom_cost is not None
                else CREDIT_CONFIG["FULL_MOCK_INTERVIEW_COST"]
            )
            weekly_limit = _premium_limit(account, 20, "MAX_FULL_INTERVIEWS_PER_WEEK")
            current_count = stats.full_interviews_this_week
            limit_name = "full interviews this week"

            if current_count >= weekly_limit:
                msg = f"Weekly limit reached ({weekly_limit} {limit_name})"
                payload = build_credit_error_payload(
                    message=msg,
                    reason="weekly_interview_limit_reached",
                    account=account,
                    stats=stats,
                    cost=cost,
                )
                return (
                    False,
                    msg,
                    {
                        **payload,
                        "credits": getattr(account, "current_credits", 0),
                        "limit_reached": True,
                    },
                )
        elif activity_type == "learning_path_generation":
            config_cost = self.db.scalars(
                select(SystemConfiguration).filter_by(key="learning_path_generation_cost")
            ).first()
            cost = (
                int(config_cost.value)
                if config_cost
                else CREDIT_CONFIG.get("LEARNING_PATH_GENERATION_COST", 10)
            )
        elif activity_type == "recommendation_refresh":
            cost = (
                custom_cost
                if custom_cost is not None
                else CREDIT_CONFIG.get("RECOMMENDATION_REFRESH_COST", 5)
            )
        elif activity_type == "cover_letter_generation":
            cost = (
                custom_cost
                if custom_cost is not None
                else CREDIT_CONFIG.get("COVER_LETTER_GENERATION_COST", 2)
            )
        else:
            cost = 1  # Default

        # Check credit balance
        current_credits = getattr(account, "current_credits", 0)
        if current_credits < cost:
            now = utcnow()
            next_refill = getattr(account, "next_refill_at", now)
            days_until_refill = (next_refill - now).days
            msg = (
                f"Insufficient credits. Need {cost}, have {current_credits}. "
                f"Refill in {days_until_refill} days."
            )
            payload = build_credit_error_payload(
                message=msg,
                reason="insufficient_credits",
                account=account,
                stats=stats,
                cost=cost,
                now=now,
            )
            return (
                False,
                msg,
                {
                    **payload,
                    "credits": current_credits,
                    "cost": cost,
                    "next_refill_days": days_until_refill,
                },
            )

        # Check daily usage limit
        credits_today = getattr(stats, "credits_used_today", 0)
        max_daily_credits = int(CREDIT_CONFIG.get("MAX_DAILY_CREDITS_USAGE", 0) or 0)
        if max_daily_credits > 0 and credits_today + cost > max_daily_credits:
            remaining_today = max(0, max_daily_credits - credits_today)
            msg = (
                f"Daily usage limit reached ({credits_today}/{max_daily_credits} credits used today). "
                f"Remaining today: {remaining_today}"
            )
            payload = build_credit_error_payload(
                message=msg,
                reason="daily_limit_reached",
                account=account,
                stats=stats,
                cost=cost,
                credits_used_today=credits_today,
                max_daily_credits=max_daily_credits,
            )
            return (
                False,
                msg,
                {
                    **payload,
                    "credits": current_credits,
                    "daily_limit_reached": True,
                    "credits_used_today": credits_today,
                    "remaining_today": remaining_today,
                },
            )

        # All checks passed
        context = {
            "credits": account.current_credits,
            "cost": cost,
            "balance_after": account.current_credits - cost,
            "next_refill_days": (account.next_refill_at - utcnow()).days,
        }

        return True, "Eligible", context

    def _enforce_spend_caps(
        self,
        *,
        account: CreditAccount,
        stats: CreditUsageStats,
        activity_type: str,
        cost: int,
        applicant_id: int,
    ) -> None:
        """Consume the daily and weekly quotas with conditional updates.

        ``check_eligibility`` is advisory: two concurrent requests can both read
        the same counters and pass. The conditional UPDATE is the real guard — the
        loser blocks on the stats row and re-evaluates the predicate after the
        winner commits. Stages only; ``spend_credits`` owns the savepoint.
        """
        now = utcnow()
        max_daily = int(CREDIT_CONFIG.get("MAX_DAILY_CREDITS_USAGE", 0) or 0)
        counters = {
            "credits_used_today": func.coalesce(CreditUsageStats.credits_used_today, 0) + cost,
            "credits_used_this_week": func.coalesce(CreditUsageStats.credits_used_this_week, 0)
            + cost,
        }
        if max_daily > 0:
            updated = self.db.execute(
                update(CreditUsageStats)
                .where(
                    CreditUsageStats.id == stats.id,
                    func.coalesce(CreditUsageStats.credits_used_today, 0) + cost <= max_daily,
                )
                .values(counters)
                .execution_options(synchronize_session=False)
            ).rowcount
            if not updated:
                used = (
                    self.db.scalar(
                        select(CreditUsageStats.credits_used_today).where(
                            CreditUsageStats.id == stats.id
                        )
                    )
                    or 0
                )
                msg = (
                    f"Daily usage limit reached ({used}/{max_daily} credits used today). "
                    f"Remaining today: {max(0, max_daily - used)}"
                )
                payload = build_credit_error_payload(
                    message=msg,
                    reason="daily_limit_reached",
                    account=account,
                    stats=stats,
                    cost=cost,
                    now=now,
                    credits_used_today=used,
                    max_daily_credits=max_daily,
                )
                raise InsufficientCreditsError(
                    applicant_id,
                    cost,
                    getattr(account, "current_credits", 0),
                    reason=msg,
                    payload=payload,
                )
        else:
            self.db.execute(
                update(CreditUsageStats)
                .where(CreditUsageStats.id == stats.id)
                .values(counters)
                .execution_options(synchronize_session=False)
            )
        self.db.refresh(stats)

        if activity_type == "full_interview":
            weekly_limit = _premium_limit(account, 20, "MAX_FULL_INTERVIEWS_PER_WEEK")
            updated = self.db.execute(
                update(CreditUsageStats)
                .where(
                    CreditUsageStats.id == stats.id,
                    func.coalesce(CreditUsageStats.full_interviews_this_week, 0) + 1
                    <= weekly_limit,
                )
                .values(
                    full_interviews_this_week=func.coalesce(
                        CreditUsageStats.full_interviews_this_week, 0
                    )
                    + 1,
                    last_full_interview_at=now,
                )
                .execution_options(synchronize_session=False)
            ).rowcount
            if not updated:
                msg = f"Weekly limit reached ({weekly_limit} full interviews this week)"
                payload = build_credit_error_payload(
                    message=msg,
                    reason="weekly_interview_limit_reached",
                    account=account,
                    stats=stats,
                    cost=cost,
                    now=now,
                )
                raise InsufficientCreditsError(
                    applicant_id,
                    cost,
                    getattr(account, "current_credits", 0),
                    reason=msg,
                    payload=payload,
                )
            self.db.refresh(stats)

    def spend_credits(
        self,
        applicant_id: int,
        activity_type: str,
        cost: int,
        reference_id: int | None = None,
        reference_type: str | None = None,
        description: str | None = None,
        transaction_metadata: dict | None = None,
        idempotency_key: str | None = None,
    ) -> CreditTransaction:
        """
        Atomically deduct credits and log a transaction.

        Concurrency-safe: the balance is decremented with a single conditional
        UPDATE that only matches when the row still holds >= cost credits, so
        two concurrent requests can never both spend the same balance. The daily
        and weekly quotas are enforced here with conditional updates too; the
        advisory check in :meth:`check_eligibility` cannot serialize two requests.
        ``idempotency_key`` returns the original transaction instead of debiting
        again.

        The spend runs in a savepoint: a failed quota or balance check undoes
        only this spend, leaving work the caller staged around it intact. Stages
        only on success: the caller commits (class docstring).
        """
        # Normalize before the lookup and the insert: an empty header must become
        # NULL, not '', because the partial unique index includes every non-NULL
        # value and the second empty-string spend would be mistaken for a retry.
        if idempotency_key is not None:
            idempotency_key = idempotency_key.strip()[:128] or None

        account = self.get_or_create_account(applicant_id)

        # A retry with the same key is a no-op: return the original spend. The
        # unique index on (account_id, idempotency_key) is the cross-process
        # backstop; the query here is the fast path for a sequential retry.
        if idempotency_key:
            existing = self.db.scalars(
                select(CreditTransaction).where(
                    CreditTransaction.account_id == account.id,
                    CreditTransaction.idempotency_key == idempotency_key,
                )
            ).first()
            if existing is not None:
                return existing

        stats = self.db.scalars(
            select(CreditUsageStats).where(CreditUsageStats.account_id == account.id)
        ).first()
        if stats is None:
            stats = CreditUsageStats(account_id=account.id)
            self.db.add(stats)
            self.db.flush()
            self.db.refresh(stats)

        # A savepoint keeps this spend's stats/balance/ledger writes atomic even
        # though the caller owns the outer transaction. If the daily cap or the
        # balance check fails, only this spend is undone; work the caller staged
        # around it survives until the caller decides to commit or roll back.
        savepoint = self.db.begin_nested()
        try:
            self._enforce_spend_caps(
                account=account,
                stats=stats,
                activity_type=activity_type,
                cost=cost,
                applicant_id=applicant_id,
            )

            # Atomic conditional decrement (row-locked by the DB until commit).
            updated = self.db.execute(
                update(CreditAccount)
                .where(
                    CreditAccount.id == account.id,
                    CreditAccount.current_credits >= cost,
                )
                .values(
                    current_credits=CreditAccount.current_credits - cost,
                    total_spent=func.coalesce(CreditAccount.total_spent, 0) + cost,
                )
                .execution_options(synchronize_session=False)
            ).rowcount
            if not updated:
                current = (
                    self.db.scalar(
                        select(CreditAccount.current_credits).where(CreditAccount.id == account.id)
                    )
                    or 0
                )
                now = utcnow()
                next_refill = getattr(account, "next_refill_at", now)
                days_until_refill = (next_refill - now).days
                msg = (
                    f"Insufficient credits. Need {cost}, have {current}. "
                    f"Refill in {days_until_refill} days."
                )
                payload = build_credit_error_payload(
                    message=msg,
                    reason="insufficient_credits",
                    account=account,
                    stats=stats,
                    cost=cost,
                    now=now,
                )
                payload["credits"] = int(current)
                raise InsufficientCreditsError(
                    applicant_id,
                    cost,
                    current,
                    reason=msg,
                    payload=payload,
                )

            # Re-read the authoritative post-update values.
            self.db.refresh(account)

            allowed_activity_types = set(getattr(CreditTransaction.activity_type.type, "enums", ()))
            persisted_activity_type = (
                activity_type
                if not allowed_activity_types or activity_type in allowed_activity_types
                else None
            )
            persisted_metadata = dict(transaction_metadata) if transaction_metadata else None
            if persisted_activity_type is None and activity_type:
                persisted_metadata = {**(persisted_metadata or {}), "activity_type": activity_type}

            transaction = CreditTransaction(
                account_id=account.id,
                transaction_type="spend",
                amount=-cost,
                balance_after=getattr(account, "current_credits", 0),
                activity_type=persisted_activity_type,
                reference_id=reference_id,
                reference_type=reference_type,
                description=description or f"Spent {cost} credits on {activity_type}",
                transaction_metadata=persisted_metadata,
                idempotency_key=idempotency_key,
            )
            self.db.add(transaction)
            self.db.flush()  # Caller commits (class docstring)
            self.db.refresh(transaction)
            savepoint.commit()
            return transaction
        except IntegrityError:
            # Two requests raced on the same key. The winner's row is the result;
            # if it belongs to a still-uncommitted transaction, re-raise so the
            # caller can decide (a retry will find it after the commit).
            savepoint.rollback()
            if idempotency_key:
                existing = self.db.scalars(
                    select(CreditTransaction).where(
                        CreditTransaction.account_id == account.id,
                        CreditTransaction.idempotency_key == idempotency_key,
                    )
                ).first()
                if existing is not None:
                    return existing
            raise
        except Exception:
            savepoint.rollback()
            raise

    def charge_for_success(
        self,
        applicant_id: int,
        activity_type: str,
        cost: int,
        *,
        description: str | None = None,
        reference_id: int | None = None,
        reference_type: str | None = None,
        idempotency_key: str | None = None,
    ) -> None:
        """Spend credits for work that has already succeeded, or report and re-raise.

        One owner for the spend leg of the check→spend→refund invariant shared by
        every caller that persists an artefact before charging it. Any failure is
        logged with its traceback and re-raised, so the caller can undo its work and
        answer honestly rather than deliver unpaid work.

        This helper is its own transaction boundary: it commits the spend (through
        :func:`commit_credits`) before returning. A commit failure is rolled back,
        logged and re-raised, so the caller's compensation still runs.
        """
        try:
            self.spend_credits(
                applicant_id=applicant_id,
                activity_type=activity_type,
                cost=cost,
                reference_id=reference_id,
                reference_type=reference_type,
                description=description,
                idempotency_key=idempotency_key,
            )
            commit_credits(
                self.db,
                context=f"charge_for_success({activity_type}, applicant={applicant_id})",
            )
        except Exception as exc:
            logger.error(
                "Credit charge failed for applicant %s (%s, cost=%s, reference=%s/%s): %s",
                applicant_id,
                activity_type,
                cost,
                reference_type,
                reference_id,
                exc,
                exc_info=True,
            )
            raise

    def reserve_attempt(
        self,
        applicant_id: int,
        activity_type: str,
        cost: int,
        *,
        description: str,
        reference_id: int | None = None,
        reference_type: str | None = None,
        idempotency_key: str | None = None,
    ) -> tuple[CreditTransaction, int]:
        """Reserve credits before an attempt and commit the reserved spend row."""
        transaction = self.spend_credits(
            applicant_id=applicant_id,
            activity_type=activity_type,
            cost=cost,
            reference_id=reference_id,
            reference_type=reference_type,
            description=description,
            transaction_metadata={RESERVATION_STATE_KEY: RESERVATION_RESERVED},
            idempotency_key=idempotency_key,
        )
        spend_id = transaction.id
        commit_credits(
            self.db,
            context=f"charge_for_attempt spend ({activity_type}, applicant={applicant_id})",
        )
        return transaction, spend_id

    def release_attempt(
        self,
        spend_id: int,
        *,
        applicant_id: int,
        activity_type: str,
        cost: int,
        exc: BaseException,
        reference_id: int | None = None,
        reference_type: str | None = None,
    ) -> None:
        """Roll back any failed body writes, refund the reserved spend, and mark it released."""
        logger.error(
            "Work failed after charging applicant %s (%s, cost=%s, reference=%s/%s); refunding: %s",
            applicant_id,
            activity_type,
            cost,
            reference_type,
            reference_id,
            exc,
            exc_info=True,
        )
        # End the failed transaction before compensating. A body that raised out of
        # a flush/commit leaves the session in "rollback required" state, where the
        # refund's own statements raise PendingRollbackError and the charge stands.
        try:
            self.db.rollback()
        except Exception:
            logger.error(
                "Rollback of a failed body failed for applicant %s (%s); "
                "the refund will be attempted anyway",
                applicant_id,
                activity_type,
                exc_info=True,
            )
        try:
            refund = self.refund_credits(
                applicant_id,
                cost,
                reason=f"{activity_type} failed after being charged",
                activity_type=activity_type,
                reference_id=spend_id,
                reference_type=RELEASE_REFERENCE_TYPE,
            )
            spend = self.db.get(CreditTransaction, spend_id)
            if spend is not None:
                spend.transaction_metadata = {
                    **(spend.transaction_metadata or {}),
                    RESERVATION_STATE_KEY: RESERVATION_RELEASED,
                    "refund_transaction_id": refund.id,
                }
            commit_credits(
                self.db,
                context=f"charge_for_attempt refund ({activity_type}, applicant={applicant_id})",
            )
            logger.info(
                "Refunded %s credits to applicant %s after %s failure",
                cost,
                applicant_id,
                activity_type,
            )
        except Exception:
            logger.error(
                "CRITICAL: refund failed for applicant %s after %s failure; "
                "the %s-credit charge stands reserved for reconciliation",
                applicant_id,
                activity_type,
                cost,
                exc_info=True,
            )

    def settle_attempt(
        self,
        spend_id: int,
        *,
        applicant_id: int,
        activity_type: str,
    ) -> None:
        """Mark a reserved spend committed in its own commit."""
        spend = self.db.get(CreditTransaction, spend_id)
        if spend is not None:
            spend.transaction_metadata = {
                **(spend.transaction_metadata or {}),
                RESERVATION_STATE_KEY: RESERVATION_COMMITTED,
            }
        commit_credits(
            self.db,
            context=f"charge_for_attempt settlement ({activity_type}, applicant={applicant_id})",
        )

    @contextlib.contextmanager
    def charge_for_attempt(
        self,
        applicant_id: int,
        activity_type: str,
        cost: int,
        *,
        description: str,
        reference_id: int | None = None,
        reference_type: str | None = None,
        idempotency_key: str | None = None,
    ) -> Iterator[CreditTransaction]:
        """Charge *before* the work and refund automatically if the work raises.

        The counterpart to :meth:`charge_for_success` for the check→charge→work
        order. It exists for flows that persist the paid artefact inside the request
        (recommendation refresh is the one today): the rows are written before the
        response, so charging afterwards would deliver paid data for free.

        The spend happens on entry and propagates ``InsufficientCreditsError``
        unchanged. The spend row is stamped ``reservation="reserved"`` so a process
        that dies before either settling or refunding is recoverable by
        ``scripts/reconcile_credit_reservations.py``. On success the row is marked
        ``committed``; on failure (including ``BaseException`` such as a cancelled
        request) it is refunded and marked ``released``, then the exception is
        re-raised, so a caller can never keep an unpaid-for failure.

        Transaction boundary: the spend is committed before the body runs, and the
        settlement marker is committed after it. **The body must not stage writes it
        needs left uncommitted on success** — the settlement commit would include
        them. A failing body is rolled back first: its uncommitted writes are
        discarded, the refund then stages on a clean session and is committed, and
        the original error is re-raised.
        """
        transaction, spend_id = self.reserve_attempt(
            applicant_id=applicant_id,
            activity_type=activity_type,
            cost=cost,
            description=description,
            reference_id=reference_id,
            reference_type=reference_type,
            idempotency_key=idempotency_key,
        )
        try:
            yield transaction
        except BaseException as exc:
            # BaseException, not Exception: on Python 3.11 a cancelled request is
            # ``asyncio.CancelledError`` (a BaseException), and a client disconnect
            # must not silently keep the charge.
            self.release_attempt(
                spend_id,
                applicant_id=applicant_id,
                activity_type=activity_type,
                cost=cost,
                exc=exc,
                reference_id=reference_id,
                reference_type=reference_type,
            )
            raise
        else:
            # Settle the reservation in its own commit, so a crash after a successful
            # run can never look like an orphaned charge to the reconciler.
            self.settle_attempt(
                spend_id,
                applicant_id=applicant_id,
                activity_type=activity_type,
            )

    def add_bonus_credits(
        self, applicant_id: int, amount: int, admin_email: str, reason: str
    ) -> CreditTransaction:
        """
        Admin function to add bonus credits.

        Concurrency-safe: balance/earned counters are incremented with atomic
        UPDATE expressions (no lost updates under concurrent spend/refund).

        Stages only: the caller commits (class docstring), so an adjustment and the
        audit row describing it can share one transaction.
        """
        account = self.get_or_create_account(applicant_id)
        stats = self.db.scalars(
            select(CreditUsageStats).where(CreditUsageStats.account_id == account.id)
        ).first()

        # A signed adjustment: credits added lift lifetime earned/bonus totals,
        # while a deduction counts as spend and must not shrink lifetime earned.
        updates = {
            "current_credits": func.coalesce(CreditAccount.current_credits, 0) + amount,
        }
        if amount >= 0:
            updates["total_earned"] = func.coalesce(CreditAccount.total_earned, 0) + amount
            updates["admin_bonus_credits"] = (
                func.coalesce(CreditAccount.admin_bonus_credits, 0) + amount
            )
        else:
            updates["total_spent"] = func.coalesce(CreditAccount.total_spent, 0) + abs(amount)

        self.db.execute(
            update(CreditAccount)
            .where(CreditAccount.id == account.id)
            .values(updates)
            .execution_options(synchronize_session=False)
        )
        self.db.refresh(account)

        # Admin-added credits should be usable immediately. If daily credit usage cap is the
        # blocker, release equivalent headroom for the same day.
        if amount > 0 and stats:
            used_today = getattr(stats, "credits_used_today", 0)
            stats.credits_used_today = max(0, used_today - amount)

        transaction = CreditTransaction(
            account_id=account.id,
            transaction_type="bonus",
            amount=amount,
            balance_after=getattr(account, "current_credits", 0),
            activity_type="admin_adjustment",
            description=f"Admin bonus by {admin_email}: {reason}",
        )
        self.db.add(transaction)
        self.db.flush()  # Caller commits (class docstring)
        self.db.refresh(transaction)

        return transaction

    def get_account_summary(self, applicant_id: int) -> dict:
        """
        Get complete account summary for dashboard display.

        May stage writes (account/stats creation, a due refill, counter resets);
        like every other method here it does not commit. The caller commits.
        """
        account = self.get_or_create_account(applicant_id)
        self.check_and_refill(account)

        stats = self.db.scalars(
            select(CreditUsageStats).where(CreditUsageStats.account_id == account.id)
        ).first()

        if stats:
            self.reset_daily_stats_if_needed(stats)
            self.reset_weekly_stats_if_needed(stats)

        now = utcnow()
        next_refill = getattr(account, "next_refill_at", now)
        days_until_refill = max(0, (next_refill - now).days)
        hours_until_refill = max(0, ((next_refill - now).seconds // 3600))
        learning_path_config = self.db.scalars(
            select(SystemConfiguration).filter_by(key="learning_path_generation_cost")
        ).first()

        from ..routers.deps import is_demo_plan_switching_enabled
        from .billing_service import (
            is_stripe_checkout_enabled,
            is_stripe_portal_enabled,
            public_credit_pack_options,
        )

        return {
            "current_credits": getattr(account, "current_credits", 0),
            "weekly_limit": getattr(account, "weekly_credit_limit", 60),
            "is_premium": getattr(account, "is_premium", False),
            "next_refill_days": days_until_refill,
            "next_refill_hours": hours_until_refill,
            "next_refill_at": _to_utc_iso(next_refill),
            "daily_reset_at": _to_utc_iso(next_daily_reset_at(now)),
            "usage_today": {
                "credits": getattr(stats, "credits_used_today", 0) if stats else 0,
            },
            "usage_this_week": {
                "credits": getattr(stats, "credits_used_this_week", 0) if stats else 0,
                "full_interviews": getattr(stats, "full_interviews_this_week", 0) if stats else 0,
            },
            "limits": {
                "max_daily_credits": CREDIT_CONFIG["MAX_DAILY_CREDITS_USAGE"],
                "max_full_interviews_weekly": _premium_limit(
                    account, 20, "MAX_FULL_INTERVIEWS_PER_WEEK"
                ),
            },
            "costs": {
                "full_interview": CREDIT_CONFIG["FULL_MOCK_INTERVIEW_COST"],
                "learning_path": (
                    int(learning_path_config.value)
                    if learning_path_config
                    else CREDIT_CONFIG["LEARNING_PATH_GENERATION_COST"]
                ),
                "cover_letter": CREDIT_CONFIG["COVER_LETTER_GENERATION_COST"],
            },
            "checkout_enabled": is_stripe_checkout_enabled(),
            "portal_enabled": is_stripe_portal_enabled(account),
            "demo_switching_enabled": is_demo_plan_switching_enabled(),
            "subscription_status": getattr(account, "subscription_status", None),
            "credit_packs": public_credit_pack_options(),
        }

    def record_transaction(
        self,
        applicant_id: int,
        transaction_type: str,
        amount: int,
        activity_type: str,
        reference_id: int | None = None,
        reference_type: str | None = None,
        description: str | None = None,
    ) -> CreditTransaction:
        """
        Record a credit transaction (after credits already deducted).

        Stages only: the caller commits (class docstring).
        """
        account = self.get_or_create_account(applicant_id)

        transaction = CreditTransaction(
            account_id=account.id,
            transaction_type=transaction_type,
            amount=amount,
            balance_after=getattr(account, "current_credits", 0),
            activity_type=activity_type,
            reference_id=reference_id,
            reference_type=reference_type,
            description=description,
        )
        self.db.add(transaction)

        # Update total spent
        if transaction_type == "spend":
            account.total_spent = getattr(account, "total_spent", 0) + abs(amount)

        self.db.flush()  # Caller commits (class docstring)
        self.db.refresh(transaction)
        return transaction

    def refund_credits(
        self,
        applicant_id: int,
        credits: int,
        reason: str,
        *,
        activity_type: str | None = None,
        reference_id: int | None = None,
        reference_type: str | None = None,
    ) -> CreditTransaction:
        """
        Refund credits to user (e.g., if operation fails).

        Concurrency-safe: the increment is a single atomic UPDATE expression,
        mirroring spend_credits, so concurrent refunds/spends cannot lose
        updates via read-modify-write.

        A refund also reverses the usage counters the refunded spend incremented,
        clamped at zero: the daily and weekly credit counters for every refund, plus
        ``full_interviews_this_week`` when ``activity_type == 'full_interview'``.
        Without that reversal a failed attempt keeps consuming the daily cap and an
        interview slot even though its credits came back. ``charge_for_attempt``
        supplies the activity type; a bare refund still releases the credit counters
        because every spend increments them.

        Stages only: the caller commits (class docstring).
        """
        account = self.get_or_create_account(applicant_id)

        self.db.execute(
            update(CreditAccount)
            .where(CreditAccount.id == account.id)
            .values(
                current_credits=func.coalesce(CreditAccount.current_credits, 0) + credits,
                # Reversing the spend must also unwind `total_spent`, clamped at
                # zero, or `current_credits == total_earned - total_spent` breaks
                # after every compensated failure.
                total_spent=_clamped_subtract(CreditAccount.total_spent, credits),
            )
            .execution_options(synchronize_session=False)
        )
        self.db.refresh(account)

        stats = self.db.scalars(
            select(CreditUsageStats).where(CreditUsageStats.account_id == account.id)
        ).first()
        if stats:
            counter_updates = {
                "credits_used_today": _clamped_subtract(
                    CreditUsageStats.credits_used_today, credits
                ),
                "credits_used_this_week": _clamped_subtract(
                    CreditUsageStats.credits_used_this_week, credits
                ),
            }
            if activity_type == "full_interview":
                counter_updates["full_interviews_this_week"] = _clamped_subtract(
                    CreditUsageStats.full_interviews_this_week, 1
                )
            self.db.execute(
                update(CreditUsageStats)
                .where(CreditUsageStats.id == stats.id)
                .values(counter_updates)
                .execution_options(synchronize_session=False)
            )
            self.db.refresh(stats)

        transaction = CreditTransaction(
            account_id=account.id,
            transaction_type="refund",
            amount=credits,
            balance_after=getattr(account, "current_credits", 0),
            activity_type="refund",
            reference_id=reference_id,
            reference_type=reference_type,
            description=f"Refund: {reason}",
        )
        self.db.add(transaction)
        self.db.flush()  # Caller commits (class docstring)
        self.db.refresh(transaction)

        return transaction
