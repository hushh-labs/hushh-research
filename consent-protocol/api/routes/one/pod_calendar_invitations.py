"""Invitations for a private Google custody, read and answered inside the owner's pod.

The hub's own ``CalendarScheduleService`` runs unchanged on the pod's own login, so the
Invitations tab answers the same way for a private owner as for a shared one: the invitations in
a window, the whole-interval check on every connected calendar, and a Calendar-only reply. Nothing
here reaches the hub; titles, times and people travel from the pod to the owner's own signed-in
session, behind the same owner app session as the other Calendar doors.

Responses are allowlists. An invitation is named by an owner and account keyed digest, never by
its provider id: a caller can only act on an invitation a list read already showed it, because the
event is found again by re-reading its window and matching the digest. An invitation carries its
title, times, the organizer's address and name, the organizer's own words (description, up to 4,000
characters), the place, the owner's reply and the titles and times of the owner's meetings that
overlap it. It carries no guest list, no guest address and no provider identifier.

The reply door is an owner action: it needs the agent's ``pod.act`` session (the owner's own, held
incarnation), the same authority as every other change the pod makes. It changes only the owner's
own answer (and its one-line reason as the response comment); it sends no email and holds nothing.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any, Literal

from fastapi import APIRouter, Header, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, StrictBool, ValidationError, model_validator

from api.routes.one.pod_calendar_schedule import (
    _RESPONSES,
    _SOURCE_KEYS,
    _event,
    _failure,
    _person,
    _schedule,
    _sources,
)
from api.routes.one.pod_owner_door import admit_owner_local, owner_local_door
from api.routes.one.pod_todo_sources import _HEADERS, _admit, _door, _key, _refuse
from api.utils.private_no_store import PrivateNoStoreRoute
from hushh_mcp.services.pod_session_authority import SCOPE_POD_ACT

router = APIRouter(prefix="/api/one/pod", tags=["personal-agent"], route_class=PrivateNoStoreRoute)

_MAX_BODY = 4096
_MAX_WINDOW = timedelta(days=93)
_DEFAULT_WINDOW = timedelta(days=60)
_MAX_CONFLICTS = 20


def _instant(value: str) -> datetime:
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        raise ValueError("offset required")
    return parsed


class InvitationWindow(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    time_zone: str = Field(min_length=1, max_length=128)
    start_at: str | None = Field(default=None, max_length=64)
    end_at: str | None = Field(default=None, max_length=64)

    @model_validator(mode="after")
    def bounded(self) -> InvitationWindow:
        if (self.start_at is None) != (self.end_at is None):
            raise ValueError("Give both ends of the window or neither")
        if self.start_at and self.end_at:
            if not timedelta(0) < _instant(self.end_at) - _instant(self.start_at) <= _MAX_WINDOW:
                raise ValueError("Invitation window must be up to 93 days")
        return self


class InvitationRef(InvitationWindow):
    """One invitation, by the digest a list read gave it, and the window it was listed in."""

    id: str = Field(pattern=r"^[a-f0-9]{64}$")

    @model_validator(mode="after")
    def windowed(self) -> InvitationRef:
        if self.start_at is None:
            raise ValueError("An invitation is found within its window")
        return self


class InvitationReply(InvitationRef):
    response_status: Literal["accepted", "declined", "tentative"]
    reason: str = Field(default="", max_length=500)
    accept_conflicts: StrictBool = False
    expected_account_email: str | None = Field(default=None, max_length=512)


def _bounds(window: InvitationWindow) -> tuple[str, str]:
    start = _instant(window.start_at) if window.start_at else datetime.now(UTC)
    end = _instant(window.end_at) if window.end_at else start + _DEFAULT_WINDOW
    return start.isoformat(), end.isoformat()


def _invitation(item: dict[str, Any], owner: str, account: str) -> dict[str, Any]:
    shaped = _event(item, owner, account)
    raw_organizer = item.get("organizer")
    organizer: dict[str, Any] = raw_organizer if isinstance(raw_organizer, dict) else {}
    person = _person({**organizer, "response_status": None})
    shaped["organizer"] = (
        {key: person[key] for key in ("email", "display_name") if key in person} if person else None
    )
    status = item.get("response_status")
    shaped["response_status"] = status if status in _RESPONSES else "needsAction"
    shaped["can_respond"] = item.get("can_respond") is True
    description, location = item.get("description"), item.get("location")
    shaped["description"] = description[:4000] if isinstance(description, str) else None
    shaped["location"] = location[:500] if isinstance(location, str) else None
    name = item.get("conference_name")
    shaped["conference_name"] = name[:120] if isinstance(name, str) else None
    shaped["conflicts"] = [
        {
            "title": str(conflict.get("title") or "Busy")[:200],
            "start": conflict.get("start"),
            "end": conflict.get("end"),
        }
        for conflict in (item.get("conflicts") or [])[:_MAX_CONFLICTS]
        if isinstance(conflict, dict)
    ]
    return shaped


async def _snapshot(schedule: Any, owner: str, window: InvitationWindow) -> dict[str, Any]:
    start, end = _bounds(window)
    return dict(
        await schedule.invitations(
            user_id=owner, start_at=start, end_at=end, time_zone=window.time_zone
        )
    )


def _provider_ids(
    snapshot: dict[str, Any], owner: str, account: str, digest: str
) -> tuple[str, str]:
    for item in snapshot.get("events") or []:
        if (
            isinstance(item, dict)
            and isinstance(item.get("id"), str)
            and isinstance(item.get("calendar_id"), str)
            and _key(owner, account, f"{item['calendar_id']}:{item['id']}") == digest
        ):
            return item["calendar_id"], item["id"]
    raise _refuse(404, "CALENDAR_EVENT_NOT_FOUND")


async def run_invitations(window: InvitationWindow, **door: Any) -> dict[str, Any]:
    owner = await _admit(door)
    calendar, schedule = _schedule()
    try:
        held = calendar.connections.require_current()
        snapshot = await _snapshot(schedule, owner, window)
        await _admit(door)
        calendar.connections.require_current()
        events = snapshot.get("events")
        if not isinstance(events, list):
            raise _refuse(502, "CALENDAR_INVALID_RESPONSE")
        shaped = [_invitation(item, owner, held.account_subject) for item in events]
        return {
            "events": shaped,
            "account_email": snapshot.get("account_email"),
            "pending_count": sum(item["response_status"] == "needsAction" for item in shaped),
            "time_zone": window.time_zone,
            "start_at": snapshot.get("start_at"),
            "end_at": snapshot.get("end_at"),
            "unreadable_calendars": _sources(
                snapshot.get("unreadable_calendars"), (*_SOURCE_KEYS, "reason")
            ),
        }
    except HTTPException:
        raise
    except Exception as exc:
        raise _failure(exc) from None


def _availability(raw: dict[str, Any]) -> dict[str, Any]:
    """Names of calendars and the openings; no provider id and no account identifier leaves."""

    def calendars(items: Any) -> list[dict[str, str]]:
        return [
            {"id": str(item.get("id") or "")[:256], "name": str(item.get("name") or "")[:200]}
            for item in (items if isinstance(items, list) else [])[:100]
            if isinstance(item, dict)
        ]

    accounts = [
        {
            "account_id": "default",
            "account_email": item.get("account_email"),
            "invited": bool(item.get("invited")),
            "status": item.get("status")
            if item.get("status") in {"checked", "incomplete", "unavailable"}
            else "unavailable",
            "calendars": calendars(item.get("calendars")),
            "unchecked_calendars": calendars(item.get("unchecked_calendars")),
        }
        for item in raw.get("accounts") or []
        if isinstance(item, dict)
    ]
    state = raw.get("state") if raw.get("state") in {"free", "busy", "unknown"} else "unknown"
    return {
        "state": state,
        "complete": raw.get("complete") is True,
        "checked_at": raw.get("checked_at"),
        "accounts": accounts,
        "suggested_openings": [
            {"start_at": str(item["start_at"]), "end_at": str(item["end_at"])}
            for item in raw.get("suggested_openings") or []
            if isinstance(item, dict) and item.get("start_at") and item.get("end_at")
        ][:3],
    }


async def run_invitation_decision(ref: InvitationRef, **door: Any) -> dict[str, Any]:
    owner = await _admit(door)
    calendar, schedule = _schedule()
    try:
        held = calendar.connections.require_current()
        snapshot = await _snapshot(schedule, owner, ref)
        calendar_id, event_id = _provider_ids(snapshot, owner, held.account_subject, ref.id)
        decided = await schedule.invitation_decision(
            user_id=owner, event_id=event_id, calendar_id=calendar_id, time_zone=ref.time_zone
        )
        await _admit(door)
        calendar.connections.require_current()
        return {
            "account_email": decided.get("account_email"),
            "conflicts": [
                {
                    "title": str(item.get("title") or "Busy")[:200],
                    "start": item.get("start"),
                    "end": item.get("end"),
                    "account_email": item.get("account_email"),
                }
                for item in (decided.get("conflicts") or [])[:_MAX_CONFLICTS]
                if isinstance(item, dict)
            ],
            "availability": _availability(decided.get("availability") or {}),
        }
    except HTTPException:
        raise
    except Exception as exc:
        raise _failure(exc) from None


async def _admit_act(door: dict[str, Any]) -> str:
    from hushh_mcp.services.pod_owner_cloud import (
        personal_sandbox_workspace_runtime,
        pod_owner_user_id,
    )

    if not personal_sandbox_workspace_runtime():
        # Before admission, so no other pod reveals that this door exists.
        raise HTTPException(status_code=404, detail="not found")
    claims = await admit_owner_local(
        door["consent_token"],
        verifier=door.get("verifier"),
        session=door.get("session"),
        scope=SCOPE_POD_ACT,
    )
    owner = str(claims.get("user_id") or "")
    if not owner or owner != pod_owner_user_id():
        raise _refuse(403, "POD_OWNER_CHANGED")
    return owner


async def run_invitation_reply(reply: InvitationReply, **door: Any) -> dict[str, Any]:
    owner = await _admit_act(door)
    calendar, schedule = _schedule()
    try:
        held = calendar.connections.require_current()
        snapshot = await _snapshot(schedule, owner, reply)
        calendar_id, event_id = _provider_ids(snapshot, owner, held.account_subject, reply.id)
        result = await schedule.respond_direct(
            user_id=owner,
            event_id=event_id,
            calendar_id=calendar_id,
            response_status=reply.response_status,
            time_zone=reply.time_zone,
            reason=reply.reason,
            accept_conflicts=reply.accept_conflicts,
            expected_account_email=reply.expected_account_email,
        )
        await _admit_act(door)
        calendar.connections.require_current()
        return {
            "calendar": result.get("calendar"),
            "email": "not_sent",
            "calendar_error": result.get("calendar_error"),
            "email_error": None,
        }
    except HTTPException:
        raise
    except Exception as exc:
        raise _failure(exc) from None


async def _body(request: Request, model: type[BaseModel]) -> Any:
    raw = bytearray()
    async for chunk in request.stream():
        raw.extend(chunk)
        if len(raw) > _MAX_BODY:
            raise _refuse(413, "CALENDAR_WINDOW_INVALID")
    try:
        return model.model_validate_json(raw)
    except (ValidationError, ValueError):
        raise _refuse(422, "CALENDAR_WINDOW_INVALID") from None


def _read_route(path: str, model: type[BaseModel], run: Any) -> None:
    async def handler(
        request: Request,
        x_consent_token: str | None = Header(default=None, alias="X-Consent-Token"),
        authorization: str | None = Header(default=None),
    ) -> JSONResponse:
        door = await _door(x_consent_token, authorization)
        await _admit(door)
        body = await _body(request, model)
        return JSONResponse(await run(body, **door), headers=_HEADERS)

    handler.__name__ = "pod_" + path.strip("/").replace("/", "_").replace("-", "_")
    router.post(path)(handler)


_read_route("/calendar/invitations", InvitationWindow, run_invitations)
_read_route("/calendar/invitations/decision", InvitationRef, run_invitation_decision)


@router.post("/actions/calendar/invitation-response")
async def pod_calendar_invitation_response_route(
    request: Request,
    x_consent_token: str | None = Header(default=None, alias="X-Consent-Token"),
    authorization: str | None = Header(default=None),
) -> JSONResponse:
    door = await owner_local_door(x_consent_token, authorization, scope=SCOPE_POD_ACT, held=True)
    await _admit_act(door)
    body = await _body(request, InvitationReply)
    return JSONResponse(await run_invitation_reply(body, **door), headers=_HEADERS)


__all__ = ["router", "run_invitation_decision", "run_invitation_reply", "run_invitations"]
