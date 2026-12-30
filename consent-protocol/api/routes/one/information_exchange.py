# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Unified Information Exchange & zero-knowledge single-item Secrets sharing hub routes.

Zero plaintext private values, file keys, or #k= URL fragments ever enter these routes.
"""

from __future__ import annotations

import logging
from typing import Literal

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request
from pydantic import BaseModel, ConfigDict, Field

from api.middleware import require_firebase_auth_read_only, require_vault_owner_token
from hushh_mcp.services.information_exchange.contracts import (
    EnvelopeAllowRequest,
    ExchangeError,
    PreparationRequest,
    SecretShareCreateRequest,
)
from hushh_mcp.services.information_exchange.envelope_escrow import EnvelopeEscrowService
from hushh_mcp.services.information_exchange.preparation_dispatcher import PreparationDispatcher
from hushh_mcp.services.information_exchange.read_queries import InformationExchangeReadQueries
from hushh_mcp.services.information_exchange.secret_share_authority import SecretShareAuthority

router = APIRouter(prefix="/api/one/information-exchange", tags=["Information Exchange"])
logger = logging.getLogger(__name__)


def _escrow() -> EnvelopeEscrowService:
    return EnvelopeEscrowService()


def _secrets() -> SecretShareAuthority:
    return SecretShareAuthority()


def _dispatcher() -> PreparationDispatcher:
    return PreparationDispatcher()


def _reads() -> InformationExchangeReadQueries:
    return InformationExchangeReadQueries()


async def _require_actor_user_id(
    request: Request,
    authorization: str | None = Header(default=None),
    hushh_consent: str | None = Header(default=None, alias="X-Hushh-Consent"),
) -> str:
    """Accept either a Vault Owner HCT token or a Firebase ID token."""
    if (hushh_consent and hushh_consent.strip()) or (authorization and "HCT:" in authorization):
        token = await require_vault_owner_token(
            request=request,
            authorization=authorization,
            hushh_consent=hushh_consent,
        )
        return str(token["user_id"])
    return await require_firebase_auth_read_only(authorization)


async def _optional_actor_user_id(
    request: Request,
    authorization: str | None = Header(default=None),
    hushh_consent: str | None = Header(default=None, alias="X-Hushh-Consent"),
) -> str | None:
    """Resolve authenticated actor when credentials are provided; allow None for #k= fragment links."""
    if not (hushh_consent and hushh_consent.strip()) and not (
        authorization and authorization.strip()
    ):
        return None
    return await _require_actor_user_id(
        request=request,
        authorization=authorization,
        hushh_consent=hushh_consent,
    )


def _http(exc: Exception) -> HTTPException:
    if isinstance(exc, ExchangeError):
        return HTTPException(
            status_code=exc.status, detail={"code": exc.code, "message": exc.detail}
        )
    if isinstance(exc, ValueError):
        return HTTPException(
            status_code=400, detail={"code": "invalid_argument", "message": str(exc)}
        )
    logger.error("Information exchange route failed with %s", type(exc).__name__)
    return HTTPException(status_code=500, detail={"code": "information_exchange_unavailable"})


