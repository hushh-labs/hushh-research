"""Schedule and Free time for a private Google custody, read inside the owner's pod.

The hub's own ``CalendarScheduleService`` runs unchanged on the pod's own login, so
the Schedule and Free time views answer the same way for a private owner as for a
shared one. Nothing here reaches the hub: a day's titles and times travel from the
pod to the owner's own signed-in session, behind the same owner app session
(``pkm.read``) as the other task-source doors.

Responses are allowlists. No descriptions, attendees, organizers, locations, links,
conference identifiers or provider event ids leave the pod.
"""

from __future__ import annotations

from typing import Any, Literal

from fastapi import APIRouter, Header, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, StrictBool, ValidationError

from api.routes.one.pod_todo_sources import _HEADERS, _admit, _calendar_event, _door, _key, _refuse
from api.utils.private_no_store import PrivateNoStoreRoute

router = APIRouter(prefix="/api/one/pod", tags=["personal-agent"], route_class=PrivateNoStoreRoute)

_MAX_BODY = 4096
_SOURCE_KEYS = (
    "id",
    "name",
    "primary",
    "access_role",
    "time_zone",
    "background_color",
    "foreground_color",
    "availability_default_included",
    "availability_included",
)
_EVENT_KEYS = (
    "calendar_id",
    "calendar_name",
    "calendar_color",
    "calendar_foreground_color",
    "event_color",
    "source_time_zone",
    "event_type",
    "transparency",
)


class ScheduleDay(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    date: str = Field(min_length=10, max_length=10)
    time_zone: str = Field(min_length=1, max_length=128)


class FreeTime(ScheduleDay):
    start_time: Literal["00:00"] = "00:00"
    end_time: Literal["24:00"] = "24:00"
    duration_minutes: Literal[15, 30, 60] = 30
    calendar_overrides: dict[str, StrictBool] | None = Field(default=None, max_length=100)


def _sources(items: Any, keys: tuple[str, ...] = _SOURCE_KEYS) -> list[dict[str, Any]]:
    if not isinstance(items, list):
        raise _refuse(502, "CALENDAR_INVALID_RESPONSE")
    return [
        {key: item[key] for key in keys if key in item}
        for item in items
        if isinstance(item, dict) and isinstance(item.get("id"), str)
    ]


def _event(item: dict[str, Any], owner: str, account: str) -> dict[str, Any]:
    if not isinstance(item.get("id"), str) or not isinstance(item.get("calendar_id"), str):
        raise _refuse(502, "CALENDAR_INVALID_RESPONSE")
    shaped = _calendar_event(item, owner, account)
    shaped["id"] = _key(owner, account, f"{item['calendar_id']}:{item['id']}")
    shaped.update({key: item[key] for key in _EVENT_KEYS if key in item})
    return shaped


def _failure(exc: Exception) -> HTTPException:
    from hushh_mcp.services.google_connection_service import GoogleConnectionError

    if not isinstance(exc, GoogleConnectionError):
        return _refuse(503, "CALENDAR_READ_UNAVAILABLE")
    reason = (exc.reason_code or "calendar_read_unavailable").replace("google_", "calendar_", 1)
    detail: dict[str, Any] = {"code": reason, "reason_code": reason.lower(), "message": str(exc)}
    options = getattr(exc, "calendar_options", None)
    if isinstance(options, list):
        detail["calendar_options"] = _sources(options)
    return HTTPException(
        status_code=409 if exc.status_code in {401, 403} else exc.status_code,
        detail=detail,
        headers=_HEADERS,
    )


def _schedule() -> tuple[Any, Any]:
    from hushh_mcp.services.calendar_schedule_service import CalendarScheduleService
    from hushh_mcp.services.pod_google_connections import pod_calendar_service

    calendar = pod_calendar_service()
    if calendar is None:
        raise _refuse(503, "OWNER_GOOGLE_READ_UNAVAILABLE")
    return calendar, CalendarScheduleService(calendar=calendar)


async def run_schedule_today(day: ScheduleDay, **door: Any) -> dict[str, Any]:
    owner = await _admit(door)
    calendar, schedule = _schedule()
    try:
        held = calendar.connections.require_current()
        result = await schedule.today(user_id=owner, date=day.date, time_zone=day.time_zone)
        await _admit(door)
        calendar.connections.require_current()
        events = result.get("events")
        if not isinstance(events, list):
            raise _refuse(502, "CALENDAR_INVALID_RESPONSE")
        return {
            "events": [_event(item, owner, held.account_subject) for item in events],
            "date": day.date,
            "time_zone": day.time_zone,
            "calendars": _sources(result.get("calendars")),
            "unreadable_calendars": _sources(
                result.get("unreadable_calendars"), (*_SOURCE_KEYS, "reason")
            ),
            "calendar_options": _sources(result.get("calendar_options")),
        }
    except HTTPException:
        raise
    except Exception as exc:
        raise _failure(exc) from None


async def run_free_time(window: FreeTime, **door: Any) -> dict[str, Any]:
    owner = await _admit(door)
    calendar, schedule = _schedule()
    try:
        calendar.connections.require_current()
        result = await schedule.free_windows(
            user_id=owner,
            date=window.date,
            time_zone=window.time_zone,
            duration_minutes=window.duration_minutes,
            **(
                {"calendar_overrides": window.calendar_overrides}
                if window.calendar_overrides
                else {}
            ),
        )
        await _admit(door)
        calendar.connections.require_current()
        windows = result.get("windows")
        if not isinstance(windows, list):
            raise _refuse(502, "CALENDAR_INVALID_RESPONSE")
        return {
            "windows": [
                {key: item[key] for key in ("start_at", "end_at", "duration_minutes")}
                for item in windows
            ],
            "full_count": result["full_count"],
            "requested_duration_minutes": result["requested_duration_minutes"],
            "calendars": _sources(result.get("calendars")),
            "calendar_options": _sources(result.get("calendar_options")),
            "date": window.date,
            "time_zone": window.time_zone,
            "time_min": result["time_min"],
            "time_max": result["time_max"],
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


@router.post("/calendar/schedule/today")
async def calendar_schedule_today_route(
    request: Request,
    x_consent_token: str | None = Header(default=None, alias="X-Consent-Token"),
    authorization: str | None = Header(default=None),
) -> JSONResponse:
    door = await _door(x_consent_token, authorization)
    await _admit(door)
    day = await _body(request, ScheduleDay)
    return JSONResponse(await run_schedule_today(day, **door), headers=_HEADERS)


@router.post("/calendar/schedule/availability")
async def calendar_schedule_availability_route(
    request: Request,
    x_consent_token: str | None = Header(default=None, alias="X-Consent-Token"),
    authorization: str | None = Header(default=None),
) -> JSONResponse:
    door = await _door(x_consent_token, authorization)
    await _admit(door)
    window = await _body(request, FreeTime)
    return JSONResponse(await run_free_time(window, **door), headers=_HEADERS)
