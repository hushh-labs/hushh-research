"""Schedule and Free time for a private Google custody, read inside the owner's pod.

The hub's own ``CalendarScheduleService`` runs unchanged on the pod's own login, so
the Schedule and Free time views answer the same way for a private owner as for a
shared one. Nothing here reaches the hub: a day's titles and times travel from the
pod to the owner's own signed-in session, behind the same owner app session
(``pkm.read``) as the other task-source doors.

Responses are allowlists. The day and range reads carry no descriptions, attendee
addresses, organizers, locations or provider ids: event and series identities are keyed
digests, and the owner's own reply is a single status word. One meeting's guests and notes
leave the pod only through the single-event read, for the owner's own signed-in session,
and only for an event named by its digest.
"""

from __future__ import annotations

from datetime import date as civil_date
from typing import Any, Literal
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, Header, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, StrictBool, model_validator

from api.middlewares.rate_limit import limiter
from api.routes.one._connector_guards import require_one_calendar_enabled
from api.routes.one.pod_todo_sources import (
    _HEADERS,
    _admit,
    _calendar_event,
    _door,
    _key,
    _refuse,
    calendar_body,
    register_calendar_read,
)
from api.utils.private_no_store import PrivateNoStoreRoute
from hushh_mcp.services.calendar_invitations import own_attendee
from hushh_mcp.services.calendar_read_runtime import (
    lookup_event_digest,
    remember_event_digest,
)
from hushh_mcp.services.pod_connector_credentials import read_login

router = APIRouter(
    prefix="/api/one/pod",
    tags=["personal-agent"],
    route_class=PrivateNoStoreRoute,
    dependencies=[Depends(require_one_calendar_enabled)],
)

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
    # Whether this owner was invited and may say no. A yes or no, never a guest's address.
    "can_decline",
)


_MAX_RANGE_DAYS = 41
_MAX_ATTENDEES = 100
# One of the owner's own Calendar accounts: the primary, a 32-hex local pod id,
# or a 24-char URL-safe token id brokered from the hub.
_ACCOUNT = r"^(default|[a-f0-9]{32}|[A-Za-z0-9_-]{24})$"
_RESPONSES = {"accepted", "declined", "tentative", "needsAction"}


