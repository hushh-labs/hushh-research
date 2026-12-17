"""Signed-in US KYC and Stripe Identity webhook ingress."""

from datetime import datetime
from typing import Literal

import asyncpg
from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response
from pydantic import BaseModel

from api.middleware import require_firebase_auth_read_only
from api.middlewares.rate_limit import RateLimits, limiter
from hushh_mcp.services.stripe_identity_verification import (
    IdentityVerificationError,
    identity_config,
    receive_webhook,
    start_verification,
    verification_status,
)

router = APIRouter(prefix="/api/one/identity-verification", tags=["Identity Verification"])
_NO_STORE = {"Cache-Control": "private, no-store"}
_MAX_EVENT_BYTES = 128_000


class VerificationStatus(BaseModel):
    status: Literal["not_started", "requires_input", "processing", "verified", "canceled"]
    errorCode: str | None
    verifiedAt: datetime | None


class VerificationSession(BaseModel):
    url: str


def _failure(exc: IdentityVerificationError) -> HTTPException:
    return HTTPException(exc.status_code, {"code": exc.code}, headers=_NO_STORE)


@router.get("/status", response_model=VerificationStatus)
@limiter.limit(RateLimits.IDENTITY_VERIFICATION_STATUS)
async def owner_status(
    request: Request, response: Response, uid: str = Depends(require_firebase_auth_read_only)
):
    response.headers.update(_NO_STORE)
    try:
        return await verification_status(uid, await identity_config())
    except IdentityVerificationError as exc:
        raise _failure(exc) from None
    except (asyncpg.PostgresError, TimeoutError):
        raise _failure(IdentityVerificationError("identity_unavailable", 503)) from None


@router.post("/session", response_model=VerificationSession)
@limiter.limit(RateLimits.IDENTITY_VERIFICATION_SESSION)
async def begin_session(
    request: Request, response: Response, uid: str = Depends(require_firebase_auth_read_only)
):
    response.headers.update(_NO_STORE)
    try:
        url = await start_verification(uid, await identity_config())
    except IdentityVerificationError as exc:
        raise _failure(exc) from None
    except (asyncpg.PostgresError, TimeoutError):
        raise _failure(IdentityVerificationError("identity_unavailable", 503)) from None
    if url is None:
        raise _failure(IdentityVerificationError("identity_already_submitted", 409))
    return VerificationSession(url=url)


@router.post("/webhook", status_code=204)
async def stripe_identity_webhook(
    request: Request,
    stripe_signature: str | None = Header(default=None, alias="Stripe-Signature"),
) -> Response:
    try:
        cfg = await identity_config()
        if cfg.webhook_secret is None:
            raise IdentityVerificationError("identity_unavailable", 404)
        if not stripe_signature:
            raise IdentityVerificationError("invalid_signature", 400)
        payload = bytearray()
        async for chunk in request.stream():
            if len(payload) + len(chunk) > _MAX_EVENT_BYTES:
                raise IdentityVerificationError("event_too_large", 413)
            payload.extend(chunk)
        await receive_webhook(bytes(payload), stripe_signature, cfg)
    except IdentityVerificationError as exc:
        raise _failure(exc) from None
    except (asyncpg.PostgresError, TimeoutError):
        raise _failure(IdentityVerificationError("identity_unavailable", 503)) from None
    return Response(status_code=204, headers=_NO_STORE)
