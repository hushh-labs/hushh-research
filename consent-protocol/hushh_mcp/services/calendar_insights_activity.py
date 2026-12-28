"""Calendar-only owner workspace reads shared by the hub and private custody."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
from collections.abc import Callable
from datetime import UTC, date, datetime, timedelta
from typing import Any, Literal

from hushh_mcp.services.calendar_insights_memory import (
    HISTORY_LOADING,
    CalendarInsightsMemory,
    confirmed_change,
    event_revision,
    insights_memory,
)
from hushh_mcp.services.calendar_insights_service import CalendarInsightsService
from hushh_mcp.services.calendar_schedule_service import day_window
from hushh_mcp.services.google_connection_contract import GoogleConnectionError

logger = logging.getLogger(__name__)
_MEMORY_READ_ATTEMPTS = 2
_MEMORY_RETRY_DELAY_S = 0.15

Mode = Literal["activity", "archive"]


def _classify_attachment_kind(item: dict[str, Any]) -> str:
    mime = str(item.get("mime_type") or item.get("mimeType") or "").lower()
    title = str(item.get("title") or "").lower()
    if "transcript" in title:
        return "transcript"
    if mime.startswith("video/") or "recording" in title:
        return "recording"
    if (
        mime in {"application/vnd.google-apps.document", "text/plain", "text/markdown"}
        or "notes by gemini" in title
        or "meeting notes" in title
        or "notes" in title
    ):
        return "notes"
    return "shared"


def _event_attachments(event: dict[str, Any], *, private: bool) -> list[dict[str, Any]]:
    raw = event.get("artifact_refs") or event.get("attachments") or []
    result: list[dict[str, Any]] = []
    for item in raw[:20]:
        if not isinstance(item, dict):
            continue
        title = str(item.get("title") or "").strip()[:200]
        mime = str(item.get("mime_type") or item.get("mimeType") or "").strip()[:120]
        file_url = str(item.get("file_url") or item.get("fileUrl") or "").strip()[:500]
        file_id = str(item.get("file_id") or item.get("fileId") or "").strip()[:200]
        if not (title or file_url or file_id):
            continue
        entry: dict[str, Any] = {
            "kind": _classify_attachment_kind(item),
            "title": title or "Shared file",
            "mime_type": mime or None,
        }
        if file_url.startswith("https://"):
            entry["file_url"] = file_url
        if not private and file_id:
            entry["file_id"] = file_id
        result.append(entry)
    return result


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
    attachments = _event_attachments(event, private=private)
    description = str(event.get("description") or "").strip()
    conference_url = str(event.get("conference_url") or "").strip()
    location = str(event.get("location") or "").strip()
    organizer = event.get("organizer")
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
        "has_agenda": bool(description),
        **({"description": description[:1200]} if description else {}),
        **({"location": location[:300]} if location else {}),
        **(
            {"conference_url": conference_url[:500]}
            if conference_url.startswith("https://")
            else {}
        ),
        **({"attachments": attachments} if attachments else {}),
        # Who to ask for a meeting's notes or recording; the same kind of address as an attendee.
        **(
            {"organizer": {key: organizer.get(key) for key in ("email", "displayName", "self")}}
            if isinstance(organizer, dict)
            else {}
        ),
        "attendees": [
            {key: person.get(key) for key in ("email", "display_name", "self", "response_status")}
            for person in attendees[:100]
            if isinstance(person, dict) and not person.get("resource")
        ],
    }


async def _cancellation_receipts(
    service: CalendarInsightsService, memory: CalendarInsightsMemory
) -> list[dict[str, Any]]:
    if memory.private:
        from hushh_mcp.services.pod_action_proposals import pod_action_proposals

        rows: list[dict[str, Any]] = await pod_action_proposals().calendar_cancellations(
            owner_id=memory.owner, account_id=memory.account, account_subject=memory.subject
        )
        return rows
    reader = getattr(service.calendar.proposals, "calendar_cancellations", None)
    if not callable(reader):
        return []
    result: list[dict[str, Any]] = await reader(
        user_id=memory.owner, account_id=memory.account, subject=memory.subject
    )
    return result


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
    from hushh_mcp.services.calendar_meeting_history import calendar_history

    binding = await service.schedule._read_binding(owner)

    async def read_memory() -> tuple[CalendarInsightsMemory | None, list[dict[str, Any]], bool]:
        current_binding = binding
        for attempt in range(_MEMORY_READ_ATTEMPTS):
            try:
                memory = await insights_memory(
                    service.calendar, owner, service.account_id, current_binding
                )
                return memory, await memory.read(), True
            except GoogleConnectionError as exc:
                if exc.reason_code == HISTORY_LOADING:
                    return None, [], False  # Still reading; the next visit has it.
                # A private pod without optional commit-log persistence configured has no
                # stored change receipts; that is not a degraded Google Calendar read.
                if exc.status_code == 503 and "storage is unavailable" in str(exc):
                    return None, [], True
                if attempt + 1 < _MEMORY_READ_ATTEMPTS:
                    logger.warning(
                        "calendar.insights.memory_read_retry account=%s status=%s attempt=%d",
                        service.account_id,
                        exc.status_code,
                        attempt + 1,
                    )
                    await asyncio.sleep(_MEMORY_RETRY_DELAY_S)
                    try:
                        current_binding = await service.schedule._read_binding(owner)
                    except Exception:  # noqa: BLE001
                        pass
                    continue
                logger.warning(
                    "calendar.insights.memory_read_failed account=%s status=%s",
                    service.account_id,
                    exc.status_code,
                )
                return None, [], False
            except Exception as exc:  # Calendar access and archive storage can fail independently.
                if attempt + 1 < _MEMORY_READ_ATTEMPTS:
                    logger.warning(
                        "calendar.insights.memory_read_retry account=%s err=%s attempt=%d",
                        service.account_id,
                        type(exc).__name__,
                        attempt + 1,
                    )
                    await asyncio.sleep(_MEMORY_RETRY_DELAY_S)
                    continue
                logger.warning(
                    "calendar.insights.memory_read_failed account=%s err=%s",
                    service.account_id,
                    type(exc).__name__,
                )
                return None, [], False
        return None, [], False

    if mode == "archive":
        saved: dict[str, Any] = {"records": [], "memory_complete": True, "outcomes": {}}

        async def settle() -> tuple[list[dict[str, Any]], bool]:
            # Notes and cancellation receipts load beside the Google pages, not before them.
            memory, records, saved["memory_complete"] = await read_memory()
            saved["records"] = records
            saved["outcomes"] = {
                (record["calendar_id"], record["event_id"]): record.get("text")
                for record in records
                if record["kind"] == "outcome"
            }
            if memory is None:
                return [], True
            try:
                return await _cancellation_receipts(service, memory), True
            except Exception:
                # Google history was read independently. Keep the receipt gap visible
                # to cache consumers without reporting a failed Calendar grant.
                saved["memory_complete"] = False
                return [], True

        def archive_row(event: dict[str, Any]) -> dict[str, Any]:
            return {
                **present(event),
                "outcome": saved["outcomes"].get((event["calendar_id"], event["id"])),
            }

        result = await calendar_history(
            service.schedule,
            owner=owner,
            binding=binding,
            day=day,
            zone=zone,
            query="",
            offset=offset,
            receipts=[],
            present=archive_row,
            canonical_primary=True,
            pending_receipts=settle(),
        )
        memory_complete = saved["memory_complete"]
        rows, complete, next_offset = result["meetings"], result["complete"], result["next_offset"]
    else:
        today = date.fromisoformat(day)
        monday = today - timedelta(days=today.weekday())
        start, _ = day_window((monday - timedelta(days=7)).isoformat(), zone)
        _, end = day_window(
            max(monday + timedelta(days=6), today + timedelta(days=7)).isoformat(), zone
        )
        (_, records, memory_complete), (events, complete) = await asyncio.gather(
            read_memory(),
            service.events(user_id=owner, start=start, end=end, canonical_primary=True),
        )
        changes: dict[tuple[str, str], list[dict[str, Any]]] = {}
        for record in records:
            if record["kind"] == "change":
                key = record["calendar_id"], record["event_id"]
                changes.setdefault(key, []).append(record)
        rows, next_offset = [], None
        for event in events:
            if not event.get("id") or not event.get("calendar_id"):
                continue
            row = present(event)
            change = next(
                (
                    entry
                    for entry in changes.get((event["calendar_id"], event["id"]), [])
                    if confirmed_change(entry, row.get("revision"), event)
                ),
                None,
            )
            if change:
                row["change"] = {
                    key: change[key] for key in ("start_at", "end_at", "agent", "changed_at")
                }
            rows.append(row)
    await service.calendar._check_read_binding(owner, binding)
    return {
        "account_id": service.account_id,
        "events": rows,
        "memory_complete": memory_complete,
        "complete": complete,
        **({"page_limited": True} if mode == "archive" and result.get("page_limited") else {}),
        "next_offset": next_offset,
    }


async def read_activity_combined(
    service: CalendarInsightsService,
    *,
    owner: str,
    day: str,
    zone: str,
    offset: int,
    present: Callable[[dict[str, Any]], dict[str, Any]],
) -> dict[str, Any]:
    """Read both activity and archive slices in one request sharing memory and read cache."""
    from hushh_mcp.services.calendar_meeting_history import calendar_history

    binding = await service.schedule._read_binding(owner)

    async def read_memory_once() -> tuple[
        CalendarInsightsMemory | None, list[dict[str, Any]], bool
    ]:
        current_binding = binding
        for attempt in range(_MEMORY_READ_ATTEMPTS):
            try:
                memory = await insights_memory(
                    service.calendar, owner, service.account_id, current_binding
                )
                return memory, await memory.read(), True
            except GoogleConnectionError as exc:
                if exc.reason_code == HISTORY_LOADING:
                    return None, [], False
                if exc.status_code == 503 and "storage is unavailable" in str(exc):
                    return None, [], True
                if attempt + 1 < _MEMORY_READ_ATTEMPTS:
                    await asyncio.sleep(_MEMORY_RETRY_DELAY_S)
                    try:
                        current_binding = await service.schedule._read_binding(owner)
                    except Exception:  # noqa: BLE001
                        pass
                    continue
                return None, [], False
            except Exception:  # noqa: BLE001
                if attempt + 1 < _MEMORY_READ_ATTEMPTS:
                    await asyncio.sleep(_MEMORY_RETRY_DELAY_S)
                    continue
                return None, [], False
        return None, [], False

    memory_task = asyncio.create_task(read_memory_once())
    saved: dict[str, Any] = {"memory_complete": True, "outcomes": {}}

    async def settle_receipts() -> tuple[list[dict[str, Any]], bool]:
        memory, records, saved["memory_complete"] = await memory_task
        saved["outcomes"] = {
            (record["calendar_id"], record["event_id"]): record.get("text")
            for record in records
            if record["kind"] == "outcome"
        }
        if memory is None:
            return [], True
        try:
            return await _cancellation_receipts(service, memory), True
        except Exception:  # noqa: BLE001
            saved["memory_complete"] = False
            return [], True

    def archive_row(event: dict[str, Any]) -> dict[str, Any]:
        return {
            **present(event),
            "outcome": saved["outcomes"].get((event["calendar_id"], event["id"])),
        }

    today = date.fromisoformat(day)
    monday = today - timedelta(days=today.weekday())
    start, _ = day_window((monday - timedelta(days=7)).isoformat(), zone)
    _, end = day_window(
        max(monday + timedelta(days=6), today + timedelta(days=7)).isoformat(), zone
    )

    (
        (_, records, memory_complete),
        (activity_events, activity_complete),
        archive_result,
    ) = await asyncio.gather(
        memory_task,
        service.events(user_id=owner, start=start, end=end, canonical_primary=True),
        calendar_history(
            service.schedule,
            owner=owner,
            binding=binding,
            day=day,
            zone=zone,
            query="",
            offset=offset,
            receipts=[],
            present=archive_row,
            canonical_primary=True,
            pending_receipts=settle_receipts(),
        ),
    )
    changes: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for record in records:
        if record["kind"] == "change":
            key = record["calendar_id"], record["event_id"]
            changes.setdefault(key, []).append(record)
    activity_rows: list[dict[str, Any]] = []
    for event in activity_events:
        if not event.get("id") or not event.get("calendar_id"):
            continue
        row = present(event)
        change = next(
            (
                entry
                for entry in changes.get((event["calendar_id"], event["id"]), [])
                if confirmed_change(entry, row.get("revision"), event)
            ),
            None,
        )
        if change:
            row["change"] = {
                key: change[key] for key in ("start_at", "end_at", "agent", "changed_at")
            }
        activity_rows.append(row)

    await service.calendar._check_read_binding(owner, binding)
    return {
        "account_id": service.account_id,
        "activity": {
            "account_id": service.account_id,
            "events": activity_rows,
            "memory_complete": memory_complete,
            "complete": activity_complete,
            "next_offset": None,
        },
        "archive": {
            "account_id": service.account_id,
            "events": archive_result["meetings"],
            "memory_complete": saved["memory_complete"],
            "complete": archive_result["complete"],
            **({"page_limited": True} if archive_result.get("page_limited") else {}),
            "next_offset": archive_result["next_offset"],
        },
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
