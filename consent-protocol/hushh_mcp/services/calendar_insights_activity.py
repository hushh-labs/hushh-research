"""Calendar-only owner workspace reads shared by the hub and private custody."""

from __future__ import annotations

import hashlib
import json
from collections.abc import Callable
from datetime import UTC, date, datetime, timedelta
from typing import Any, Literal

from hushh_mcp.services.calendar_insights_memory import (
    confirmed_change,
    event_revision,
    insights_memory,
)
from hushh_mcp.services.calendar_insights_service import CalendarInsightsService
from hushh_mcp.services.calendar_schedule_service import day_window

Mode = Literal["activity", "history"]
HISTORY_DAYS = 90


def activity_event(
    event: dict[str, Any], *, event_id: str, calendar_id: str, private: bool, owner: str = ""
) -> dict[str, Any]:
    # The private route names the event and its calendar with subject-bound references.
    # Keep provider identifiers and fields unrelated to this view inside that boundary.
    attendees = event.get("attendees") or []
    uid = event.get("ical_uid")
    occurrence = event.get("original_start_time") or event.get("start") or {}
    instant = occurrence.get("dateTime")
    if instant:
        try:
            parsed = datetime.fromisoformat(instant)
            instant = parsed.astimezone(UTC).isoformat() if parsed.tzinfo else None
        except (TypeError, ValueError):
            instant = None
    if not instant:
        instant = occurrence.get("date")
    occurrence_ref = (
        hashlib.sha256(json.dumps([owner, uid, instant]).encode()).hexdigest()
        if uid and instant
        else None
    )
    return {
        "id": event_id,
        "calendar_id": calendar_id,
        **{
            key: event.get(key)
            for key in ("title", "start", "end", "status", "event_type", "transparency")
        },
        "original_start_time": event.get("original_start_time"),
        "ical_uid": None if private else uid,
        "occurrence_ref": occurrence_ref,
        "is_focus_block": event.get("is_focus_block") is True,
        "can_edit": bool(
            event.get("is_organizer")
            and not event.get("recurrence")
            and not event.get("attendees_omitted")
            and event.get("event_type") in (None, "default")
        ),
        "revision": event_revision(event.get("etag")),
        "attendee_count": sum(
            1 for person in attendees if isinstance(person, dict) and not person.get("resource")
        ),
        "has_agenda": bool(str(event.get("description") or "").strip()),
        "attendees": [
            {key: person.get(key) for key in ("email", "display_name", "self", "response_status")}
            for person in attendees[:100]
            if isinstance(person, dict) and not person.get("resource")
        ],
    }


async def read_activity(
    service: CalendarInsightsService,
    *,
    owner: str,
    day: str,
    zone: str,
    mode: Mode,
    offset: int,
    present: Callable[[dict[str, Any]], dict[str, Any]],
) -> dict[str, Any]:
    binding = await service.schedule._read_binding(owner)
    today = date.fromisoformat(day)
    history = mode == "history"
    if history:
        last = today - timedelta(days=offset * HISTORY_DAYS)
        first = last - timedelta(days=HISTORY_DAYS - 1)
    else:
        monday = today - timedelta(days=today.weekday())
        first = monday - timedelta(days=7)
        last = max(monday + timedelta(days=6), today + timedelta(days=7))
    start, _ = day_window(first.isoformat(), zone)
    _, end = day_window(last.isoformat(), zone)
    if history:
        end = min(end, datetime.now(UTC))
    events, complete = (
        await service.events(
            user_id=owner, start=start, end=end, show_deleted=history, canonical_primary=True
        )
        if start < end
        else ([], True)
    )
    by_key = {
        (event["calendar_id"], event["id"]): event
        for event in events
        if event.get("id") and event.get("calendar_id")
    }
    complete_memory = True
    try:
        memory = await insights_memory(service.calendar, owner, service.account_id, binding)
        records = await memory.read()
    except Exception:  # Calendar access and archive storage can fail independently.
        records = []
        complete_memory = False
    outcomes, changes = {}, {}
    for record in records:
        key = record["calendar_id"], record["event_id"]
        if record["kind"] == "outcome":
            outcomes[key] = record.get("text")
        elif record["kind"] == "change" and not history:
            changes.setdefault(key, []).append(record)
        elif history and record["kind"] == "cancellation" and record.get("event"):
            snapshot = record["event"]
            stamp = (snapshot.get("start") or {}).get("dateTime")
            if (
                stamp
                and start <= datetime.fromisoformat(stamp)
                and (datetime.fromisoformat(stamp) < end or offset == 0)
            ):
                current = by_key.get(key)
                if (current is None and not record.get("pending")) or (
                    current and current.get("status") == "cancelled"
                ):
                    by_key[key] = {
                        **snapshot,
                        "id": key[1],
                        "calendar_id": key[0],
                        "status": "cancelled",
                        "cancel_reason": record.get("reason"),
                    }
    await service.calendar._check_read_binding(owner, binding)
    rows = []
    for key, event in by_key.items():
        row = present(event)
        if history:
            row.update(outcome=outcomes.get(key), cancel_reason=event.get("cancel_reason"))
        else:
            change = next(
                (
                    entry
                    for entry in changes.get(key, [])
                    if confirmed_change(entry, row.get("revision"), event)
                ),
                None,
            )
            if change:
                row["change"] = {
                    "start_at": change["start_at"],
                    "end_at": change["end_at"],
                    "agent": change["agent"],
                    "changed_at": change["changed_at"],
                }
        rows.append(row)
    return {
        "account_id": service.account_id,
        "events": rows,
        "memory_complete": complete_memory,
        "complete": complete,
        "next_offset": offset + 1 if history and first.year > 1900 and offset < 1199 else None,
    }


async def save_meeting_outcome(
    service: CalendarInsightsService,
    *,
    owner: str,
    day: str,
    zone: str,
    text: str,
    matches: Callable[[dict[str, Any]], bool],
) -> dict[str, str]:
    from hushh_mcp.services.calendar_invitations import event_bounds
    from hushh_mcp.services.google_connection_contract import GoogleConnectionError

    note = " ".join(text.split())
    if not note or len(note) > 320:
        raise GoogleConnectionError("Enter a one-line meeting outcome.", status_code=422)
    binding = await service.schedule._read_binding(owner)
    start, end = day_window(day, zone)
    events, _ = await service.events(user_id=owner, start=start, end=end, canonical_primary=True)
    for event in events:
        if not matches(event) or event.get("status") == "cancelled":
            continue
        try:
            _, finish = event_bounds(event, zone)
        except (TypeError, ValueError, KeyError):
            continue
        if finish > datetime.now(UTC):
            continue
        memory = await insights_memory(service.calendar, owner, service.account_id, binding)
        await service.calendar._check_read_binding(owner, binding)
        await memory.put(
            "outcome", calendar_id=event["calendar_id"], event_id=event["id"], fields={"text": note}
        )
        return {"outcome": note}
    raise GoogleConnectionError("That completed meeting is unavailable.", status_code=409)
