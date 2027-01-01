"""Whether a Calendar write emails guests: once for a change they can see, and never otherwise.

Google emails every guest about any write marked ``sendUpdates=all``, even one that sends back
exactly what the event already holds. So a write first drops what is already true, and only a
change a guest can see, on an event that has guests, asks Google to tell them.
"""

from __future__ import annotations

from datetime import UTC, date, datetime
from typing import Any, Literal
from zoneinfo import ZoneInfo

_TEXT = ("summary", "description", "location")
# Kept on the owner's copy or in One's own records. Any other field counts as one guests can see.
_OWNER_ONLY = frozenset({"reminders", "extendedProperties"})


def event_time(value: dict[str, Any]) -> date | datetime:
    """The day or the exact instant one end of an event names, however it is written."""
    if "date" in value and "dateTime" not in value:
        return date.fromisoformat(value["date"])
    if "date" in value:
        raise ValueError("Ambiguous event time")
    moment = datetime.fromisoformat(value["dateTime"])
    if moment.tzinfo is None:
        zone = ZoneInfo(value["timeZone"])
        local = moment.replace(tzinfo=zone)
        if local.utcoffset() != local.replace(fold=1).utcoffset():
            raise ValueError("Ambiguous or nonexistent local time")
        moment = local
    return moment.astimezone(UTC)


def _same_window(patch: dict[str, Any], event: dict[str, Any]) -> bool:
    try:
        return all(event_time(patch[key]) == event_time(event[key]) for key in ("start", "end"))
    except (KeyError, TypeError, ValueError):
        return False  # Unreadable is not the same as unchanged.


def _reminders(value: Any) -> Any:
    try:
        return bool(value.get("useDefault")), sorted(
            (item["method"], item["minutes"]) for item in value.get("overrides") or []
        )
    except (AttributeError, KeyError, TypeError):
        return None


def only_changes(patch: dict[str, Any], event: dict[str, Any]) -> dict[str, Any]:
    """The patch without the fields the event already holds. Empty means there is nothing to do."""
    same = {key for key in _TEXT if key in patch and (patch[key] or "") == (event.get(key) or "")}
    if "start" in patch and _same_window(patch, event):
        same |= {"start", "end"}
    if "reminders" in patch:
        held = _reminders(event.get("reminders"))
        if held is not None and held == _reminders(patch["reminders"]):
            same.add("reminders")
    return {key: value for key, value in patch.items() if key not in same}


def event_guest_status(event: Any) -> Literal["guestless", "has_guests", "unknown"]:
    """Classify the Google-returned event's guest presence without trusting a proposal.

    Returns:
    - ``"guestless"`` ONLY when the returned event proves ``organizer.self is True``,
      ``attendeesOmitted`` is not set, and zero non-self attendees are present.
    - ``"has_guests"`` when another organizer or any non-self attendee is present.
    - ``"unknown"`` when the event, organizer, or attendee list is missing, malformed,
      null, or truncated (``attendeesOmitted=True``).
    """
    if not isinstance(event, dict) or not event:
        return "unknown"
    if event.get("attendeesOmitted"):
        return "unknown"
    organizer = event.get("organizer")
    if not isinstance(organizer, dict):
        return "unknown"
    if organizer.get("self") is not True:
        if organizer.get("email"):
            return "has_guests"
        return "unknown"
    if "attendees" not in event:
        return "guestless"
    attendees = event["attendees"]
    if not isinstance(attendees, list):
        return "unknown"
    for item in attendees:
        if not isinstance(item, dict):
            return "unknown"
        if item.get("self") is not True:
            return "has_guests"
    return "guestless"


def _has_guests(event: dict[str, Any]) -> bool:
    if event.get("attendeesOmitted"):
        return True
    organizer = event.get("organizer") or {}
    if organizer.get("email") and organizer.get("self") is not True:
        return True  # Someone else's meeting: they are waiting to hear, even with guests hidden.
    return any(
        isinstance(item, dict) and item.get("email") and item.get("self") is not True
        for item in event.get("attendees") or []
    )


def send_updates(
    allowed: object, event: dict[str, Any], patch: dict[str, Any] | None = None
) -> str:
    """Google's ``sendUpdates`` value for one write. ``patch`` is None for a create or a cancel."""
    seen = patch is None or not patch.keys() <= _OWNER_ONLY
    reached = _has_guests(event) or _has_guests(patch or {})
    return "all" if allowed and seen and reached else "none"


__all__ = ["event_guest_status", "event_time", "only_changes", "send_updates"]
