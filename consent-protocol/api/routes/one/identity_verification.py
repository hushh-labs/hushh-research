"""Signed-in US KYC and Stripe Identity webhook ingress."""

from datetime import datetime
from typing import Literal

import asyncpg
from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response
from pydantic import BaseModel

from api.middleware import require_firebase_auth_read_only
from api.middlewares.rate_limit import RateLimits, limiter
from api.routes.one.pod_identity_auth import verify_pod_request
from api.routes.one.pod_owner_feed import _resolve_owner
from hushh_mcp.runtime_settings import personal_agent_enabled
from hushh_mcp.services.personal_agent_registry_repo import PersonalAgentRegistryRepo
from hushh_mcp.services.pod_hub_client import POD_IDENTITY_HEADER
from hushh_mcp.services.pod_request_signing import SIGNATURE_HEADER
from hushh_mcp.services.stripe_identity_verification import (
    IdentityVerificationError,
    VerificationRefusal,
    identity_config,
    receive_webhook,
    reset_verification,
    start_verification,
    verification_status,
)

router = APIRouter(prefix="/api/one/identity-verification", tags=["Identity Verification"])
_NO_STORE = {"Cache-Control": "private, no-store"}
_MAX_EVENT_BYTES = 128_000


class PodVerificationStatus(BaseModel):
    status: Literal["not_started", "requires_input", "processing", "verified", "canceled"]
    failure_code: str | None


class VerificationStatus(PodVerificationStatus):
    errorCode: str | None
    verifiedAt: datetime | None
    failure_category: str | None
    user_summary: str | None
    recovery_action: str | None
    retryable: bool
    can_resume_existing_session: bool
    # Shared UAT only: lets testers clear their own result and verify again.
    resetAvailable: bool = False


class VerificationSession(BaseModel):
    url: str


def _failure(exc: IdentityVerificationError) -> HTTPException:
    return HTTPException(exc.status_code, {"code": exc.code}, headers=_NO_STORE)


async def _pod_status(request: Request, authorization: str | None) -> PodVerificationStatus:
    """Bind both sides of the read to the same signed, serving private placement."""
    refused = HTTPException(403, detail={"code": "identity_pod_refused"}, headers=_NO_STORE)
    if not personal_agent_enabled():
        raise refused
    registry = PersonalAgentRegistryRepo()
    principal = await verify_pod_request(
        request, authorization, owner_bound=True, registry=registry
    )
    if principal is None or not principal.signed or principal.standby:
        raise refused
    binding = await _resolve_owner(principal, registry)
    result = await verification_status(binding[0], await identity_config())
    if await _resolve_owner(principal, registry) != binding:
        raise refused
    # No profile identifiers, hosted URLs, free text or account timestamps in Chat.
    return PodVerificationStatus(status=result["status"], failure_code=result["failure_code"])


@router.get("/status", response_model=VerificationStatus | PodVerificationStatus)
@limiter.limit(RateLimits.IDENTITY_VERIFICATION_STATUS)
async def owner_status(
    request: Request, response: Response, authorization: str | None = Header(default=None)
):
    response.headers.update(_NO_STORE)
    try:
        # A refused Pod request can never fall back to the Firebase projection.
        if SIGNATURE_HEADER in request.headers or POD_IDENTITY_HEADER in request.headers:
            return await _pod_status(request, authorization)
        uid = await require_firebase_auth_read_only(authorization)
        cfg = await identity_config()
        return VerificationStatus.model_validate(
            {**await verification_status(uid, cfg), "resetAvailable": cfg.shared_uat}
        )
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
    if isinstance(url, VerificationRefusal):
        raise _failure(IdentityVerificationError(url.value, 409))
    return VerificationSession(url=url)


@router.post("/reset", response_model=VerificationStatus)
@limiter.limit(RateLimits.IDENTITY_VERIFICATION_RESET)
async def reset_owner_verification(
    request: Request, response: Response, uid: str = Depends(require_firebase_auth_read_only)
):
    """Shared UAT testing only. Every other environment answers 404."""
    response.headers.update(_NO_STORE)
    try:
        cfg = await identity_config()
        await reset_verification(uid, cfg)
        return VerificationStatus.model_validate(
            {**await verification_status(uid, cfg), "resetAvailable": cfg.shared_uat}
        )
    except IdentityVerificationError as exc:
        raise _failure(exc) from None
    except (asyncpg.PostgresError, TimeoutError):
        raise _failure(IdentityVerificationError("identity_unavailable", 503)) from None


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
