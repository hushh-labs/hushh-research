"""Vault-owner bootstrap for purpose-specific People message keys."""

import logging
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field

from api.middleware import require_vault_owner_token
from api.middlewares.rate_limit import limiter
from api.routes.one.private_message_route import PrivateMessageRoute
from hushh_mcp.services.people_message_keys import PeopleKeyError, PeopleMessageKeys

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/encryption", route_class=PrivateMessageRoute)


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class PublicKey(StrictModel):
    kty: Literal["EC"]
    crv: Literal["P-256"]
    x: str = Field(strict=True, min_length=43, max_length=43, pattern=r"^[A-Za-z0-9_-]+$")
    y: str = Field(strict=True, min_length=43, max_length=43, pattern=r"^[A-Za-z0-9_-]+$")


class EncryptedBackup(StrictModel):
    algorithm: Literal["aes-256-gcm"]
    encoding: Literal["base64"]
    ciphertext: str = Field(strict=True, min_length=4, max_length=12000)
    iv: str = Field(strict=True, min_length=16, max_length=16)
    tag: str = Field(strict=True, min_length=24, max_length=24)


class Registration(StrictModel):
    keyId: UUID
    publicKeyJwk: PublicKey
    encryptedPrivateKey: EncryptedBackup
    expectedActiveKeyId: UUID | None


def _owner(request: Request, owner: dict = Depends(require_vault_owner_token)) -> str:
    user = owner["user_id"]
    request.state.rate_limit_user_id = f"owner:{user}"
    return user


def _refusal(error: Exception) -> HTTPException:
    if isinstance(error, PeopleKeyError):
        return HTTPException(error.status, detail={"code": error.code, "message": error.message})
    # SQL exception arguments can contain encrypted key records and owner IDs.
    logger.error("people_message_keys_unavailable kind=%s", type(error).__name__)
    return HTTPException(
        503,
        detail={
            "code": "PEOPLE_KEYS_UNAVAILABLE",
            "message": "Secure messages are temporarily unavailable. Try again.",
        },
    )


@router.get("/keys")
@limiter.limit("120/minute")
def key_state(request: Request, response: Response, owner: str = Depends(_owner)):
    response.headers["Cache-Control"] = "private, no-store"
    try:
        return PeopleMessageKeys().state(owner)
    except Exception as error:
        raise _refusal(error) from None


@router.post("/keys")
@limiter.limit("30/minute")
def register_key(
    request: Request, response: Response, payload: Registration, owner: str = Depends(_owner)
):
    response.headers["Cache-Control"] = "private, no-store"
    record = payload.model_dump(mode="json", exclude={"expectedActiveKeyId"})
    try:
        return PeopleMessageKeys().register(
            owner, record, str(payload.expectedActiveKeyId) if payload.expectedActiveKeyId else None
        )
    except Exception as error:
        raise _refusal(error) from None
