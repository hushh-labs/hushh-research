"""Bounded Calendar-only history with optional account-bound cancellation receipts."""

from __future__ import annotations

import asyncio
import re
from collections.abc import Awaitable, Callable
from datetime import UTC, date, datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo

from hushh_mcp.services.calendar_invitations import event_bounds
from hushh_mcp.services.calendar_schedule_service import CalendarScheduleService, day_window
from hushh_mcp.services.google_connection_contract import GoogleConnectionError

# Roles that can list event details. A free/busy-only calendar can never be read for
# meeting history, so it is out of scope here rather than a failure to retry.
_READABLE_ROLES = frozenset({"owner", "writer", "reader", "writerWithoutPrivateAccess"})
_SCOPE_EXEMPT_ROLES = frozenset({"freeBusyReader"})
# Holidays, birthdays and status entries are on the calendar but are not meetings.
# The Schedule's counts follow the same rule.
_HOLIDAY_CALENDAR = re.compile(r"[a-zA-Z0-9_.-]+#holiday@group\.v\.calendar\.google\.com")
_NOT_A_MEETING = frozenset({"birthday", "focusTime", "fromGmail", "outOfOffice", "workingLocation"})


def _is_meeting(event: dict[str, Any]) -> bool:
    return event.get("event_type") not in _NOT_A_MEETING and not _HOLIDAY_CALENDAR.fullmatch(
        str(event.get("calendar_id") or "")
    )


async def calendar_history(
    schedule: CalendarScheduleService,
    *,
    owner: str,
    binding: tuple[str, ...],
    day: str,
    zone: str,
    query: str,
    offset: int,
    receipts: list[dict[str, Any]],
    present: Callable[[dict[str, Any]], dict[str, Any]],
    history_ready: bool = True,
    canonical_primary: bool = False,
    pending_receipts: Awaitable[tuple[list[dict[str, Any]], bool]] | None = None,
) -> dict[str, Any]:
    """Read bounded history.

    ``pending_receipts`` lets the caller load cancellation receipts while the
    calendar pages are in flight: it resolves to ``(receipts, ready)`` and is
    awaited after the pages, so a slow receipt store no longer adds to Google's time.
    """
    receipt_task = asyncio.ensure_future(pending_receipts) if pending_receipts else None
    try:
        return await _calendar_history(
            schedule,
            owner=owner,
            binding=binding,
            day=day,
            zone=zone,
            query=query,
            offset=offset,
            receipts=receipts,
            present=present,
            history_ready=history_ready,
            canonical_primary=canonical_primary,
            receipt_task=receipt_task,
        )
    finally:
        if receipt_task is not None and not receipt_task.done():
            receipt_task.cancel()


