# pyright: reportGeneralTypeIssues=false, reportOptionalMemberAccess=false, reportAttributeAccessIssue=false
"""API routes split out of the former monolithic app module (paths/methods unchanged)."""

import datetime as dt
import logging
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from sqlalchemy import desc, select
from sqlalchemy.orm import Session

from ..api_deps import get_db
from ..auth import (
    get_current_user,
)
from ..config import CREDIT_CONFIG
from ..core.time import utcnow
from ..db import (
    CreditAccount,
    CreditTransaction,
    User,
)
from ..db.helpers import latest_applicant_for_user
from ..schemas import (
    CreditAccountResponse,
    CreditTransactionResponse,
)
from .deps import is_demo_plan_switching_enabled, rate_limit

logger = logging.getLogger(__name__)

router = APIRouter()


# ============================================================
# INTERVIEW SYSTEM v2
# ============================================================
# All interview endpoints are now handled by the interview router
# registered via app.include_router(interview_router_v2) above.
# Routes: /api/interview/start, /api/interview/answer,
#         /api/interview/session/{id}, /api/interview/results/{id},
#         /api/interview/study-plan/{id}, /api/interview/hint/{id},
#         /api/interview/feedback/{id}, /api/interview/abandon/{id},
#         /api/interview/active-session


# ============================================================
# CREDIT SYSTEM ENDPOINTS
# ============================================================


@router.get("/api/credits/balance", response_model=CreditAccountResponse)
def get_credit_balance(
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(get_current_user)],
):
    """
    Get current credit balance and usage statistics.
    """
    from ..core.credit_service import CreditService, commit_credits

    applicant = latest_applicant_for_user(db, current_user.id)
    if not applicant:
        raise HTTPException(status_code=404, detail="Applicant profile not found")

    credit_service = CreditService(db)
    applicant_id_val = getattr(applicant, "id", 0)

    summary = credit_service.get_account_summary(applicant_id_val)
    # The service only stages (account creation, a due refill, counter resets); the
    # route owns the boundary, exactly as the service's old internal commit did.
    commit_credits(db, context=f"credit balance for applicant {applicant_id_val}")
    return summary


@router.get("/api/credits/transactions", response_model=list[CreditTransactionResponse])
def get_credit_transactions(
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(get_current_user)],
    skip: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
):
    """
    Get credit transaction history, newest first.

    ``limit`` is bounded (1–100, default 50) and ``skip`` is non-negative; FastAPI answers
    422 otherwise. The default stays at 50 because ``TransactionHistoryPage`` fetches with no
    parameters and totals the rows it receives — the ceiling is what was missing, not a page
    size. A bare ``limit`` used to reach SQLite as ``LIMIT -1`` ("no limit"), so
    ``?limit=-1`` serialised the entire ledger (5,000 rows / ~889 KB in the C12 fixture).
    """
    applicant = latest_applicant_for_user(db, current_user.id)
    if not applicant:
        raise HTTPException(status_code=404, detail="Applicant profile not found")

    applicant_id_val = getattr(applicant, "id", 0)

    # Get account
    account = db.scalars(
        select(CreditAccount).where(CreditAccount.applicant_id == applicant_id_val)
    ).first()

    if not account:
        return []

    # Get transactions
    transactions = db.scalars(
        select(CreditTransaction)
        .where(CreditTransaction.account_id == account.id)
        .order_by(desc(CreditTransaction.created_at))
        .offset(skip)
        .limit(limit)
    ).all()

    return [
        {
            "id": t.id,
            "transaction_type": getattr(t, "transaction_type", ""),
            "amount": getattr(t, "amount", 0),
            "balance_after": getattr(t, "balance_after", 0),
            "activity_type": getattr(t, "activity_type", None),
            "description": getattr(t, "description", None),
            "created_at": getattr(t, "created_at", utcnow()),
        }
        for t in transactions
    ]


