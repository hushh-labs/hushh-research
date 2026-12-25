# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Owner endpoints for Information Subscriptions.

Every endpoint requires the VAULT_OWNER token and acts only for the
authenticated owner: the owner id always comes from the token, never from the
body. A subscription is one owner-granted flow of one piece of information to
one subscriber, for a stated scope, term and price; see
``hushh_mcp.consent.subscriptions``.
"""

from __future__ import annotations

import os
from datetime import datetime
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field, StrictInt

from api.middleware import require_vault_owner_token
from hushh_mcp.consent.subscriptions import InformationSubscription, SubscriptionError
from hushh_mcp.services.information_subscription_service import InformationSubscriptionService

router = APIRouter(prefix="/api/consent/subscriptions", tags=["Information Subscriptions"])


class SubscriptionGrantBody(BaseModel):
    # Unknown fields (an owner id, a token) are refused, not ignored.
    model_config = ConfigDict(extra="forbid")

    piece_ref: str | None = Field(default=None, max_length=512)
    scope: str | None = Field(default=None, max_length=256)
    cadence: str | None = Field(default=None, max_length=32)
    price_amount_cents: StrictInt | None = None
    price_currency: str | None = Field(default=None, max_length=3)


class CreateSubscriptionBody(SubscriptionGrantBody):
    subscriber_id: str | None = Field(default=None, max_length=128)
    consent_request_id: str | None = Field(default=None, max_length=128)
    term_starts_at: datetime | None = None
    term_ends_at: datetime | None = None


def _service() -> InformationSubscriptionService:
    return InformationSubscriptionService()


# Nothing reads information through a subscription yet, so new grants are issued only
# on Dev and local runs. Revoke, list and transparency stay open everywhere, so an
# owner can always see and stop what exists.
_ISSUING_ENVIRONMENTS = frozenset({"dev", "development"})


def _issuing_open() -> None:
    if os.getenv("ENVIRONMENT", "").strip().lower() not in _ISSUING_ENVIRONMENTS:
        raise HTTPException(status_code=404, detail="Not Found")


def _http_error(exc: SubscriptionError) -> HTTPException:
    return HTTPException(
        status_code=exc.status_code, detail={"code": exc.code, "message": exc.message}
    )


def _issued(subscription: InformationSubscription) -> dict[str, Any]:
    # The backing token is returned only on the call that issues it.
    return {"subscription": subscription.owner_view(), "consent_token": subscription.consent_token}


@router.post("", dependencies=[Depends(_issuing_open)])
async def create_subscription(
    body: CreateSubscriptionBody,
    token_data: dict = Depends(require_vault_owner_token),
    service: InformationSubscriptionService = Depends(_service),
) -> dict[str, Any]:
    try:
        subscription = await service.create(
            token_data["user_id"],
            subscriber_id=body.subscriber_id,
            piece_ref=body.piece_ref,
            scope=body.scope,
            cadence=body.cadence,
            price_amount_cents=body.price_amount_cents,
            price_currency=body.price_currency,
            consent_request_id=body.consent_request_id,
            term_starts_at=body.term_starts_at,
            term_ends_at=body.term_ends_at,
        )
    except SubscriptionError as exc:
        raise _http_error(exc) from exc
    return _issued(subscription)


@router.post("/{subscription_id}/renew", dependencies=[Depends(_issuing_open)])
async def renew_subscription(
    subscription_id: str,
    body: SubscriptionGrantBody,
    token_data: dict = Depends(require_vault_owner_token),
    service: InformationSubscriptionService = Depends(_service),
) -> dict[str, Any]:
    try:
        subscription = await service.renew(
            token_data["user_id"],
            subscription_id,
            piece_ref=body.piece_ref,
            scope=body.scope,
            cadence=body.cadence,
            price_amount_cents=body.price_amount_cents,
            price_currency=body.price_currency,
        )
    except SubscriptionError as exc:
        raise _http_error(exc) from exc
    return _issued(subscription)


@router.post("/{subscription_id}/revoke")
async def revoke_subscription(
    subscription_id: str,
    token_data: dict = Depends(require_vault_owner_token),
    service: InformationSubscriptionService = Depends(_service),
) -> dict[str, Any]:
    try:
        subscription = await service.revoke(token_data["user_id"], subscription_id)
    except SubscriptionError as exc:
        raise _http_error(exc) from exc
    return {
        "subscription": subscription.owner_view(),
        "backing_grant": await service.backing_grant(subscription),
    }


@router.get("")
async def list_my_subscriptions(
    token_data: dict = Depends(require_vault_owner_token),
    service: InformationSubscriptionService = Depends(_service),
) -> dict[str, Any]:
    subscriptions = await service.list_for_owner(token_data["user_id"])
    return {"subscriptions": [item.owner_view() for item in subscriptions]}


@router.get("/transparency")
async def subscription_transparency(
    token_data: dict = Depends(require_vault_owner_token),
    service: InformationSubscriptionService = Depends(_service),
) -> dict[str, Any]:
    """What flowed, to whom, when, and under what grant, for each subscription."""
    return {"report": await service.transparency_report(token_data["user_id"])}
