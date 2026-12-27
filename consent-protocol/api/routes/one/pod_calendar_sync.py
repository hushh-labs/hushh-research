"""The change feed of a private Google custody, kept and answered inside the owner's pod.

The hub's ``CalendarSyncService`` runs unchanged on the pod's own Google login and a
pod-local index (see ``pod_calendar_sync``). The owner's signed-in session asks which
changes happened after a position it remembers; the answer names changes, never content.

Responses are allowlists. A change carries a status, times and an owner and account bound
hash standing in for the provider event id: no titles, descriptions, attendees,
organizers, locations, links or provider identifiers leave the pod. It is the same field
policy as the Schedule door, minus every text field.
"""

from __future__ import annotations

import asyncio
from typing import Any

from fastapi import APIRouter, Depends, Header, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, StrictBool, ValidationError

from api.middlewares.rate_limit import limiter
from api.routes.one._connector_guards import require_one_calendar_enabled
from api.routes.one.pod_calendar_schedule import _failure
from api.routes.one.pod_todo_sources import _HEADERS, _admit, _door, _key, _refuse
from api.utils.private_no_store import PrivateNoStoreRoute
from hushh_mcp.services.pod_connector_credentials import read_login

router = APIRouter(
    prefix="/api/one/pod",
    tags=["personal-agent"],
    route_class=PrivateNoStoreRoute,
    dependencies=[Depends(require_one_calendar_enabled)],
)

_MAX_BODY = 512
_RUN_SECONDS = 25
# Positions above this are never real; the web asks after an enormous one to learn where the feed stands.
_MAX_POSITION = 2**53


class CalendarSync(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    since_seq: int = Field(ge=0, le=_MAX_POSITION)
    run: StrictBool = True


def _change(row: dict[str, Any], owner: str, account: str) -> dict[str, Any]:
    event_id, series = row.get("event_id"), row.get("recurring_event_id")
    if not isinstance(event_id, str) or not isinstance(row.get("change_seq"), int):
        raise _refuse(502, "CALENDAR_INVALID_RESPONSE")
    return {
        "event_id": _key(owner, account, f"primary:{event_id}"),
        "status": str(row.get("status") or "confirmed"),
        "start_at": row.get("start_at"),
        "end_at": row.get("end_at"),
        "all_day": bool(row.get("all_day")),
        "recurring_event_id": _key(owner, account, f"primary:{series}") if series else None,
        "is_recurring_master": bool(row.get("is_recurring_master")),
        "change_seq": row["change_seq"],
    }


async def run_calendar_sync(request: CalendarSync, **door: Any) -> dict[str, Any]:
    from hushh_mcp.services.google_connection_service import GoogleConnectionError
    from hushh_mcp.services.pod_calendar_sync import pod_sync_service
    from hushh_mcp.services.pod_google_connections import pod_calendar_service

    owner = await _admit(door)
    calendar = pod_calendar_service()
    if calendar is None:
        raise _refuse(503, "OWNER_GOOGLE_READ_UNAVAILABLE")
    try:
        held = await read_login(calendar.connections.require_current)
        binding = await calendar.connections.read_grant_binding(user_id=owner, service="calendar")
        if binding is None:
            raise GoogleConnectionError(
                "Connect Google Calendar first.",
                status_code=403,
                reason_code="calendar_not_connected",
            )
        feed = pod_sync_service(calendar)
        outcome = None
        if request.run:
            async with asyncio.timeout(_RUN_SECONDS):
                outcome = await feed.sync(user_id=owner, calendar_id="primary", binding=binding)
        changes = await feed.changes_since(
            user_id=owner, calendar_id="primary", since=request.since_seq
        )
        await _admit(door)
        await read_login(calendar.connections.require_current)
        rows = changes.get("changes")
        if not isinstance(rows, list):
            raise _refuse(502, "CALENDAR_INVALID_RESPONSE")
        return {
            "sync": (
                {
                    key: outcome[key]
                    for key in ("state", "changed", "full", "reason")
                    if key in outcome
                }
                if outcome
                else None
            ),
            "change_seq": int(changes["change_seq"]),
            "changes": [_change(row, owner, held.account_subject) for row in rows],
            "complete": bool(changes["complete"]),
        }
    except HTTPException:
        raise
    except TimeoutError:
        raise _refuse(504, "CALENDAR_SYNC_TIMEOUT") from None
    except Exception as exc:
        raise _failure(exc) from None


async def _body(request: Request) -> CalendarSync:
    raw = bytearray()
    async for chunk in request.stream():
        raw.extend(chunk)
        if len(raw) > _MAX_BODY:
            raise _refuse(413, "CALENDAR_WINDOW_INVALID")
    try:
        return CalendarSync.model_validate_json(raw)
    except (ValidationError, ValueError):
        raise _refuse(422, "CALENDAR_WINDOW_INVALID") from None


@router.post("/calendar/sync")
@limiter.limit("120/minute")
async def calendar_sync_route(
    request: Request,
    x_consent_token: str | None = Header(default=None, alias="X-Consent-Token"),
    authorization: str | None = Header(default=None),
) -> JSONResponse:
    door = await _door(x_consent_token, authorization)
    await _admit(door)
    body = await _body(request)
    return JSONResponse(await run_calendar_sync(body, **door), headers=_HEADERS)
