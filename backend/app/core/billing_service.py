"""Stripe Checkout, Customer Portal, and idempotent webhook fulfillment.

Uses ``httpx`` directly against the Stripe REST API and stdlib ``hmac``/``hashlib``
for webhook signature verification so no extra third-party SDK is required.
CareerSync never collects or stores raw payment card data; all payment details
remain hosted on Stripe Checkout and Stripe Customer Portal.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import logging
import time
from typing import Any

import httpx
from fastapi import HTTPException
from sqlalchemy import func, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ..config import settings
from ..db import CreditAccount, CreditTransaction
from .credit_service import CreditService, commit_credits

logger = logging.getLogger(__name__)

STRIPE_API_BASE_URL = "https://api.stripe.com/v1"
STRIPE_PRO_WEEKLY_LIMIT = 300
STRIPE_FREE_WEEKLY_LIMIT = 60
STRIPE_REQUEST_TIMEOUT_SECONDS = 20.0
DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300


def parse_credit_packs(raw: str | None = None) -> list[dict[str, Any]]:
    """Parse configured one-time credit packs from ``STRIPE_CREDIT_PACKS``.

    Accepts either a JSON object keyed by pack id:
        ``{"pack_50": {"price_id": "price_...", "credits": 50, "label": "50 Credits", "price_display": "$5"}}``
    or a JSON array of pack objects containing ``id``, ``price_id``, ``credits``, ``label``.
    Invalid entries are skipped with a warning so misconfigured env vars never crash reads.
    """
    source = settings.STRIPE_CREDIT_PACKS if raw is None else raw
    if not source or not source.strip():
        return []

    try:
        parsed = json.loads(source)
    except json.JSONDecodeError:
        logger.warning("Invalid JSON in STRIPE_CREDIT_PACKS; ignoring configured credit packs")
        return []

    entries: list[tuple[str, Any]] = []
    if isinstance(parsed, dict):
        entries = [(str(pack_id).strip(), cfg) for pack_id, cfg in parsed.items()]
    elif isinstance(parsed, list):
        for item in parsed:
            if isinstance(item, dict) and item.get("id"):
                entries.append((str(item["id"]).strip(), item))
    else:
        return []

    packs: list[dict[str, Any]] = []
    for pack_id, cfg in entries:
        if not pack_id or not isinstance(cfg, dict):
            continue
        price_id = str(cfg.get("price_id") or "").strip()
        try:
            credits = int(cfg.get("credits", 0))
        except (TypeError, ValueError):
            continue
        if not price_id or credits <= 0:
            continue
        label = str(cfg.get("label") or f"{credits} Credit Pack").strip()
        price_display = cfg.get("price_display")
        packs.append(
            {
                "id": pack_id,
                "price_id": price_id,
                "credits": credits,
                "label": label,
                "price_display": str(price_display).strip() if price_display else None,
            }
        )
    return packs


def public_credit_pack_options() -> list[dict[str, Any]]:
    """Return frontend-safe credit pack options (without internal Stripe price IDs)."""
    return [
        {
            "id": p["id"],
            "label": p["label"],
            "credits": p["credits"],
            "price_display": p["price_display"],
        }
        for p in parse_credit_packs()
    ]


def is_stripe_checkout_enabled() -> bool:
    """True when Stripe secret key and at least one purchasable price are configured."""
    if not (settings.STRIPE_SECRET_KEY or "").strip():
        return False
    return bool((settings.STRIPE_PRO_PRICE_ID or "").strip() or parse_credit_packs())


def is_stripe_portal_enabled(account: CreditAccount | None) -> bool:
    """True when Stripe is configured and the account has a linked Stripe customer."""
    if not (settings.STRIPE_SECRET_KEY or "").strip():
        return False
    return bool(account and getattr(account, "stripe_customer_id", None))


def _stripe_post(endpoint: str, form_data: dict[str, str]) -> dict[str, Any]:
    secret_key = (settings.STRIPE_SECRET_KEY or "").strip()
    if not secret_key:
        raise HTTPException(status_code=503, detail="Stripe billing is not configured.")

    url = f"{STRIPE_API_BASE_URL}/{endpoint.lstrip('/')}"
    try:
        response = httpx.post(
            url,
            data=form_data,
            headers={"Authorization": f"Bearer {secret_key}"},
            timeout=STRIPE_REQUEST_TIMEOUT_SECONDS,
        )
    except httpx.HTTPError as exc:
        logger.error("Stripe API request failed for %s: %s", endpoint, exc)
        raise HTTPException(
            status_code=502, detail="Unable to reach Stripe billing service."
        ) from exc

    if response.status_code >= 400:
        detail = "Stripe billing request failed."
        try:
            err_body = response.json()
            err_msg = err_body.get("error", {}).get("message")
            if err_msg:
                detail = f"Stripe error: {err_msg}"
        except ValueError:
            pass
        logger.warning("Stripe API returned %s for %s: %s", response.status_code, endpoint, detail)
        raise HTTPException(status_code=502, detail=detail)

    try:
        return response.json()
    except ValueError as exc:
        raise HTTPException(
            status_code=502, detail="Unexpected response from Stripe billing service."
        ) from exc


def create_checkout_session(
    *,
    applicant_id: int,
    user_id: int,
    user_email: str | None,
    account: CreditAccount,
    mode: str,
    pack_id: str | None = None,
) -> dict[str, str]:
    """Create a hosted Stripe Checkout session for Practice Pro or a one-time credit pack."""
    if not (settings.STRIPE_SECRET_KEY or "").strip():
        raise HTTPException(status_code=503, detail="Stripe checkout is not configured.")

    frontend_base = (settings.FRONTEND_URL or "http://localhost:5173").rstrip("/")
    success_url = (
        f"{frontend_base}/dashboard/upgrade?checkout=success&session_id={{CHECKOUT_SESSION_ID}}"
    )
    cancel_url = f"{frontend_base}/dashboard/upgrade?checkout=canceled"

    form_data: dict[str, str] = {
        "success_url": success_url,
        "cancel_url": cancel_url,
        "client_reference_id": str(applicant_id),
        "line_items[0][quantity]": "1",
        "metadata[applicant_id]": str(applicant_id),
        "metadata[user_id]": str(user_id),
    }

    if account.stripe_customer_id:
        form_data["customer"] = account.stripe_customer_id
    elif user_email:
        form_data["customer_email"] = user_email

    if pack_id or mode == "payment":
        packs_by_id = {p["id"]: p for p in parse_credit_packs()}
        if not pack_id or pack_id not in packs_by_id:
            raise HTTPException(status_code=400, detail="Invalid or unconfigured credit pack.")
        pack = packs_by_id[pack_id]
        form_data["mode"] = "payment"
        form_data["line_items[0][price]"] = pack["price_id"]
        form_data["metadata[purchase_type]"] = "credit_pack"
        form_data["metadata[pack_id]"] = pack["id"]
        form_data["metadata[credits]"] = str(pack["credits"])
        form_data["metadata[pack_label]"] = pack["label"]
    else:
        pro_price_id = (settings.STRIPE_PRO_PRICE_ID or "").strip()
        if not pro_price_id:
            raise HTTPException(status_code=503, detail="Practice Pro checkout is not configured.")
        form_data["mode"] = "subscription"
        form_data["line_items[0][price]"] = pro_price_id
        form_data["metadata[purchase_type]"] = "pro_subscription"
        form_data["subscription_data[metadata][applicant_id]"] = str(applicant_id)
        form_data["subscription_data[metadata][user_id]"] = str(user_id)

    payload = _stripe_post("checkout/sessions", form_data)
    url = payload.get("url")
    session_id = payload.get("id")
    if not url or not session_id:
        raise HTTPException(status_code=502, detail="Stripe did not return a checkout session URL.")
    return {"url": str(url), "session_id": str(session_id)}


def create_portal_session(*, account: CreditAccount) -> dict[str, str]:
    """Create a hosted Stripe Customer Portal session for an existing customer."""
    if not (settings.STRIPE_SECRET_KEY or "").strip():
        raise HTTPException(status_code=503, detail="Stripe billing portal is not configured.")
    if not account.stripe_customer_id:
        raise HTTPException(
            status_code=400,
            detail="No Stripe billing profile is linked to this account yet.",
        )

    frontend_base = (settings.FRONTEND_URL or "http://localhost:5173").rstrip("/")
    payload = _stripe_post(
        "billing_portal/sessions",
        {
            "customer": account.stripe_customer_id,
            "return_url": f"{frontend_base}/dashboard/upgrade",
        },
    )
    url = payload.get("url")
    session_id = payload.get("id")
    if not url or not session_id:
        raise HTTPException(status_code=502, detail="Stripe did not return a portal session URL.")
    return {"url": str(url), "session_id": str(session_id)}


def verify_stripe_signature(
    payload: bytes,
    sig_header: str | None,
    webhook_secret: str,
    *,
    tolerance_seconds: int = DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
    now_ts: int | None = None,
) -> bool:
    """Verify a ``Stripe-Signature`` header using HMAC-SHA256 and timestamp tolerance."""
    if not sig_header or not webhook_secret:
        return False

    timestamp: int | None = None
    signatures: list[str] = []
    for part in sig_header.split(","):
        key, sep, value = part.strip().partition("=")
        if not sep:
            continue
        if key == "t":
            try:
                timestamp = int(value)
            except ValueError:
                return False
        elif key == "v1" and value:
            signatures.append(value)

    if timestamp is None or not signatures:
        return False

    current = int(time.time()) if now_ts is None else now_ts
    if tolerance_seconds > 0 and abs(current - timestamp) > tolerance_seconds:
        return False

    signed_payload = f"{timestamp}.".encode("utf-8") + payload
    expected = hmac.new(
        webhook_secret.encode("utf-8"),
        signed_payload,
        hashlib.sha256,
    ).hexdigest()
    return any(hmac.compare_digest(expected, candidate) for candidate in signatures)


def _find_account_for_stripe_object(
    db: Session,
    obj: dict[str, Any],
) -> CreditAccount | None:
    """Resolve a CreditAccount from Stripe metadata, client_reference_id, subscription, or customer."""
    metadata = obj.get("metadata") if isinstance(obj.get("metadata"), dict) else {}
    sub_details = (
        obj.get("subscription_details") if isinstance(obj.get("subscription_details"), dict) else {}
    )
    sub_meta = sub_details.get("metadata") if isinstance(sub_details.get("metadata"), dict) else {}

    raw_applicant_id = (
        metadata.get("applicant_id")
        or sub_meta.get("applicant_id")
        or obj.get("client_reference_id")
    )
    if raw_applicant_id is not None:
        try:
            applicant_id = int(str(raw_applicant_id).strip())
            return CreditService(db).get_or_create_account(applicant_id)
        except (TypeError, ValueError):
            pass

    subscription_id = obj.get("subscription") or (
        obj.get("id") if str(obj.get("id") or "").startswith("sub_") else None
    )
    if subscription_id:
        account = db.scalars(
            select(CreditAccount).where(
                CreditAccount.stripe_subscription_id == str(subscription_id)
            )
        ).first()
        if account:
            return account

    customer_id = obj.get("customer")
    if customer_id:
        return db.scalars(
            select(CreditAccount).where(CreditAccount.stripe_customer_id == str(customer_id))
        ).first()

    return None


def _event_already_processed(db: Session, account_id: int, idempotency_key: str) -> bool:
    existing = db.scalars(
        select(CreditTransaction.id)
        .where(
            CreditTransaction.account_id == account_id,
            CreditTransaction.idempotency_key == idempotency_key,
        )
        .limit(1)
    ).first()
    return existing is not None


def _extract_receipt_url(obj: dict[str, Any]) -> str | None:
    for key in ("receipt_url", "hosted_invoice_url", "invoice_pdf", "invoice_url"):
        val = obj.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    return None


def _credit_account_atomically(db: Session, account: CreditAccount, delta: int) -> None:
    if delta <= 0:
        return
    db.execute(
        update(CreditAccount)
        .where(CreditAccount.id == account.id)
        .values(
            current_credits=func.coalesce(CreditAccount.current_credits, 0) + delta,
            total_earned=func.coalesce(CreditAccount.total_earned, 0) + delta,
        )
        .execution_options(synchronize_session=False)
    )
    db.refresh(account)


def process_stripe_event(db: Session, event: dict[str, Any]) -> dict[str, Any]:
    """Process a verified Stripe webhook event idempotently.

    Supported events:
    - ``checkout.session.completed`` (Practice Pro subscription or one-time credit pack)
    - ``invoice.paid`` (subscription billing/renewal with hosted receipt URL)
    - ``customer.subscription.deleted`` (downgrades ``is_premium`` back to Free)
    """
    event_id = str(event.get("id") or "").strip()
    event_type = str(event.get("type") or "").strip()
    data = event.get("data") if isinstance(event.get("data"), dict) else {}
    obj = data.get("object") if isinstance(data.get("object"), dict) else {}

    if not event_id or not event_type:
        raise HTTPException(status_code=400, detail="Malformed Stripe event payload.")

    if event_type not in {
        "checkout.session.completed",
        "invoice.paid",
        "customer.subscription.deleted",
    }:
        return {"received": True, "handled": False, "event_type": event_type}

    account = _find_account_for_stripe_object(db, obj)
    if not account:
        logger.warning(
            "Stripe event %s (%s) could not be matched to a CreditAccount",
            event_id,
            event_type,
        )
        return {"received": True, "handled": False, "reason": "account_not_found"}

    idempotency_key = f"stripe:event:{event_id}"
    if _event_already_processed(db, account.id, idempotency_key):
        return {"received": True, "handled": True, "duplicate": True}

    receipt_url = _extract_receipt_url(obj)
    customer_id = obj.get("customer")
    if isinstance(customer_id, str) and customer_id.strip():
        account.stripe_customer_id = customer_id.strip()

    try:
        if event_type == "checkout.session.completed":
            return _handle_checkout_completed(
                db=db,
                account=account,
                obj=obj,
                event_id=event_id,
                idempotency_key=idempotency_key,
                receipt_url=receipt_url,
            )
        if event_type == "invoice.paid":
            return _handle_invoice_paid(
                db=db,
                account=account,
                obj=obj,
                event_id=event_id,
                idempotency_key=idempotency_key,
                receipt_url=receipt_url,
            )
        return _handle_subscription_deleted(
            db=db,
            account=account,
            obj=obj,
            event_id=event_id,
            idempotency_key=idempotency_key,
        )
    except IntegrityError:
        db.rollback()
        return {"received": True, "handled": True, "duplicate": True}


def _handle_checkout_completed(
    *,
    db: Session,
    account: CreditAccount,
    obj: dict[str, Any],
    event_id: str,
    idempotency_key: str,
    receipt_url: str | None,
) -> dict[str, Any]:
    metadata = obj.get("metadata") if isinstance(obj.get("metadata"), dict) else {}
    mode = str(obj.get("mode") or "").strip()
    purchase_type = str(metadata.get("purchase_type") or "").strip()
    session_id = str(obj.get("id") or "").strip()

    tx_meta: dict[str, Any] = {
        "stripe_event_id": event_id,
        "stripe_session_id": session_id,
    }
    if receipt_url:
        tx_meta["receipt_url"] = receipt_url

    if mode == "payment" or purchase_type == "credit_pack":
        pack_id = str(metadata.get("pack_id") or "").strip()
        credits_to_add = 0
        pack_label = str(metadata.get("pack_label") or "").strip()
        packs_by_id = {p["id"]: p for p in parse_credit_packs()}
        if pack_id and pack_id in packs_by_id:
            credits_to_add = packs_by_id[pack_id]["credits"]
            pack_label = pack_label or packs_by_id[pack_id]["label"]
        else:
            try:
                credits_to_add = int(metadata.get("credits", 0))
            except (TypeError, ValueError):
                credits_to_add = 0

        if credits_to_add <= 0:
            logger.warning("Stripe credit pack event %s had non-positive credit amount", event_id)
            return {"received": True, "handled": False, "reason": "invalid_credit_amount"}

        _credit_account_atomically(db, account, credits_to_add)
        tx_meta["purchase_type"] = "credit_pack"
        if pack_id:
            tx_meta["pack_id"] = pack_id

        label_suffix = f" ({pack_label})" if pack_label else ""
        db.add(
            CreditTransaction(
                account_id=account.id,
                transaction_type="bonus",
                amount=credits_to_add,
                balance_after=account.current_credits,
                activity_type="bonus_credits",
                reference_type="stripe_checkout",
                idempotency_key=idempotency_key,
                description=f"Purchased {credits_to_add} credits{label_suffix}",
                transaction_metadata=tx_meta,
            )
        )
        commit_credits(db, context=f"stripe credit pack fulfillment {event_id}")
        return {"received": True, "handled": True, "credits_added": credits_to_add}

    # Subscription checkout: activate Practice Pro and top up to 300 credits if needed.
    subscription_id = obj.get("subscription")
    if isinstance(subscription_id, str) and subscription_id.strip():
        account.stripe_subscription_id = subscription_id.strip()
    account.is_premium = True
    account.weekly_credit_limit = STRIPE_PRO_WEEKLY_LIMIT
    account.subscription_status = "active"
    db.flush()

    added_amount = max(0, STRIPE_PRO_WEEKLY_LIMIT - int(account.current_credits or 0))
    if added_amount > 0:
        _credit_account_atomically(db, account, added_amount)

    tx_meta["purchase_type"] = "pro_subscription"
    description = (
        f"Practice Pro activated: topped up to {STRIPE_PRO_WEEKLY_LIMIT} credits"
        if added_amount > 0
        else "Practice Pro subscription activated"
    )
    db.add(
        CreditTransaction(
            account_id=account.id,
            transaction_type="bonus",
            amount=added_amount,
            balance_after=account.current_credits,
            activity_type="bonus_credits",
            reference_type="stripe_checkout",
            idempotency_key=idempotency_key,
            description=description,
            transaction_metadata=tx_meta,
        )
    )
    commit_credits(db, context=f"stripe subscription checkout {event_id}")
    return {"received": True, "handled": True, "credits_added": added_amount}


def _handle_invoice_paid(
    *,
    db: Session,
    account: CreditAccount,
    obj: dict[str, Any],
    event_id: str,
    idempotency_key: str,
    receipt_url: str | None,
) -> dict[str, Any]:
    subscription_id = obj.get("subscription")
    if isinstance(subscription_id, str) and subscription_id.strip():
        account.stripe_subscription_id = subscription_id.strip()
    account.is_premium = True
    account.weekly_credit_limit = STRIPE_PRO_WEEKLY_LIMIT
    account.subscription_status = "active"
    db.flush()

    billing_reason = str(obj.get("billing_reason") or "").strip()
    current = int(account.current_credits or 0)
    # Initial subscription invoices arrive right after checkout.session.completed;
    # only top up if the account is still below 300 so the initial checkout is never double-credited.
    added_amount = max(0, STRIPE_PRO_WEEKLY_LIMIT - current)
    if added_amount > 0:
        _credit_account_atomically(db, account, added_amount)

    tx_meta: dict[str, Any] = {
        "stripe_event_id": event_id,
        "stripe_invoice_id": str(obj.get("id") or "").strip(),
        "billing_reason": billing_reason or None,
    }
    if receipt_url:
        tx_meta["receipt_url"] = receipt_url

    description = (
        f"Practice Pro renewal: refilled to {STRIPE_PRO_WEEKLY_LIMIT} credits"
        if added_amount > 0
        else "Practice Pro invoice paid"
    )
    db.add(
        CreditTransaction(
            account_id=account.id,
            transaction_type="refill",
            amount=added_amount,
            balance_after=account.current_credits,
            activity_type="weekly_refill",
            reference_type="stripe_invoice",
            idempotency_key=idempotency_key,
            description=description,
            transaction_metadata=tx_meta,
        )
    )
    commit_credits(db, context=f"stripe invoice paid {event_id}")
    return {"received": True, "handled": True, "credits_added": added_amount}


def _handle_subscription_deleted(
    *,
    db: Session,
    account: CreditAccount,
    obj: dict[str, Any],
    event_id: str,
    idempotency_key: str,
) -> dict[str, Any]:
    account.is_premium = False
    account.weekly_credit_limit = STRIPE_FREE_WEEKLY_LIMIT
    account.subscription_status = "canceled"
    account.stripe_subscription_id = None
    db.flush()

    db.add(
        CreditTransaction(
            account_id=account.id,
            transaction_type="bonus",
            amount=0,
            balance_after=account.current_credits,
            activity_type="admin_adjustment",
            reference_type="stripe_subscription",
            idempotency_key=idempotency_key,
            description="Practice Pro subscription canceled; reverted to Free weekly limit",
            transaction_metadata={
                "stripe_event_id": event_id,
                "stripe_subscription_id": str(obj.get("id") or "").strip(),
            },
        )
    )
    commit_credits(db, context=f"stripe subscription deleted {event_id}")
    return {"received": True, "handled": True}
