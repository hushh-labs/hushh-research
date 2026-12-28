"""What a list of calendar events says about the owner's time, worked out by code.

Whether two meetings clash, or a guest declined, is a fact of the calendar. The model is
given the answer and never asked to compare times itself.
"""

from __future__ import annotations

from collections.abc import Callable, Iterable
from datetime import datetime
from typing import Any

Interval = tuple[datetime, datetime]
# Calendar entries that mark a day or a place and are not a meeting.
_NOT_MEETINGS = frozenset({"birthday", "fromGmail", "workingLocation"})


def _instant(value: Any) -> datetime | None:
    raw = value.get("dateTime") if isinstance(value, dict) else value
    if not isinstance(raw, str) or "T" not in raw:
        return None
    try:
        parsed = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else None


def event_span(event: dict[str, Any]) -> Interval | None:
    """When a timed event runs, or None for one that lasts all day or has no readable time."""
    start = _instant(event.get("start") or event.get("start_at"))
    end = _instant(event.get("end") or event.get("end_at"))
    return (start, end) if start and end and start < end else None


def own_reply(event: dict[str, Any]) -> str:
    """The owner's answer to an invitation, or an empty string for their own event."""
    mine: dict[str, Any] = next(
        (p for p in event.get("attendees") or () if p.get("self") is True), {}
    )
    return str(event.get("self_response_status") or mine.get("response_status") or "")


def takes_time(event: dict[str, Any]) -> bool:
    """Whether the owner is expected there: not cancelled, declined or marked as free."""
    return (
        event.get("status") != "cancelled"
        and event.get("transparency") != "transparent"
        and event.get("event_type") not in _NOT_MEETINGS
        and own_reply(event) != "declined"
    )


def _occurrence(event: dict[str, Any]) -> tuple[Any, ...] | None:
    # A series shares its UID. A moved instance keeps its original start.
    start = event.get("original_start_time") or event.get("start") or event.get("start_at")
    when = _instant(start)
    day = start.get("date") if isinstance(start, dict) else None
    if not when and not (isinstance(day, str) and day):
        return None
    uid = event.get("ical_uid")
    if isinstance(uid, str) and uid.strip():
        return ("uid", uid, when or day)
    # Provider IDs are local to a calendar, unlike an iCalendar UID.
    identifier = event.get("id") or event.get("event_id")
    account = event.get("account_id")
    calendar = event.get("calendar_id") or "primary"
    if all(isinstance(v, str) and v.strip() for v in (account, calendar, identifier)):
        return ("id", account, calendar, identifier, when or day)
    return None


def on_schedule(event: dict[str, Any]) -> bool:
    """Whether it belongs in a view of the owner's days: not cancelled, not declined."""
    return (
        event.get("status") != "cancelled"
        and event.get("event_type") != "workingLocation"
        and own_reply(event) != "declined"
    )


def next_meeting(events: Iterable[dict[str, Any]], now: datetime) -> list[dict[str, Any]]:
    """The owner's meetings from now on, the next one first.

    A meeting is any event with a time that has not ended and that the owner has not declined.
    One with no guests counts, and so does one happening now. An all-day event never does.
    """
    ahead = [
        (span, event)
        for event in same_events_once(events, keep=on_schedule)
        if event.get("event_type") not in _NOT_MEETINGS
        and (span := event_span(event))
        and span[1] > now
    ]
    return [event for _, event in sorted(ahead, key=lambda row: row[0])]


def same_events_once(
    events: Iterable[dict[str, Any]], keep: Callable[[dict[str, Any]], bool] = takes_time
) -> list[dict[str, Any]]:
    """Keep participating occurrences, including every row whose identity is uncertain."""
    seen = set()
    kept = []
    for event in events:
        if not isinstance(event, dict) or not keep(event):
            continue
        key = _occurrence(event)
        if key is not None:
            if key in seen:
                continue
            seen.add(key)
        kept.append(event)
    return kept


def clashes(events: Iterable[dict[str, Any]]) -> list[tuple[dict[str, Any], dict[str, Any]]]:
    """Every pair of the owner's timed events that run at the same time."""
    timed = [(span, event) for event in same_events_once(events) if (span := event_span(event))]
    rows = sorted(timed, key=lambda row: row[0])
    return [
        (one, other)
        for index, (span, one) in enumerate(rows)
        for later, other in rows[index + 1 :]
        if later[0] < span[1]
    ]


__all__ = [
    "clashes",
    "event_span",
    "next_meeting",
    "on_schedule",
    "own_reply",
    "same_events_once",
    "takes_time",
]
