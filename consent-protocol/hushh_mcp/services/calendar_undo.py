"""The reverse of a Calendar change, prepared the moment that change succeeds.

Undo is an ordinary sealed proposal: single use, short-lived, and tied to the same owner, account
and login. Nothing runs until the owner taps it, and it runs only while the event is still the
way the change left it.
"""

from __future__ import annotations

import hashlib
import json
import logging
from typing import TYPE_CHECKING, Any

from hushh_mcp.services import calendar_proposal_options as options
from hushh_mcp.services import google_calendar_booking as booking
from hushh_mcp.services.google_connection_service import GoogleConnectionError

if TYPE_CHECKING:
    from hushh_mcp.services.google_calendar_service import GoogleCalendarService

logger = logging.getLogger(__name__)

_TEXT_LIMITS = {"summary": 512, "description": 8000, "location": 1024}
# What a new copy of a cancelled event must keep, besides its reviewed details.
_KEPT_FIELDS = ("visibility", "transparency", "colorId", "reminders")


def _mapping(value: object) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _guests(event: dict[str, Any]) -> list[str]:
    return [
        str(item["email"]).strip().lower()
        for item in event.get("attendees") or []
        if isinstance(item, dict) and item.get("email") and item.get("self") is not True
    ]


def _conference_kind(event: dict[str, Any]) -> str | None:
    conference = _mapping(event.get("conferenceData"))
    solution = _mapping(_mapping(conference.get("conferenceSolution")).get("key"))
    request = _mapping(_mapping(conference.get("createRequest")).get("conferenceSolutionKey"))
    kind = solution.get("type") or request.get("type")
    if kind:
        return str(kind)
    if event.get("hangoutLink"):
        return "hangoutsMeet"
    return "other" if conference else None


def can_be_undone(action: str, plan: dict[str, Any], event: dict[str, Any] | None) -> bool:
    """Whether the reverse would really put things back. ``event`` is how it is now."""
    if action == "create":
        return True
    event = event or {}
    if any(len(str(event.get(field) or "")) > limit for field, limit in _TEXT_LIMITS.items()):
        return False
    if action == "reschedule":
        # A Meet link cannot be taken off again, and an event with no title has none to restore.
        return not plan.get("add_meet_link") and bool(event.get("summary") or "title" not in plan)
    return (
        _mapping(event.get("organizer")).get("self") is True
        and event.get("eventType") in (None, "default")
        and not event.get("recurrence")
        and not event.get("attachments")
        and not event.get("attendeesOmitted")
        and _conference_kind(event) in (None, "hangoutsMeet")
    )


def _state_of(event: dict[str, Any]) -> str:
    """What the owner would see. Google also edits an event itself, for example to add its Meet
    link, so its version tag alone would refuse an Undo nobody else got in the way of."""
    try:
        times = [booking._event_time(event[key]).isoformat() for key in ("start", "end")]
    except (KeyError, TypeError, ValueError):
        raise _changed() from None
    fields = [
        event.get("id"),
        event.get("status") == "cancelled",
        times,
        [str(event.get(key) or "") for key in _TEXT_LIMITS],
        sorted(_guests(event)),
        sorted(event.get("recurrence") or []),
    ]
    return hashlib.sha256(json.dumps(fields).encode()).hexdigest()


def _changed() -> GoogleConnectionError:
    return GoogleConnectionError(
        "This event changed after that, so nothing was undone.",
        status_code=409,
        reason_code="calendar_undo_out_of_date",
    )


def is_undo(plan: dict[str, Any]) -> bool:
    return bool(plan.get("undo_of"))


def require_unchanged(plan: dict[str, Any], event: dict[str, Any]) -> None:
    if _state_of(event) != plan.get("undo_state"):
        raise _changed()


def _window(event: dict[str, Any], zone: str) -> dict[str, Any]:
    start, end = _mapping(event.get("start")), _mapping(event.get("end"))
    if start.get("date"):
        window = options.all_day_window(start["date"], end.get("date"), zone)
        return {"start_at": window["start_at"], "end_at": window["end_at"]}
    return {"start_at": start.get("dateTime"), "end_at": end.get("dateTime")}


