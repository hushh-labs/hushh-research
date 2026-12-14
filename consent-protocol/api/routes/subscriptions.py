# api/routes/subscriptions.py
"""
Information Subscription endpoints.

The owner-facing surface for the Information Subscription object: create a
subscription under an existing consent grant, renew it, revoke it, list what
you hold, and read the transparency report of what flowed, to whom, when, and
under what grant.

SECURITY: every endpoint requires VAULT_OWNER token authentication, exactly
like the rest of the consent management surface. The authenticated owner is
the only identity these handlers act for; a caller can never name another
owner. Revocation is the owner's and takes effect on the flow immediately.
"""

import logging
from datetime import datetime
from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field

from api.middleware import require_vault_owner_token
from hushh_mcp.consent.subscriptions import (
    Cadence,
    GrantChangedError,
    GrantIncompleteError,
    InvalidTransitionError,
    SubscriptionGrant,
    SubscriptionNotLiveError,
)
from hushh_mcp.services.information_subscription_service import (
    GrantNotLiveError,
    InformationSubscriptionService,
    SubscriptionAccessError,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/consent/subscriptions", tags=["Information Subscriptions"])


class CreateSubscriptionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    subscriber_id: str = Field(min_length=1)
    piece_ref: str = Field(min_length=1)
    scope: str = Field(min_length=1)
    cadence: Cadence
    price_amount_cents: int = Field(ge=0)
    price_currency: str = Field(default="USD", min_length=3, max_length=3)
    consent_request_id: str = Field(min_length=1)
    term_starts_at: Optional[datetime] = None
    term_ends_at: Optional[datetime] = None


class RenewSubscriptionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    # Optional echo of the grant being renewed. If any part differs from the
    # standing grant, the renewal is refused: a changed grant is a new
    # subscription, never an edit.
    piece_ref: Optional[str] = None
    scope: Optional[str] = None
    cadence: Optional[Cadence] = None
    price_amount_cents: Optional[int] = None
    price_currency: Optional[str] = None


def _service() -> InformationSubscriptionService:
    return InformationSubscriptionService()


def _raise_for_domain_error(exc: Exception) -> None:
    if isinstance(exc, (GrantIncompleteError, GrantChangedError, InvalidTransitionError)):
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    if isinstance(exc, GrantNotLiveError):
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    if isinstance(exc, SubscriptionAccessError):
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    if isinstance(exc, SubscriptionNotLiveError):
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    raise exc


def _project(subscription: Any) -> dict[str, Any]:
    return {
        "subscription_id": subscription.subscription_id,
        "owner_user_id": subscription.owner_user_id,
        "subscriber_id": subscription.subscriber_id,
        "piece_ref": subscription.grant.piece_ref,
        "scope": subscription.grant.scope,
        "cadence": subscription.grant.cadence.value,
        "price_amount_cents": subscription.grant.price_amount_cents,
        "price_currency": subscription.grant.price_currency,
        "consent_request_id": subscription.consent_request_id,
        "status": subscription.status.value,
        "term_starts_at": subscription.term_starts_at.isoformat(),
        "term_ends_at": subscription.term_ends_at.isoformat(),
    }


@router.post("", status_code=201)
async def create_subscription(
    payload: CreateSubscriptionRequest,
    token_data: dict = Depends(require_vault_owner_token),
) -> dict[str, Any]:
    """Create a subscription under an existing consent grant the owner made."""
    owner_user_id = token_data["user_id"]
    grant = SubscriptionGrant(
        piece_ref=payload.piece_ref,
        scope=payload.scope,
        cadence=payload.cadence,
        price_amount_cents=payload.price_amount_cents,
        price_currency=payload.price_currency.upper(),
    )
    try:
        subscription = await _service().create_subscription(
            owner_user_id=owner_user_id,
            subscriber_id=payload.subscriber_id,
            grant=grant,
            consent_request_id=payload.consent_request_id,
            term_starts_at=payload.term_starts_at,
            term_ends_at=payload.term_ends_at,
        )
    except Exception as exc:
        _raise_for_domain_error(exc)
    result = _project(subscription)
    # The backing consent token is handed to the owner once, at creation, so
    # it can reach the subscriber through the owner's own channel. It is never
    # returned again by any read endpoint.
    result["consent_token"] = subscription.consent_token
    return result


@router.post("/{subscription_id}/renew")
async def renew_subscription(
    subscription_id: str,
    payload: RenewSubscriptionRequest,
    token_data: dict = Depends(require_vault_owner_token),
) -> dict[str, Any]:
    """Renew a subscription under its standing four-part grant."""
    owner_user_id = token_data["user_id"]
    grant = None
    if any(
        value is not None
        for value in (
            payload.piece_ref,
            payload.scope,
            payload.cadence,
            payload.price_amount_cents,
            payload.price_currency,
        )
    ):
        current = await _service().list_owner_subscriptions(owner_user_id)
        standing = next((s for s in current if s.subscription_id == subscription_id), None)
        if standing is None:
            raise HTTPException(status_code=404, detail="No such subscription.")
        grant = SubscriptionGrant(
            piece_ref=payload.piece_ref or standing.grant.piece_ref,
            scope=payload.scope or standing.grant.scope,
            cadence=payload.cadence or standing.grant.cadence,
            price_amount_cents=(
                payload.price_amount_cents
                if payload.price_amount_cents is not None
                else standing.grant.price_amount_cents
            ),
            price_currency=(payload.price_currency or standing.grant.price_currency).upper(),
        )
    try:
        subscription = await _service().renew_subscription(
            owner_user_id=owner_user_id,
            subscription_id=subscription_id,
            grant=grant,
        )
    except Exception as exc:
        _raise_for_domain_error(exc)
    return _project(subscription)


@router.post("/{subscription_id}/revoke")
async def revoke_subscription(
    subscription_id: str,
    token_data: dict = Depends(require_vault_owner_token),
) -> dict[str, Any]:
    """Revoke a subscription. The flow stops with the grant."""
    owner_user_id = token_data["user_id"]
    try:
        subscription = await _service().revoke_subscription(
            owner_user_id=owner_user_id,
            subscription_id=subscription_id,
        )
    except Exception as exc:
        _raise_for_domain_error(exc)
    return _project(subscription)


@router.get("")
async def list_my_subscriptions(
    token_data: dict = Depends(require_vault_owner_token),
) -> dict[str, Any]:
    """List the subscriptions the authenticated owner holds."""
    owner_user_id = token_data["user_id"]
    subscriptions = await _service().list_owner_subscriptions(owner_user_id)
    return {"subscriptions": [_project(s) for s in subscriptions]}


@router.get("/transparency")
async def my_transparency_report(
    token_data: dict = Depends(require_vault_owner_token),
) -> dict[str, Any]:
    """What flowed, to whom, when, and under what grant, for the owner."""
    owner_user_id = token_data["user_id"]
    report = await _service().owner_transparency(owner_user_id)
    return {"subscriptions": report}
