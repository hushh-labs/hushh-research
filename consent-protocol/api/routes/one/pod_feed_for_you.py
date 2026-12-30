# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Owner-local doors for the For you cards the sandbox makes from the Feed page.

GET and refresh open only for the owner's own app session (``owner_local_door``),
never for a hub-relayed token. GET reads the stored cards. Refresh asks for today's
cards and returns at once: a generation runs in the background, at most one at a time.

Wake is the morning run the sandbox booked itself: one Cloud Task signed by the
sandbox task worker identity, verified here as the scheduled-task worker verifies
it. It carries no body and grants nothing else; it waits for the cards so the
sandbox stays up until they are stored.
"""

from __future__ import annotations

import asyncio
import logging
from typing import Optional

from fastapi import APIRouter, Header, HTTPException, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from api.routes.one.pod_goals_plan import _admit_owner, _hushh_id, _log, _store_errors
from api.utils.private_no_store import PrivateNoStoreRoute
from hushh_mcp.services import pod_feed_for_you as feed
from hushh_mcp.services.pod_session_authority import SCOPE_PKM_READ

logger = logging.getLogger(__name__)

router = APIRouter(
    prefix="/api/one/pod",
    tags=["personal-agent"],
    route_class=PrivateNoStoreRoute,
)

_REFUSAL_STATUS = {"FEED_STORE_UNAVAILABLE": 503, "FEED_OWNER_MISMATCH": 403}


class ForYouRefreshRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)

    #: The app's IANA time zone, so "today" and the morning run follow the owner.
    timezone: Optional[str] = Field(default=None, max_length=64)


@router.get("/feed/for-you")
async def get_for_you(
    x_consent_token: Optional[str] = Header(default=None, alias="X-Consent-Token"),
    authorization: Optional[str] = Header(default=None),
):
    owner = await _admit_owner(x_consent_token, authorization, scope=SCOPE_PKM_READ, held=False)
    try:
        with _store_errors():
            log = await asyncio.to_thread(_log)
            record = await feed.read_for_you(log, hushh_id=_hushh_id(), owner_user_id=owner)
    except feed.ForYouRefused as exc:
        return JSONResponse(
            status_code=_REFUSAL_STATUS.get(exc.code, 422), content={"code": exc.code}
        )
    return feed.public_view(record, running=feed.is_running())


@router.post("/feed/for-you/refresh")
async def refresh_for_you(
    payload: ForYouRefreshRequest,
    x_consent_token: Optional[str] = Header(default=None, alias="X-Consent-Token"),
    authorization: Optional[str] = Header(default=None),
):
    owner = await _admit_owner(x_consent_token, authorization, scope=SCOPE_PKM_READ, held=True)
    try:
        with _store_errors():
            log = await asyncio.to_thread(_log)
            state = await feed.refresh_for_you(
                log,
                hushh_id=_hushh_id(),
                owner_user_id=owner,
                timezone=feed.valid_timezone(payload.timezone),
            )
    except feed.ForYouRefused as exc:
        return JSONResponse(
            status_code=_REFUSAL_STATUS.get(exc.code, 422), content={"code": exc.code}
        )
    return {"state": state}


@router.post("/feed/for-you/wake")
async def wake_for_you(response: Response, authorization: Optional[str] = Header(default=None)):
    from hushh_mcp.services.pod_files.contracts import FilesRefused
    from hushh_mcp.services.pod_files.jobs import worker_origin
    from hushh_mcp.services.pod_owner_cloud import hosted_ace_runtime, pod_owner_user_id
    from hushh_mcp.services.pod_sandbox_scheduled_delivery import sandbox_worker_email
    from hushh_mcp.services.pod_scheduled_contracts import ScheduleRefused
    from hushh_mcp.services.scheduler_identity import (
        SchedulerIdentityError,
        verify_scheduler_request,
    )

    response.headers["Cache-Control"] = "no-store"
    if not hosted_ace_runtime():
        raise HTTPException(404, detail={"code": "FEED_WAKE_UNAVAILABLE"})
    try:
        await asyncio.to_thread(
            verify_scheduler_request,
            authorization_header=authorization,
            audience=worker_origin(),
            allowed_emails=(sandbox_worker_email(),),
        )
    except (SchedulerIdentityError, ScheduleRefused):
        raise HTTPException(403, detail={"code": "FEED_WAKE_REFUSED"}) from None
    except FilesRefused:
        # No app binding yet, so no audience to check against; Cloud Tasks retries.
        raise HTTPException(503, detail={"code": "FEED_WAKE_UNAVAILABLE"}) from None
    owner = pod_owner_user_id()
    if not owner:
        raise HTTPException(503, detail={"code": "FEED_STORE_UNAVAILABLE"})
    try:
        with _store_errors():
            log = await asyncio.to_thread(_log)
            state = await feed.wake_for_you(log, hushh_id=_hushh_id(), owner_user_id=owner)
    except feed.ForYouRefused as exc:
        return JSONResponse(
            status_code=_REFUSAL_STATUS.get(exc.code, 422), content={"code": exc.code}
        )
    logger.info("pod_feed_for_you.wake_run state=%s", state)
    return {"state": state}
