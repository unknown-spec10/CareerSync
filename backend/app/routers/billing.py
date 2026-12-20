"""Stripe Checkout, Customer Portal, and webhook endpoints."""

from __future__ import annotations

import json
import logging
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy.orm import Session

from ..api_deps import get_db
from ..auth import get_current_user
from ..config import settings
from ..core.billing_service import (
    create_checkout_session,
    create_portal_session,
    process_stripe_event,
    verify_stripe_signature,
)
from ..core.credit_service import CreditService, commit_credits
from ..db import User
from ..db.helpers import latest_applicant_for_user
from ..schemas import BillingCheckoutRequest, BillingSessionResponse
from .deps import rate_limit

logger = logging.getLogger(__name__)

router = APIRouter()


@router.post("/api/billing/checkout-session", response_model=BillingSessionResponse)
def post_billing_checkout_session(
    body: BillingCheckoutRequest,
    request: Request,
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(get_current_user)],
):
    """Create a hosted Stripe Checkout session for Practice Pro or a one-time credit pack."""
    rate_limit(request, max_requests=10, window=300, key=f"billing_checkout:{current_user.id}")

    applicant = latest_applicant_for_user(db, current_user.id)
    if not applicant:
        raise HTTPException(status_code=404, detail="Applicant profile not found")

    account = CreditService(db).get_or_create_account(applicant.id)
    commit_credits(db, context=f"billing checkout account lookup for applicant {applicant.id}")

    return create_checkout_session(
        applicant_id=applicant.id,
        user_id=current_user.id,
        user_email=getattr(current_user, "email", None),
        account=account,
        mode=body.mode,
        pack_id=body.pack_id,
    )


@router.post("/api/billing/portal-session", response_model=BillingSessionResponse)
def post_billing_portal_session(
    request: Request,
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(get_current_user)],
):
    """Create a hosted Stripe Customer Portal session for an existing customer."""
    rate_limit(request, max_requests=10, window=300, key=f"billing_portal:{current_user.id}")

    applicant = latest_applicant_for_user(db, current_user.id)
    if not applicant:
        raise HTTPException(status_code=404, detail="Applicant profile not found")

    account = CreditService(db).get_or_create_account(applicant.id)
    commit_credits(db, context=f"billing portal account lookup for applicant {applicant.id}")

    return create_portal_session(account=account)


@router.post("/api/billing/webhook")
async def post_billing_webhook(
    request: Request,
    db: Annotated[Session, Depends(get_db)],
):
    """Verify Stripe webhook signature and fulfill subscription/pack events idempotently."""
    webhook_secret = (settings.STRIPE_WEBHOOK_SECRET or "").strip()
    if not webhook_secret:
        raise HTTPException(status_code=503, detail="Stripe webhook secret is not configured.")

    payload = await request.body()
    sig_header = request.headers.get("stripe-signature")
    if not verify_stripe_signature(payload, sig_header, webhook_secret):
        raise HTTPException(status_code=400, detail="Invalid Stripe webhook signature.")

    try:
        event = json.loads(payload.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise HTTPException(status_code=400, detail="Invalid JSON webhook payload.") from exc

    if not isinstance(event, dict):
        raise HTTPException(status_code=400, detail="Invalid Stripe event payload.")

    return process_stripe_event(db, event)