@router.post("/api/credits/upgrade")
def upgrade_to_premium(
    request: Request,
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(get_current_user)],
):
    """
    Upgrade student to premium tier (demo-only self-service flow).
    Sets is_premium to True, increases weekly limit to 300, and tops up current credits to 300
    at most once per weekly refill window.
    """
    if not is_demo_plan_switching_enabled():
        raise HTTPException(
            status_code=403,
            detail="Self-service demo plan switching is disabled.",
        )
    rate_limit(request, max_requests=5, window=300, key=f"user:{current_user.id}")

    from ..core.credit_service import CreditService, commit_credits

    applicant = latest_applicant_for_user(db, current_user.id)
    if not applicant:
        raise HTTPException(status_code=404, detail="Applicant profile not found")

    credit_service = CreditService(db)
    account = credit_service.get_or_create_account(applicant.id)

    if account.is_premium:
        summary = credit_service.get_account_summary(applicant.id)
        commit_credits(db, context=f"credit upgrade summary for applicant {applicant.id}")
        return summary

    # Update fields
    account.is_premium = True
    account.weekly_credit_limit = 300

    # Cap upgrade top-ups to at most once per weekly refill window so downgrade-then-upgrade
    # loops cannot mint unlimited credits.
    refill_window_start = utcnow() - dt.timedelta(days=CREDIT_CONFIG["CREDITS_REFILL_DAYS"])
    recent_upgrade_topup = db.scalars(
        select(CreditTransaction.id)
        .where(
            CreditTransaction.account_id == account.id,
            CreditTransaction.transaction_type == "bonus",
            CreditTransaction.activity_type == "bonus_credits",
            CreditTransaction.amount > 0,
            CreditTransaction.created_at >= refill_window_start,
        )
        .limit(1)
    ).first()

    if not recent_upgrade_topup:
        if account.current_credits < 300:
            added_amount = 300 - account.current_credits
            account.current_credits = 300
            account.total_earned += added_amount

            # Log transaction
            transaction = CreditTransaction(
                account_id=account.id,
                transaction_type="bonus",
                amount=added_amount,
                balance_after=account.current_credits,
                activity_type="bonus_credits",
                description="Upgraded to Pro: Instantly refilled to 300 credits",
            )
            db.add(transaction)
        else:
            # Just log standard upgrade
            transaction = CreditTransaction(
                account_id=account.id,
                transaction_type="bonus",
                amount=0,
                balance_after=account.current_credits,
                activity_type="bonus_credits",
                description="Upgraded to Pro subscription tier",
            )
            db.add(transaction)

    # The upgrade and its ledger row are one unit: the service only staged the
    # account, so the route commits once (logging and re-raising on failure).
    commit_credits(db, context=f"credit upgrade for applicant {applicant.id}")
    db.refresh(account)

    summary = credit_service.get_account_summary(applicant.id)
    commit_credits(db, context=f"credit upgrade summary for applicant {applicant.id}")
    return summary


@router.post("/api/credits/downgrade")
def downgrade_to_free(
    request: Request,
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(get_current_user)],
):
    """
    Downgrade student back to free tier (demo-only self-service flow).
    Resets is_premium to False, sets weekly limit to 60, and caps credits at 60.
    """
    if not is_demo_plan_switching_enabled():
        raise HTTPException(
            status_code=403,
            detail="Self-service demo plan switching is disabled.",
        )
    rate_limit(request, max_requests=5, window=300, key=f"user:{current_user.id}")

    from ..core.credit_service import CreditService, commit_credits

    applicant = latest_applicant_for_user(db, current_user.id)
    if not applicant:
        raise HTTPException(status_code=404, detail="Applicant profile not found")

    credit_service = CreditService(db)
    account = credit_service.get_or_create_account(applicant.id)

    # Update fields
    account.is_premium = False
    account.weekly_credit_limit = 60

    # Cap credits at 60. The removed credits are lifetime spend, not a gift the
    # user keeps: without booking them, admin `credits_spent` under-reports the burn
    # and `current_credits == total_earned - total_spent` stops holding. The cap and
    # the counter update commit as one unit below.
    if account.current_credits > 60:
        lost_amount = account.current_credits - 60
        account.current_credits = 60
        account.total_spent = (getattr(account, "total_spent", 0) or 0) + lost_amount

        # Log transaction. `transaction_type` must be one of the values the column's enum
        # actually declares (spend/refill/bonus/refund) — writing 'charge' only worked on
        # SQLite, where the enum is a plain VARCHAR; a Postgres target would reject it.
        # Spend amounts are stored negative.
        transaction = CreditTransaction(
            account_id=account.id,
            transaction_type="spend",
            amount=-lost_amount,
            balance_after=account.current_credits,
            activity_type="admin_adjustment",
            description="Downgraded to Free: credits above 60 removed",
        )
        db.add(transaction)
    else:
        transaction = CreditTransaction(
            account_id=account.id,
            transaction_type="spend",
            amount=0,
            balance_after=account.current_credits,
            activity_type="admin_adjustment",
            description="Downgraded to Free tier subscription",
        )
        db.add(transaction)

    # The downgrade and its ledger row are one unit: the service only staged the
    # account, so the route commits once (logging and re-raising on failure).
    commit_credits(db, context=f"credit downgrade for applicant {applicant.id}")
    db.refresh(account)

    summary = credit_service.get_account_summary(applicant.id)
    commit_credits(db, context=f"credit downgrade summary for applicant {applicant.id}")
    return summary
