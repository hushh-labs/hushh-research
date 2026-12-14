"""OIDC-only endpoints for calling delivery and retention."""

from __future__ import annotations

import asyncio
import time
from uuid import UUID

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool
from google.auth.exceptions import TransportError
from google.auth.transport.requests import Request as GoogleRequest
from google.oauth2 import id_token
from sqlalchemy import text

from db.db_client import get_db
from hushh_mcp.services import direct_call_retention, direct_call_tasks, direct_call_voip
from hushh_mcp.services.direct_call_policy import CallError

router = APIRouter(prefix="/api/internal/direct-calls", tags=["internal-direct-calls"])
_HEADERS = {"Cache-Control": "private, no-store"}


def _verify(token: str, audience: str) -> dict:
    request = GoogleRequest()

    def bounded(*args, **kwargs):
        kwargs["timeout"] = 4
        return request(*args, **kwargs)

    return id_token.verify_oauth2_token(token, bounded, audience)


async def _authorize(request: Request, *, retention: bool):
    if not direct_call_tasks.enabled():
        raise HTTPException(404, "Unavailable.", headers=_HEADERS)
    try:
        config = direct_call_tasks.TaskConfig.load()
    except CallError:
        raise HTTPException(503, "Unavailable.", headers=_HEADERS) from None
    authorization = request.headers.get("authorization", "")
    if not authorization.startswith("Bearer ") or not 1 <= len(authorization[7:]) <= 8192:
        raise HTTPException(401, "Unauthorized.", headers=_HEADERS)
    try:
        claims = await asyncio.wait_for(
            run_in_threadpool(_verify, authorization[7:], config.origin), timeout=5
        )
    except (TimeoutError, TransportError):
        raise HTTPException(503, "Unavailable.", headers=_HEADERS) from None
    except Exception:
        raise HTTPException(401, "Unauthorized.", headers=_HEADERS) from None
    if (
        claims.get("email") != (config.scheduler if retention else config.worker)
        or claims.get("email_verified") is not True
        or claims.get("iss") not in {"accounts.google.com", "https://accounts.google.com"}
        or claims.get("aud") != config.origin
    ):
        raise HTTPException(401, "Unauthorized.", headers=_HEADERS)


def _pending(call_id: str) -> bool:
    # A task may arrive before its offer transaction commits. Preparing or
    # missing is retryable until the task's bounded call expiry.
    with get_db().engine.connect() as conn:
        row = (
            conn.execute(
                text("""SELECT state,expires_at>clock_timestamp() AS alive,
            EXISTS(SELECT 1 FROM direct_call_voip_outbox o WHERE o.call_id=c.id AND o.attempts<3) AS pending
            FROM direct_calls c WHERE id=CAST(:id AS UUID)"""),
                {"id": call_id},
            )
            .mappings()
            .first()
        )
    return row is None or (
        row["alive"]
        and (row["state"] == "preparing" or row["state"] == "ringing" and row["pending"])
    )


@router.post("/dispatch")
async def dispatch(request: Request, response: Response):
    await _authorize(request, retention=False)
    response.headers.update(_HEADERS)
    body = b""
    async for chunk in request.stream():
        body += chunk
        if len(body) > 256:
            raise HTTPException(413, "Invalid task.", headers=_HEADERS)
    try:
        import json

        payload = json.loads(body)
        if (
            set(payload) != {"callId", "expiresAt"}
            or type(payload["expiresAt"]) is not int
            or not isinstance(payload["callId"], str)
        ):
            raise ValueError("invalid")
        call_id = str(UUID(payload["callId"]))
        expires = payload["expiresAt"]
        if expires > int(time.time()) + 46:
            raise ValueError("invalid")
    except (TypeError, ValueError, KeyError):
        raise HTTPException(400, "Invalid task.", headers=_HEADERS) from None
    if expires <= int(time.time()):
        return {"ok": True}
    try:
        await run_in_threadpool(direct_call_voip.drain, call_id=call_id)
        pending = await run_in_threadpool(_pending, call_id)
    except Exception:
        raise HTTPException(503, "Delivery unavailable.", headers=_HEADERS) from None
    if pending and expires > int(time.time()):
        raise HTTPException(503, "Delivery pending.", headers={**_HEADERS, "Retry-After": "3"})
    return {"ok": True}


@router.post("/retention")
async def retention(request: Request, response: Response):
    await _authorize(request, retention=True)
    response.headers.update(_HEADERS)
    try:
        return await run_in_threadpool(direct_call_retention.purge_batch)
    except Exception:
        raise HTTPException(503, "Retention unavailable.", headers=_HEADERS) from None