def _reverse(
    action: str, plan: dict[str, Any], before: dict[str, Any], after: dict[str, Any]
) -> tuple[str, dict[str, Any]]:
    target = booking.target_fields(plan)
    told = bool(plan.get("send_updates"))
    if action == "create":
        return "cancel", {
            **target,
            "event_id": after["id"],
            "send_updates": told and bool(_guests(after)),
        }
    start = _mapping(before.get("start"))
    zone = str(start.get("timeZone") or plan.get("time_zone") or "UTC")
    guests = _guests(before)
    if action == "cancel":
        dates = (
            {"start_date": start["date"], "end_date": _mapping(before.get("end")).get("date")}
            if start.get("date")
            else _window(before, zone)
        )
        return "create", {
            "account_id": target["account_id"],
            "calendar_id": "primary",
            "title": before.get("summary") or "Untitled event",
            "description": before.get("description") or "",
            "location": before.get("location") or "",
            "attendees": guests,
            "time_zone": zone,
            "send_updates": told and bool(guests),
            **dates,
        }
    payload: dict[str, Any] = {
        **target,
        "event_id": before["id"],
        "time_zone": zone,
        # Putting back something only the owner sees, like a reminder, is not news to guests.
        "send_updates": told
        and bool({*guests, *_guests(after)})
        and _state_of(before) != _state_of(after),
        **_window(before, zone),
    }
    for field, source in (("summary", "title"), ("description",) * 2, ("location",) * 2):
        if (before.get(field) or "") != (after.get(field) or ""):
            payload[source] = before.get(field) or ""
    if sorted(guests) != sorted(_guests(after)):
        payload["attendees"] = [
            str(item["email"]) for item in before.get("attendees") or [] if item.get("email")
        ]
    return "reschedule", payload


async def prepare_undo(
    calendar: GoogleCalendarService,
    *,
    user_id: str,
    proposal_id: str,
    action: str,
    plan: dict[str, Any],
    before: dict[str, Any] | None,
    after: dict[str, Any],
) -> dict[str, Any] | None:
    """The one-tap way back, or None. A change that worked never fails because of this."""
    if not plan.get("offer_undo") or is_undo(plan) or not can_be_undone(action, plan, before):
        return None
    if before == after:
        return None  # The event already was what the owner asked for.
    if plan.get("linked_gmail_reply"):
        return None  # The email that went with it cannot be taken back.
    try:
        before = before or {}
        reverse, payload = _reverse(action, plan, before, after)
        undo = calendar._validate_plan(action=reverse, payload=payload)
        undo |= {"connection_binding": list(plan["connection_binding"]), "undo_of": proposal_id}
        if reverse == "create":
            undo["conflicts"] = []
            undo["meeting_type"] = "google_meet" if _conference_kind(before) else "phone"
            undo["kept_fields"] = {key: before[key] for key in _KEPT_FIELDS if before.get(key)}
        else:
            booking.review_event(undo, after)
            undo["undo_state"] = _state_of(after)
            undo["current_event"] = calendar._event_summary(after)
            if reverse == "reschedule":
                calendar._stage_reschedule(undo, after)
                if "reminders" in plan and isinstance(before.get("reminders"), dict):
                    undo["reminders"] = before["reminders"]
        undo_id, expires_at = await calendar.proposals.issue(
            user_id=user_id,
            action=reverse,
            plan=options.seal_review_plan(action=reverse, plan=undo),
            expected_etag=str(after.get("etag") or "") or None,
        )
    except Exception as exc:  # noqa: BLE001 - the change itself already succeeded
        logger.warning("calendar_undo outcome=unavailable reason=%s", type(exc).__name__)
        return None
    return {
        "proposal_id": undo_id,
        "action": reverse,
        "expires_at": expires_at.isoformat(),
        "tells_guests": bool(undo["send_updates"]),
    }


__all__ = ["can_be_undone", "is_undo", "prepare_undo", "require_unchanged"]
