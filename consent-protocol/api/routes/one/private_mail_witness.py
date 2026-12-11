"""UAT-only Mail commitments and independently authenticated receipt callbacks."""

from __future__ import annotations

import asyncio
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, ConfigDict, Field

from api.middleware import require_firebase_auth, require_vault_owner_token
from hushh_mcp.operons.referral_scoring.mail_witness import HUB_ORIGIN, HUB_PATH, MailWitnessRefused
from hushh_mcp.services import private_mail_witness_service as service

router = APIRouter(prefix=HUB_PATH, tags=["One Referrals"])


class Prepare(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    device_id: str = Field(min_length=1, max_length=128)
    proposal_id: str = Field(pattern=r"^gmod_[A-Za-z0-9_-]{16,64}$")
    request_digest: str = Field(pattern=r"^[a-f0-9]{64}$")
    account_hash: str = Field(pattern=r"^[a-f0-9]{64}$")
    credential_id: str = Field(min_length=1, max_length=256)


def refuse(exc: MailWitnessRefused) -> HTTPException:
    return HTTPException(
        exc.status, detail={"code": exc.code}, headers={"Cache-Control": "no-store"}
    )


async def _owner(
    firebase: str = Depends(require_firebase_auth), vault: dict = Depends(require_vault_owner_token)
) -> str:
    if firebase != vault.get("user_id"):
        raise HTTPException(403, detail={"code": "MAIL_WITNESS_OWNER_MISMATCH"})
    return firebase


@router.post("/prepare")
async def prepare(payload: Prepare, response: Response, owner: str = Depends(_owner)):
    response.headers["Cache-Control"] = "no-store"
    try:
        return await service.prepare(owner, **payload.model_dump())
    except MailWitnessRefused as exc:
        raise refuse(exc) from None


async def _bounded_json(request: Request) -> dict[str, Any]:
    raw = bytearray()
    async for chunk in request.stream():
        raw.extend(chunk)
        if len(raw) > 8192:
            raise HTTPException(413, detail={"code": "MAIL_WITNESS_REQUEST_INVALID"})
    import json

    try:
        value = json.loads(raw)
    except ValueError:
        raise HTTPException(422, detail={"code": "MAIL_WITNESS_REQUEST_INVALID"}) from None
    if not isinstance(value, dict):
        raise HTTPException(422, detail={"code": "MAIL_WITNESS_REQUEST_INVALID"})
    return value


@router.post("/claim")
async def claim(request: Request, response: Response):
    from google.auth.transport.requests import Request as GoogleRequest
    from google.oauth2.id_token import verify_oauth2_token

    response.headers["Cache-Control"] = "no-store"
    try:
        service.require_uat()
    except MailWitnessRefused as exc:
        raise refuse(exc) from None
    raw = str(request.headers.get("authorization") or "")
    if not raw.startswith("Bearer ") or not 1 <= len(raw) <= 8192:
        raise HTTPException(401, detail={"code": "MAIL_WITNESS_IDENTITY_REFUSED"})
    try:

        def verify():
            transport = GoogleRequest()

            def bounded(*args, **kwargs):
                kwargs["timeout"] = 4
                return transport(*args, **kwargs)

            return verify_oauth2_token(raw[7:], bounded, HUB_ORIGIN)

        identity = await asyncio.wait_for(run_in_threadpool(verify), timeout=5)
        email = identity.get("email", "")
        if (
            identity.get("iss") not in {"accounts.google.com", "https://accounts.google.com"}
            or identity.get("email_verified") is not True
        ):
            raise ValueError
    except Exception:
        raise HTTPException(401, detail={"code": "MAIL_WITNESS_IDENTITY_REFUSED"}) from None
    payload = await _bounded_json(request)
    if set(payload) != {"intent", "signature"}:
        raise HTTPException(422, detail={"code": "MAIL_WITNESS_REQUEST_INVALID"})
    try:
        return await service.claim(payload["intent"], payload["signature"], witness_email=email)
    except MailWitnessRefused as exc:
        raise refuse(exc) from None


@router.post("/receipts")
async def receipts(request: Request, response: Response):
    # An Ed25519 signature from the independently installed Sentinel key is
    # the callback credential. A client/pod signature is never accepted.
    response.headers["Cache-Control"] = "no-store"
    payload = await _bounded_json(request)
    try:
        return await service.admit_receipt(payload)
    except (MailWitnessRefused, ValueError) as exc:
        raise refuse(
            exc
            if isinstance(exc, MailWitnessRefused)
            else MailWitnessRefused("MAIL_WITNESS_RECEIPT_INVALID", 422)
        ) from None


@router.post("/cancel-pending")
async def cancel(response: Response, owner: str = Depends(require_firebase_auth)):
    response.headers["Cache-Control"] = "no-store"
    try:
        return await service.cancel(owner)
    except MailWitnessRefused as exc:
        raise refuse(exc) from None
