"""What a list of calendar events says about the owner's time, worked out by code.

Whether two meetings clash, or a guest declined, is a fact of the calendar. The model is
given the answer and never asked to compare times itself.
"""

from __future__ import annotations

from collections.abc import Iterable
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
    mine = next((p for p in event.get("attendees") or () if p.get("self") is True), {})
    return str(event.get("self_response_status") or mine.get("response_status") or "")


def takes_time(event: dict[str, Any]) -> bool:
    """Whether the owner is expected there: not cancelled, declined or marked as free."""
    return (
        event.get("status") != "cancelled"
        and event.get("transparency") != "transparent"
        and event.get("event_type") not in _NOT_MEETINGS
        and own_reply(event) != "declined"
    )


def same_events_once(events: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
    """One meeting read from two of the owner's calendars is one meeting."""
    once: dict[Any, dict[str, Any]] = {}
    for event in events:
        if isinstance(event, dict):
            title = str(event.get("title") or event.get("summary") or "").casefold().strip()
            when = event_span(event) or (str(event.get("start")), str(event.get("end")))
            once.setdefault((title, *when), event)
    return list(once.values())


def clashes(events: Iterable[dict[str, Any]]) -> list[tuple[dict[str, Any], dict[str, Any]]]:
    """Every pair of the owner's timed events that run at the same time."""
    timed = [
        (span, event)
        for event in same_events_once(events)
        if takes_time(event) and (span := event_span(event))
    ]
    rows = sorted(timed, key=lambda row: row[0])
    return [
        (one, other)
        for index, (span, one) in enumerate(rows)
        for later, other in rows[index + 1 :]
        if later[0] < span[1]
    ]


__all__ = ["clashes", "event_span", "own_reply", "same_events_once", "takes_time"]