class SecretShareAccessBody(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    action: Literal["revealed", "copied"] = "revealed"
    reason: str = Field(default="", max_length=256)


class SecretShareCascadeWipeBody(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    secret_id: str | None = Field(default=None, pattern=r"^sec_[a-f0-9]{16}$")
    reason: Literal["secrets_vault_remove", "vault_rotation", "account_reset"] = (
        "secrets_vault_remove"
    )


@router.post("/prepare")
async def prepare_exchange(
    payload: PreparationRequest,
    token: dict = Depends(require_vault_owner_token),
):
    try:
        result = await _dispatcher().prepare(
            owner_user_id=str(token["user_id"]),
            request=payload,
        )
        return result.to_dict()
    except Exception as exc:  # noqa: BLE001
        raise _http(exc) from exc


@router.post("/envelopes/allow")
async def allow_and_seal_envelope(
    payload: EnvelopeAllowRequest,
    token: dict = Depends(require_vault_owner_token),
):
    try:
        return await _escrow().allow_and_seal(
            owner_user_id=str(token["user_id"]),
            payload=payload,
        )
    except Exception as exc:  # noqa: BLE001
        raise _http(exc) from exc


@router.get("/envelopes")
async def list_envelopes(
    role: Literal["all", "owner", "recipient"] = Query(default="all"),
    limit: int = Query(default=50, ge=1, le=100),
    actor_user_id: str = Depends(_require_actor_user_id),
):
    try:
        return await _reads().list_envelopes(
            actor_user_id=actor_user_id,
            role=role,
            limit=limit,
        )
    except Exception as exc:  # noqa: BLE001
        raise _http(exc) from exc


@router.get("/envelopes/{envelope_id}")
async def get_envelope_status(
    envelope_id: str,
    actor_user_id: str = Depends(_require_actor_user_id),
):
    try:
        return await _escrow().get_status(
            envelope_id=envelope_id,
            actor_user_id=actor_user_id,
        )
    except Exception as exc:  # noqa: BLE001
        raise _http(exc) from exc


@router.get("/envelopes/{envelope_id}/open")
async def open_released_envelope(
    envelope_id: str,
    actor_user_id: str = Depends(_require_actor_user_id),
):
    try:
        return await _escrow().open_released_envelope(
            envelope_id=envelope_id,
            recipient_user_id=actor_user_id,
        )
    except Exception as exc:  # noqa: BLE001
        raise _http(exc) from exc


@router.post("/envelopes/{envelope_id}/cancel")
async def cancel_or_revoke_envelope(
    envelope_id: str,
    token: dict = Depends(require_vault_owner_token),
):
    try:
        return await _escrow().cancel_or_revoke(
            envelope_id=envelope_id,
            actor_user_id=str(token["user_id"]),
        )
    except Exception as exc:  # noqa: BLE001
        raise _http(exc) from exc


@router.get("/secrets/shares")
async def list_secret_shares(
    secret_id: str | None = Query(default=None, pattern=r"^sec_[a-f0-9]{16}$"),
    limit: int = Query(default=50, ge=1, le=100),
    actor_user_id: str = Depends(_require_actor_user_id),
):
    try:
        return await _reads().list_owner_secret_shares(
            owner_user_id=actor_user_id,
            secret_id=secret_id,
            limit=limit,
        )
    except Exception as exc:  # noqa: BLE001
        raise _http(exc) from exc


@router.get("/secrets/shares/received")
async def list_received_secret_shares(
    limit: int = Query(default=50, ge=1, le=100),
    actor_user_id: str = Depends(_require_actor_user_id),
):
    try:
        return await _reads().list_received_secret_shares(
            recipient_user_id=actor_user_id,
            limit=limit,
        )
    except Exception as exc:  # noqa: BLE001
        raise _http(exc) from exc


@router.post("/secrets/shares")
async def create_secret_share(
    payload: SecretShareCreateRequest,
    actor_user_id: str = Depends(_require_actor_user_id),
):
    try:
        return await _secrets().create_share(
            owner_user_id=actor_user_id,
            payload=payload,
        )
    except Exception as exc:  # noqa: BLE001
        raise _http(exc) from exc


@router.post("/secrets/shares/{share_id}/access")
async def access_secret_share(
    share_id: str,
    payload: SecretShareAccessBody,
    actor_user_id: str | None = Depends(_optional_actor_user_id),
):
    try:
        return await _secrets().access_share(
            share_id=share_id,
            actor_user_id=actor_user_id,
            action=payload.action,
            reason=payload.reason,
        )
    except Exception as exc:  # noqa: BLE001
        raise _http(exc) from exc


@router.post("/secrets/shares/{share_id}/revoke")
async def revoke_secret_share(
    share_id: str,
    actor_user_id: str = Depends(_require_actor_user_id),
):
    try:
        return await _secrets().revoke_share(
            share_id=share_id,
            owner_user_id=actor_user_id,
        )
    except Exception as exc:  # noqa: BLE001
        raise _http(exc) from exc


@router.post("/secrets/shares/cascade-wipe")
async def cascade_wipe_secret_shares(
    payload: SecretShareCascadeWipeBody,
    actor_user_id: str = Depends(_require_actor_user_id),
):
    try:
        return await _secrets().cascade_wipe(
            owner_user_id=actor_user_id,
            secret_id=payload.secret_id,
            reason=payload.reason,
        )
    except Exception as exc:  # noqa: BLE001
        raise _http(exc) from exc


@router.get("/secrets/shares/{share_id}/audit")
async def get_secret_share_audit_history(
    share_id: str,
    actor_user_id: str = Depends(_require_actor_user_id),
):
    try:
        return await _reads().get_secret_share_audit(
            share_id=share_id,
            owner_user_id=actor_user_id,
        )
    except Exception as exc:  # noqa: BLE001
        raise _http(exc) from exc


@router.get("/secrets/shares/{share_id}/audit-verify")
async def verify_secret_share_audit_chain(
    share_id: str,
    actor_user_id: str = Depends(_require_actor_user_id),
):
    try:
        return await _secrets().verify_audit_chain(
            share_id=share_id,
            owner_user_id=actor_user_id,
        )
    except Exception as exc:  # noqa: BLE001
        raise _http(exc) from exc