async def _calendar_history(
    schedule: CalendarScheduleService,
    *,
    owner: str,
    binding: tuple[str, ...],
    day: str,
    zone: str,
    query: str,
    offset: int,
    receipts: list[dict[str, Any]],
    present: Callable[[dict[str, Any]], dict[str, Any]],
    history_ready: bool,
    canonical_primary: bool,
    receipt_task: asyncio.Future[tuple[list[dict[str, Any]], bool]] | None,
) -> dict[str, Any]:
    end_date = date.fromisoformat(day) - timedelta(days=90 * offset)
    first_date = end_date - timedelta(days=89)
    start, _ = day_window(first_date.isoformat(), zone)
    _, end = day_window(end_date.isoformat(), zone)
    # Whole minutes keep the upstream request identical across quick reopens, so the
    # read cache and in-flight sharing can recognise a repeat of the same question.
    end = min(end, datetime.now(UTC).replace(second=0, microsecond=0))
    calendars = await schedule._included_calendars(owner, binding=binding)
    primary_id = next((calendar["id"] for calendar in calendars if calendar.get("primary")), None)
    readable = [
        calendar["id"] for calendar in calendars if calendar.get("access_role") in _READABLE_ROLES
    ]
    in_scope = [
        calendar for calendar in calendars if calendar.get("access_role") not in _SCOPE_EXEMPT_ROLES
    ]
    limit = asyncio.Semaphore(6)

    async def page(calendar_id: str) -> tuple[list[dict], bool]:
        if start >= end:
            return [], True
        events, cursor, seen = [], None, set()
        async with limit:
            for _ in range(8):
                try:
                    result = await schedule.calendar.list_events(
                        user_id=owner,
                        calendar_id=calendar_id,
                        start_at=start.isoformat(),
                        end_at=end.isoformat(),
                        query=query,
                        show_deleted=True,
                        expected_binding=binding,
                        max_results=250,
                        page_token=cursor,
                    )
                except GoogleConnectionError:
                    return events, False
                events.extend(result["events"])
                cursor = result.get("next_page_token")
                if not cursor:
                    return events, not result.get("truncated")
                if cursor in seen:
                    break
                seen.add(cursor)
        return events, False

    pages = await asyncio.gather(
        *(page(calendar_id) for calendar_id in readable), return_exceptions=True
    )
    if receipt_task is not None:
        receipts, receipts_ready = await receipt_task
        history_ready = history_ready and receipts_ready

    def key_for(event: dict[str, Any]) -> tuple[str, str]:
        calendar_id = event["calendar_id"]
        return "primary" if canonical_primary and calendar_id == primary_id else calendar_id, event[
            "id"
        ]

    rows = {
        key_for(event): event
        for result in pages
        if isinstance(result, tuple)
        for event in result[0]
        if event.get("id") and event.get("start")
    }
    deleted = {
        key_for(event)
        for result in pages
        if isinstance(result, tuple)
        for event in result[0]
        if event.get("status") == "cancelled"
    }

    query = query.strip().casefold()
    unsettled = 0
    for event in receipts:
        key = key_for(event)
        if rows.get(key, {}).get("status") in {"confirmed", "tentative"}:
            continue
        stamp = (event.get("start") or {}).get("dateTime") or (event.get("start") or {}).get("date")
        if not isinstance(stamp, str):
            continue
        try:
            instant = datetime.fromisoformat(stamp)
            local = instant.astimezone(ZoneInfo(zone)).date() if instant.tzinfo else instant.date()
        except ValueError:
            continue
        if (first_date <= local <= end_date or (offset == 0 and (query or local > end_date))) and (
            not query
            or query in str(event.get("title") or "").casefold()
            or query in event["cancel_reason"].casefold()
        ):
            if not event["executed"] and key not in deleted:
                # Queries can omit ID-only deletion records. Verify recent
                # unresolved actions by exact ID within this same held grant.
                if unsettled >= 10:
                    history_ready = False
                    continue
                unsettled += 1
                try:
                    checked = await schedule.calendar.get_event(
                        user_id=owner, calendar_id=key[0], event_id=key[1], expected_binding=binding
                    )
                except GoogleConnectionError:
                    history_ready = False
                    continue
                if checked["event"].get("status") != "cancelled":
                    continue
            rows[key] = event

    items = []
    for event in filter(_is_meeting, rows.values()):
        if event.get("cancel_reason") is None:
            try:
                _, finish = event_bounds(event, zone)
            except (KeyError, TypeError, ValueError):
                continue
            if finish > end and event.get("status") != "cancelled":
                continue
        if canonical_primary and event["calendar_id"] == primary_id:
            event = {**event, "calendar_id": "primary"}
        items.append({**present(event), "cancel_reason": event.get("cancel_reason")})
    items.sort(
        key=lambda event: (
            (event.get("start") or {}).get("dateTime")
            or (event.get("start") or {}).get("date")
            or ""
        ),
        reverse=True,
    )
    coverage = (
        len(readable) == len(in_scope)
        and history_ready
        and all(isinstance(result, tuple) and result[1] for result in pages)
    )
    return {
        "meetings": items[:200],
        "complete": coverage and len(items) <= 200,
        **({"page_limited": True} if coverage and len(items) > 200 else {}),
        "next_offset": offset + 1 if offset < 1199 and first_date.year > 1900 else None,
    }
