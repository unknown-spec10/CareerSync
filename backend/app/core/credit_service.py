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
from typing import Iterator, Tuple, Optional, Dict
from sqlalchemy.orm import Session
from sqlalchemy import func

from ..config import CREDIT_CONFIG
from ..db import CreditAccount, CreditTransaction, CreditUsageStats, SystemConfiguration

logger = logging.getLogger(__name__)


class InsufficientCreditsError(Exception):
    """Raised when an atomic spend finds the balance too low.

    This is raised AFTER a conditional row-level update matched zero rows,
    which means another concurrent request already consumed the balance
    (TOCTOU protection) or the balance was genuinely insufficient.
    """
    def __init__(self, applicant_id: int, cost: int, current_credits: int):
        self.applicant_id = applicant_id
        self.cost = cost
        self.current_credits = current_credits
        super().__init__(
            f"Insufficient credits for applicant {applicant_id}: "
            f"need {cost}, have {current_credits}"
        )


def _premium_limit(account, premium_value: int, config_key: str) -> int:
    """Return the premium cap when the account is premium, else the configured default.

    Dedupe of eight identical ``X if is_premium else CREDIT_CONFIG[...]`` ternaries
    previously repeated in ``check_eligibility`` and ``get_account_summary``.
    """
    return premium_value if getattr(account, 'is_premium', False) else CREDIT_CONFIG[config_key]


