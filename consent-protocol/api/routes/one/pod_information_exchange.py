# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Private-pod Information Exchange preparation route (Sandbox, BYOC, Local Puppy).

Runs strictly inside the owner's own pod using PodDriveRestTransport and the pod's
admitted owner session, honoring Session-only lockdown cleanly without hub plaintext reads.
"""

from __future__ import annotations

import asyncio

from fastapi import APIRouter, Header, HTTPException
from fastapi.responses import JSONResponse

from api.routes.one.pod_commands import _admitted
from api.routes.one.pod_session import verified_session
from api.routes.one.pod_turn import _require_enabled
from hushh_mcp.services.information_exchange.contracts import ExchangeError, PreparationRequest
from hushh_mcp.services.information_exchange.preparation_dispatcher import PreparationDispatcher

router = APIRouter(prefix="/api/one/pod/information-exchange", tags=["personal-agent"])
_PREPARE_LOCK = asyncio.Lock()


def _dispatcher() -> PreparationDispatcher:
    return PreparationDispatcher(in_pod_override=True)


@router.post("/prepare")
async def pod_prepare_information_exchange(
    payload: PreparationRequest,
    authorization: str | None = Header(default=None),
):
    """Run bounded on-demand Drive search & period coverage inside the owner's private pod."""
    _require_enabled()
    session = verified_session(authorization, role="app")
    if _PREPARE_LOCK.locked():
        return JSONResponse(
            status_code=409,
            content={"detail": {"code": "INFORMATION_EXCHANGE_PREPARE_IN_PROGRESS"}},
        )
    async with _PREPARE_LOCK:
        try:
            async with _admitted(session.owner_id, timeout=90.0):
                result = await _dispatcher().prepare(
                    owner_user_id=session.owner_id,
                    request=payload,
                )
            return result.to_dict()
        except ExchangeError as exc:
            raise HTTPException(
                status_code=exc.status,
                detail={"code": exc.code, "message": exc.detail},
            ) from None