class _Window(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    date: str = Field(min_length=10, max_length=10)
    time_zone: str = Field(min_length=1, max_length=128)


class ScheduleDay(_Window):
    """One civil day, or the inclusive dates ``date`` through ``through`` (at most six weeks)."""

    through: str | None = Field(default=None, min_length=10, max_length=10)
    account_id: str = Field(default="default", pattern=_ACCOUNT)

    @model_validator(mode="after")
    def bounded(self) -> ScheduleDay:
        if self.through is not None:
            first, last = (
                civil_date.fromisoformat(self.date),
                civil_date.fromisoformat(self.through),
            )
            if not 0 <= (last - first).days <= _MAX_RANGE_DAYS:
                raise ValueError("Calendar range must be one to six weeks")
        return self


class FreeTime(_Window):
    account_id: str = Field(default="default", pattern=_ACCOUNT)
    start_time: Literal["00:00"] = "00:00"
    end_time: Literal["24:00"] = "24:00"
    duration_minutes: int = Field(default=30, ge=15, le=180)
    calendar_overrides: dict[str, StrictBool] | None = Field(default=None, max_length=100)
    # The Schedule lists every opening, not only the first three.
    all_windows: StrictBool = False


class EventDetail(_Window):
    """One meeting, named by the keyed digest an earlier day read returned."""

    id: str = Field(pattern=r"^[a-f0-9]{64}$")


class ScheduleEvent(EventDetail):
    """The single-event read, on the account whose day read produced the digest."""

    account_id: str = Field(default="default", pattern=_ACCOUNT)


def _sources(items: Any, keys: tuple[str, ...] = _SOURCE_KEYS) -> list[dict[str, Any]]:
    if not isinstance(items, list):
        raise _refuse(502, "CALENDAR_INVALID_RESPONSE")
    return [
        {key: item[key] for key in keys if key in item}
        for item in items
        if isinstance(item, dict) and isinstance(item.get("id"), str)
    ]


def _schedule_copy(item: dict[str, Any], account_email: str) -> dict[str, Any]:
    """Match the same guest as an RSVP before showing the owner's answer or guest list."""
    # Google marks the source calendar's attendee as self. Only on the primary calendar
    # can an older login without a recorded address rely on that flag.
    if not item.get("attendees") or (not account_email and item.get("calendar_id") == "primary"):
        return item
    own = own_attendee(item, account_email)
    return {
        **item,
        "attendees": [
            {**guest, "self": guest is own}
            for guest in item["attendees"]
            if isinstance(guest, dict)
        ],
    }


def _event(item: dict[str, Any], owner: str, account: str) -> dict[str, Any]:
    if not isinstance(item.get("id"), str) or not isinstance(item.get("calendar_id"), str):
        raise _refuse(502, "CALENDAR_INVALID_RESPONSE")
    shaped = _calendar_event(item, owner, account)
    shaped["id"] = _key(owner, account, f"{item['calendar_id']}:{item['id']}")
    # Names the event itself, whichever alias of its calendar created or listed it, so an event the
    # owner booked can be recognised on a later read without any provider identifier leaving the pod.
    shaped["event_ref"] = _key(owner, account, f"event:{item['id']}")
    shaped.update({key: item[key] for key in _EVENT_KEYS if key in item})
    series = item.get("recurring_event_id")
    if isinstance(series, str) and series:
        # Every occurrence of one series shares this digest; the provider id never leaves.
        shaped["recurring_event_id"] = _key(
            owner, account, f"series:{item['calendar_id']}:{series}"
        )
        # Tells the app this pod can answer more than one date. An older pod says nothing.
        shaped["series_reply"] = True
    uid = item.get("ical_uid")
    if isinstance(uid, str) and uid:
        from hushh_mcp.services.calendar_invitations import occurrence_key

        shaped["occurrence_ref"] = _key(owner, "calendar-occurrence", str(occurrence_key(item)))
    organizer = item.get("organizer")
    shaped["can_manage"] = isinstance(organizer, dict) and organizer.get("self") is True
    attendees = [a for a in item.get("attendees") or [] if isinstance(a, dict)]
    own = next((a for a in attendees if a.get("self") is True), None)
    if own and own.get("response_status") in _RESPONSES:
        shaped["self_response"] = own["response_status"]
    if attendees and item.get("attendees_omitted") is not True:
        shaped["attendee_count"] = len(attendees)
    return shaped


def _https(value: Any, *, hosts: tuple[str, ...] | None = None) -> str | None:
    """A plain public https link, or nothing. Never a credentialed or odd-port address."""
    try:
        url = urlsplit(value) if isinstance(value, str) and len(value) <= 2048 else None
    except ValueError:
        return None
    if not url or url.scheme != "https" or not url.hostname or url.username or url.password:
        return None
    if url.port or (
        hosts and not any(url.hostname == h or url.hostname.endswith("." + h) for h in hosts)
    ):
        return None
    link: str = value
    return link


def _person(value: Any) -> dict[str, Any] | None:
    if not isinstance(value, dict) or not isinstance(value.get("email"), str):
        return None
    name = value.get("display_name") or value.get("displayName")
    response = value.get("response_status")
    return {
        "email": value["email"][:320],
        **({"display_name": name[:200]} if isinstance(name, str) and name else {}),
        **({"response_status": response} if response in _RESPONSES else {}),
        **({"self": True} if value.get("self") is True else {}),
    }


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


def _schedule(account_id: str = "default", *, cached_only: bool = False) -> tuple[Any, Any]:
    from hushh_mcp.services.calendar_schedule_service import CalendarScheduleService
    from hushh_mcp.services.pod_google_connections import pod_calendar_service

    calendar = pod_calendar_service(account_id, cached_only=cached_only)
    if calendar is None:
        raise _refuse(503, "OWNER_GOOGLE_READ_UNAVAILABLE")
    return calendar, CalendarScheduleService(calendar=calendar)


async def run_schedule_today(
    day: ScheduleDay, *, cached_only: bool = False, **door: Any
) -> dict[str, Any]:
    owner = await _admit(door)
    calendar, schedule = _schedule(day.account_id, cached_only=cached_only)
    try:
        held = await read_login(calendar.connections.require_current)
        result = await schedule.today(
            user_id=owner,
            date=day.date,
            time_zone=day.time_zone,
            include_hidden_invitations=True,
            **({"through": day.through} if day.through else {}),
        )
        await _admit(door)
        await read_login(calendar.connections.require_current)
        events = result.get("events")
        if not isinstance(events, list):
            raise _refuse(502, "CALENDAR_INVALID_RESPONSE")
        shaped_events = []
        for item in events:
            shaped = _event(_schedule_copy(item, held.account_email), owner, held.account_subject)
            shaped_events.append(shaped)
            if (
                isinstance(item, dict)
                and isinstance(item.get("calendar_id"), str)
                and isinstance(item.get("id"), str)
            ):
                remember_event_digest(
                    user_id=owner,
                    account_id=day.account_id,
                    subject=held.account_subject,
                    digest=shaped["id"],
                    calendar_id=item["calendar_id"],
                    event_id=item["id"],
                )
        return {
            "events": shaped_events,
            "date": day.date,
            **({"through": day.through} if day.through else {}),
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


async def run_free_time(
    window: FreeTime, *, cached_only: bool = False, **door: Any
) -> dict[str, Any]:
    owner = await _admit(door)
    calendar, schedule = _schedule(window.account_id, cached_only=cached_only)
    try:
        await read_login(calendar.connections.require_current)
        result = await schedule.free_windows(
            user_id=owner,
            date=window.date,
            time_zone=window.time_zone,
            duration_minutes=window.duration_minutes,
            **({"max_windows": None} if window.all_windows else {}),
            **(
                {"calendar_overrides": window.calendar_overrides}
                if window.calendar_overrides
                else {}
            ),
        )
        await _admit(door)
        await read_login(calendar.connections.require_current)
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


async def run_schedule_event(ref: ScheduleEvent, **door: Any) -> dict[str, Any]:
    """One meeting's guests, notes and links for the owner's own session.

    Uses the owner+subject digest lookup index to fetch the targeted event directly
    when warm, falling back to a live civil-day read on cold cache.
    """
    owner = await _admit(door)
    calendar, schedule = _schedule(ref.account_id)
    try:
        held = await read_login(calendar.connections.require_current)
        matched_item: dict[str, Any] | None = None
        matched_shaped: dict[str, Any] | None = None
        cached_ids = lookup_event_digest(
            user_id=owner,
            account_id=ref.account_id,
            subject=held.account_subject,
            digest=ref.id,
        )
        get_event_fn = getattr(calendar, "get_event", None)
        if cached_ids is not None and callable(get_event_fn):
            cal_id, ev_id = cached_ids
            try:
                raw_event = await get_event_fn(user_id=owner, calendar_id=cal_id, event_id=ev_id)
                if isinstance(raw_event, dict):
                    candidate = _schedule_copy(
                        {**raw_event, "calendar_id": raw_event.get("calendar_id") or cal_id},
                        held.account_email,
                    )
                    shaped_candidate = _event(candidate, owner, held.account_subject)
                    if shaped_candidate["id"] == ref.id:
                        matched_item = candidate
                        matched_shaped = shaped_candidate
            except Exception:  # noqa: BLE001 - fall back to civil-day scan when direct fetch misses
                matched_item = None
        if matched_item is None or matched_shaped is None:
            result = await schedule.today(
                user_id=owner,
                date=ref.date,
                time_zone=ref.time_zone,
                include_hidden_invitations=True,
            )
            events = result.get("events")
            if not isinstance(events, list):
                raise _refuse(502, "CALENDAR_INVALID_RESPONSE")
            for raw in events:
                item = _schedule_copy(raw, held.account_email)
                shaped = _event(item, owner, held.account_subject)
                if (
                    isinstance(item, dict)
                    and isinstance(item.get("calendar_id"), str)
                    and isinstance(item.get("id"), str)
                ):
                    remember_event_digest(
                        user_id=owner,
                        account_id=ref.account_id,
                        subject=held.account_subject,
                        digest=shaped["id"],
                        calendar_id=item["calendar_id"],
                        event_id=item["id"],
                    )
                if shaped["id"] == ref.id:
                    matched_item = item
                    matched_shaped = shaped
                    break
        await _admit(door)
        await read_login(calendar.connections.require_current)
        if matched_item is not None and matched_shaped is not None:
            item = matched_item
            shaped = matched_shaped
            raw_organizer = item.get("organizer")
            organizer: dict[str, Any] = raw_organizer if isinstance(raw_organizer, dict) else {}
            description = item.get("description")
            location = item.get("location")
            return {
                "event": shaped,
                "detail": {
                    "description": description[:4000] if isinstance(description, str) else None,
                    "location": location[:500] if isinstance(location, str) else None,
                    "organizer": _person({**organizer, "response_status": None}),
                    "attendees": [
                        person
                        for person in map(_person, (item.get("attendees") or [])[:_MAX_ATTENDEES])
                        if person
                    ],
                    # A list cut short here is as incomplete as one Google cut short.
                    "attendees_omitted": item.get("attendees_omitted") is True
                    or len(item.get("attendees") or []) > _MAX_ATTENDEES,
                    "html_link": _https(item.get("html_link"), hosts=("google.com",)),
                    "conference_url": _https(item.get("conference_url")),
                    "conference_name": item["conference_name"][:120]
                    if isinstance(item.get("conference_name"), str)
                    else None,
                    "is_recurring": bool(item.get("recurring_event_id")),
                },
            }
        raise _refuse(404, "CALENDAR_EVENT_NOT_FOUND")
    except HTTPException:
        raise
    except Exception as exc:
        raise _failure(exc) from None


register_calendar_read(
    router, "/calendar/schedule/today", ScheduleDay, run_schedule_today, max_body=_MAX_BODY
)
register_calendar_read(
    router, "/calendar/schedule/availability", FreeTime, run_free_time, max_body=_MAX_BODY
)


@router.post("/calendar/schedule/event")
@limiter.limit("120/minute")
async def calendar_schedule_event_route(
    request: Request,
    x_consent_token: str | None = Header(default=None, alias="X-Consent-Token"),
    authorization: str | None = Header(default=None),
) -> JSONResponse:
    door = await _door(x_consent_token, authorization)
    await _admit(door)
    ref = await calendar_body(request, ScheduleEvent, max_body=_MAX_BODY)
    return JSONResponse(await run_schedule_event(ref, **door), headers=_HEADERS)