class CreditService:
    """
    Service for managing interview credits and usage quotas.
    """
    
    def __init__(self, db: Session):
        self.db = db
    
    def get_or_create_account(self, applicant_id: int) -> CreditAccount:
        """
        Get credit account for applicant, create if doesn't exist.
        """
        account = self.db.query(CreditAccount).filter(
            CreditAccount.applicant_id == applicant_id
        ).first()
        
        if not account:
            # Calculate next refill date (7 days from now)
            next_refill = datetime.datetime.utcnow() + datetime.timedelta(days=CREDIT_CONFIG['CREDITS_REFILL_DAYS'])
            
            account = CreditAccount(
                applicant_id=applicant_id,
                current_credits=CREDIT_CONFIG['DEFAULT_WEEKLY_CREDITS'],
                total_earned=CREDIT_CONFIG['DEFAULT_WEEKLY_CREDITS'],
                next_refill_at=next_refill,
                weekly_credit_limit=CREDIT_CONFIG['DEFAULT_WEEKLY_CREDITS']
            )
            self.db.add(account)
            self.db.flush()  # Populate account.id
            
            # Create usage stats
            stats = CreditUsageStats(account_id=account.id)
            self.db.add(stats)
            
            self.db.commit()
            self.db.refresh(account)
        
        return account
    
    def check_and_refill(self, account: CreditAccount) -> bool:
        """
        Check if refill is due and apply it.
        Returns True if refilled.
        """
        now = datetime.datetime.utcnow()
        
        # Compare dates - handle SQLAlchemy column safely
        next_refill = getattr(account, 'next_refill_at', None)
        if next_refill and now >= next_refill:
            # Apply refill. The ledger must record what was *applied*, not the nominal
            # allowance: the balance is capped at two weeks, so a refill at the cap applies
            # 0 credits. Logging the nominal 60 made every reconciliation of
            # `total_earned` against `sum(credit_transactions.amount)` wrong.
            refill_amount = account.weekly_credit_limit
            before = getattr(account, 'current_credits', 0) or 0
            after = min(before + refill_amount, account.weekly_credit_limit * 2)
            applied = after - before

            account.current_credits = after
            account.total_earned = (getattr(account, 'total_earned', 0) or 0) + applied
            account.last_refill_at = now
            account.next_refill_at = now + datetime.timedelta(days=CREDIT_CONFIG['CREDITS_REFILL_DAYS'])

            # Only write a ledger row when credits actually moved.
            if applied > 0:
                transaction = CreditTransaction(
                    account_id=account.id,
                    transaction_type='refill',
                    amount=applied,
                    balance_after=account.current_credits,
                    activity_type='weekly_refill',
                    description=f"Weekly refill of {applied} credits"
                )
                self.db.add(transaction)
            self.db.commit()
            
            return True
        
        return False
    
    def reset_daily_stats_if_needed(self, stats: CreditUsageStats) -> None:
        """Reset daily counters if it's a new day."""
        now = datetime.datetime.utcnow()
        last_reset = getattr(stats, 'last_daily_reset', None) or now
        
        # Check if last reset was yesterday or earlier
        if last_reset.date() < now.date():
            stats.credits_used_today = 0
            stats.micro_sessions_today = 0
            stats.coding_questions_today = 0
            stats.last_daily_reset = now
            self.db.commit()
    
    def reset_weekly_stats_if_needed(self, stats: CreditUsageStats) -> None:
        """Reset weekly counters if 7 days have passed."""
        now = datetime.datetime.utcnow()
        last_reset = getattr(stats, 'last_weekly_reset', None) or now
        
        days_diff = (now - last_reset).days
        if days_diff >= 7:
            stats.credits_used_this_week = 0
            stats.full_interviews_this_week = 0
            stats.project_ideas_this_week = 0
            stats.last_weekly_reset = now
            self.db.commit()
    
    def check_eligibility(
        self, 
        applicant_id: int, 
        activity_type: str,
        custom_cost: Optional[int] = None
    ) -> Tuple[bool, str, Dict]:
        """
        Check if user can perform activity based on credits and rate limits.
        
        Returns:
            (can_proceed: bool, message: str, context: dict)
        """
        account = self.get_or_create_account(applicant_id)
        
        # Check for refill
        self.check_and_refill(account)
        
        # Get usage stats
        stats = self.db.query(CreditUsageStats).filter(
            CreditUsageStats.account_id == account.id
        ).first()
        
        if not stats:
            stats = CreditUsageStats(account_id=account.id)
            self.db.add(stats)
            self.db.commit()
            self.db.refresh(stats)
        
        # Reset counters if needed
        self.reset_daily_stats_if_needed(stats)
        self.reset_weekly_stats_if_needed(stats)
        
        # Determine cost and limits
        if activity_type == 'full_interview':
            cost = custom_cost if custom_cost is not None else CREDIT_CONFIG['FULL_MOCK_INTERVIEW_COST']
            weekly_limit = _premium_limit(account, 20, 'MAX_FULL_INTERVIEWS_PER_WEEK')
            current_count = stats.full_interviews_this_week
            limit_name = "full interviews this week"
            
            if current_count >= weekly_limit:
                return False, f"Weekly limit reached ({weekly_limit} {limit_name})", {
                    'credits': getattr(account, 'current_credits', 0),
                    'limit_reached': True
                }
        elif activity_type == 'learning_path_generation':
            config_cost = self.db.query(SystemConfiguration).filter_by(key="learning_path_generation_cost").first()
            cost = int(config_cost.value) if config_cost else CREDIT_CONFIG.get('LEARNING_PATH_GENERATION_COST', 10)
        elif activity_type == 'recommendation_refresh':
            cost = custom_cost if custom_cost is not None else CREDIT_CONFIG.get('RECOMMENDATION_REFRESH_COST', 5)
        else:
            cost = 1  # Default
        
        # Check credit balance
        current_credits = getattr(account, 'current_credits', 0)
        if current_credits < cost:
            next_refill = getattr(account, 'next_refill_at', datetime.datetime.utcnow())
            days_until_refill = (next_refill - datetime.datetime.utcnow()).days
            return False, f"Insufficient credits. Need {cost}, have {current_credits}. Refill in {days_until_refill} days.", {
                'credits': current_credits,
                'cost': cost,
                'next_refill_days': days_until_refill
            }
        
        # Check daily usage limit
        credits_today = getattr(stats, 'credits_used_today', 0)
        max_daily_credits = int(CREDIT_CONFIG.get('MAX_DAILY_CREDITS_USAGE', 0) or 0)
        if max_daily_credits > 0 and credits_today + cost > max_daily_credits:
            remaining_today = max(0, max_daily_credits - credits_today)
            return False, (
                f"Daily usage limit reached ({credits_today}/{max_daily_credits} credits used today). "
                f"Remaining today: {remaining_today}"
            ), {
                'credits': current_credits,
                'daily_limit_reached': True,
                'credits_used_today': credits_today,
                'remaining_today': remaining_today,
            }
        
        # All checks passed
        context = {
            'credits': account.current_credits,
            'cost': cost,
            'balance_after': account.current_credits - cost,
            'next_refill_days': (account.next_refill_at - datetime.datetime.utcnow()).days
        }
        
        return True, "Eligible", context
    
    def spend_credits(
        self,
        applicant_id: int,
        activity_type: str,
        cost: int,
        reference_id: Optional[int] = None,
        reference_type: Optional[str] = None,
        description: Optional[str] = None
    ) -> CreditTransaction:
        """
        Atomically deduct credits and log a transaction.

        Concurrency-safe: the balance is decremented with a single conditional
        UPDATE that only matches when the row still holds >= cost credits, so
        two concurrent requests can never both spend the same balance.
        Raises InsufficientCreditsError when the deduction is not possible.
        """
        account = self.get_or_create_account(applicant_id)
        stats = self.db.query(CreditUsageStats).filter(
            CreditUsageStats.account_id == account.id
        ).first()

        # Atomic conditional decrement (row-locked by the DB until commit).
        updated = self.db.query(CreditAccount).filter(
            CreditAccount.id == account.id,
            CreditAccount.current_credits >= cost,
        ).update(
            {
                "current_credits": CreditAccount.current_credits - cost,
                "total_spent": func.coalesce(CreditAccount.total_spent, 0) + cost,
            },
            synchronize_session=False,
        )
        if not updated:
            self.db.rollback()
            current = self.db.query(CreditAccount.current_credits).filter(
                CreditAccount.id == account.id
            ).scalar() or 0
            raise InsufficientCreditsError(applicant_id, cost, current)

        # Re-read the authoritative post-update values.
        self.db.refresh(account)

        # Update usage stats
        if stats:
            stats.credits_used_today = getattr(stats, 'credits_used_today', 0) + cost
            stats.credits_used_this_week = getattr(stats, 'credits_used_this_week', 0) + cost

            if activity_type == 'full_interview':
                stats.full_interviews_this_week = getattr(stats, 'full_interviews_this_week', 0) + 1
                stats.last_full_interview_at = datetime.datetime.utcnow()

        # Log transaction
        transaction = CreditTransaction(
            account_id=account.id,
            transaction_type='spend',
            amount=-cost,
            balance_after=getattr(account, 'current_credits', 0),
            activity_type=activity_type,
            reference_id=reference_id,
            reference_type=reference_type,
            description=description or f"Spent {cost} credits on {activity_type}"
        )
        self.db.add(transaction)
        self.db.commit()
        self.db.refresh(transaction)

        return transaction

    def charge_for_success(
        self,
        applicant_id: int,
        activity_type: str,
        cost: int,
        *,
        description: Optional[str] = None,
        reference_id: Optional[int] = None,
        reference_type: Optional[str] = None,
    ) -> None:
        """Spend credits for work that has already succeeded, or report and re-raise.

        One owner for the spend leg of the check→spend→refund invariant shared by
        every caller that persists an artefact before charging it. Any failure is
        logged with its traceback and re-raised, so the caller can undo its work and
        answer honestly rather than deliver unpaid work.
        """
        try:
            self.spend_credits(
                applicant_id=applicant_id,
                activity_type=activity_type,
                cost=cost,
                reference_id=reference_id,
                reference_type=reference_type,
                description=description,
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

    @contextlib.contextmanager
    def charge_for_attempt(
        self,
        applicant_id: int,
        activity_type: str,
        cost: int,
        *,
        description: str,
        reference_id: Optional[int] = None,
        reference_type: Optional[str] = None,
    ) -> Iterator[CreditTransaction]:
        """Charge *before* the work and refund automatically if the work raises.

        The counterpart to :meth:`charge_for_success` for the check→charge→work
        order. It exists for flows that persist the paid artefact inside the request
        (recommendation refresh is the one today): the rows are written before the
        response, so charging afterwards would deliver paid data for free.

        The spend happens on entry and propagates ``InsufficientCreditsError``
        unchanged. If the body raises, the charge is refunded through
        :meth:`refund_credits` and the original exception is re-raised, so a caller
        can never keep an unpaid-for failure.
        """
        transaction = self.spend_credits(
            applicant_id=applicant_id,
            activity_type=activity_type,
            cost=cost,
            reference_id=reference_id,
            reference_type=reference_type,
            description=description,
        )
        try:
            yield transaction
        except Exception as exc:
            logger.error(
                "Work failed after charging applicant %s (%s, cost=%s, reference=%s/%s); "
                "refunding: %s",
                applicant_id,
                activity_type,
                cost,
                reference_type,
                reference_id,
                exc,
                exc_info=True,
            )
            try:
                self.refund_credits(
                    applicant_id,
                    cost,
                    reason=f"{activity_type} failed after being charged",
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
                    "the %s-credit charge stands",
                    applicant_id,
                    activity_type,
                    cost,
                    exc_info=True,
                )
            raise

    def add_bonus_credits(
        self,
        applicant_id: int,
        amount: int,
        admin_email: str,
        reason: str
    ) -> CreditTransaction:
        """
        Admin function to add bonus credits.

        Concurrency-safe: balance/earned counters are incremented with atomic
        UPDATE expressions (no lost updates under concurrent spend/refund).
        """
        account = self.get_or_create_account(applicant_id)
        stats = self.db.query(CreditUsageStats).filter(
            CreditUsageStats.account_id == account.id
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
            updates["total_spent"] = (
                func.coalesce(CreditAccount.total_spent, 0) + abs(amount)
            )

        self.db.query(CreditAccount).filter(
            CreditAccount.id == account.id
        ).update(updates, synchronize_session=False)
        self.db.refresh(account)

        # Admin-added credits should be usable immediately. If daily credit usage cap is the
        # blocker, release equivalent headroom for the same day.
        if amount > 0 and stats:
            used_today = getattr(stats, 'credits_used_today', 0)
            stats.credits_used_today = max(0, used_today - amount)

        transaction = CreditTransaction(
            account_id=account.id,
            transaction_type='bonus',
            amount=amount,
            balance_after=getattr(account, 'current_credits', 0),
            activity_type='admin_adjustment',
            description=f"Admin bonus by {admin_email}: {reason}"
        )
        self.db.add(transaction)
        self.db.commit()
        self.db.refresh(transaction)

        return transaction
    
    def get_account_summary(self, applicant_id: int) -> Dict:
        """
        Get complete account summary for dashboard display.
        """
        account = self.get_or_create_account(applicant_id)
        self.check_and_refill(account)
        
        stats = self.db.query(CreditUsageStats).filter(
            CreditUsageStats.account_id == account.id
        ).first()
        
        if stats:
            self.reset_daily_stats_if_needed(stats)
            self.reset_weekly_stats_if_needed(stats)
        
        now = datetime.datetime.utcnow()
        next_refill = getattr(account, 'next_refill_at', now)
        days_until_refill = max(0, (next_refill - now).days)
        hours_until_refill = max(0, ((next_refill - now).seconds // 3600))
        
        return {
            'current_credits': getattr(account, 'current_credits', 0),
            'weekly_limit': getattr(account, 'weekly_credit_limit', 60),
            'is_premium': getattr(account, 'is_premium', False),
            'next_refill_days': days_until_refill,
            'next_refill_hours': hours_until_refill,
            'next_refill_at': next_refill.isoformat(),
            'usage_today': {
                'credits': getattr(stats, 'credits_used_today', 0) if stats else 0,
            },
            'usage_this_week': {
                'credits': getattr(stats, 'credits_used_this_week', 0) if stats else 0,
                'full_interviews': getattr(stats, 'full_interviews_this_week', 0) if stats else 0,
            },
            'limits': {
                'max_daily_credits': CREDIT_CONFIG['MAX_DAILY_CREDITS_USAGE'],
                'max_full_interviews_weekly': _premium_limit(account, 20, 'MAX_FULL_INTERVIEWS_PER_WEEK'),
            },
            'costs': {
                'full_interview': CREDIT_CONFIG['FULL_MOCK_INTERVIEW_COST'],
                'learning_path': (
                    int(self.db.query(SystemConfiguration).filter_by(key="learning_path_generation_cost").first().value)
                    if self.db.query(SystemConfiguration).filter_by(key="learning_path_generation_cost").first()
                    else CREDIT_CONFIG['LEARNING_PATH_GENERATION_COST']
                ),
            }
        }
    
    def record_transaction(
        self,
        applicant_id: int,
        transaction_type: str,
        amount: int,
        activity_type: str,
        reference_id: Optional[int] = None,
        reference_type: Optional[str] = None,
        description: Optional[str] = None
    ) -> CreditTransaction:
        """
        Record a credit transaction (after credits already deducted).
        """
        account = self.get_or_create_account(applicant_id)
        
        transaction = CreditTransaction(
            account_id=account.id,
            transaction_type=transaction_type,
            amount=amount,
            balance_after=getattr(account, 'current_credits', 0),
            activity_type=activity_type,
            reference_id=reference_id,
            reference_type=reference_type,
            description=description
        )
        self.db.add(transaction)
        
        # Update total spent
        if transaction_type == 'spend':
            account.total_spent = getattr(account, 'total_spent', 0) + abs(amount)
        
        self.db.commit()
        self.db.refresh(transaction)
        return transaction
    
    def refund_credits(
        self,
        applicant_id: int,
        credits: int,
        reason: str
    ) -> CreditTransaction:
        """
        Refund credits to user (e.g., if operation fails).

        Concurrency-safe: the increment is a single atomic UPDATE expression,
        mirroring spend_credits, so concurrent refunds/spends cannot lose
        updates via read-modify-write.
        """
        account = self.get_or_create_account(applicant_id)

        self.db.query(CreditAccount).filter(
            CreditAccount.id == account.id
        ).update(
            {"current_credits": func.coalesce(CreditAccount.current_credits, 0) + credits},
            synchronize_session=False,
        )
        self.db.refresh(account)

        transaction = CreditTransaction(
            account_id=account.id,
            transaction_type='refund',
            amount=credits,
            balance_after=getattr(account, 'current_credits', 0),
            activity_type='refund',
            description=f"Refund: {reason}"
        )
        self.db.add(transaction)
        self.db.commit()
        self.db.refresh(transaction)

        return transaction
