"""Confirmation-bound Calendar booking helpers for the existing service."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import re
import secrets
import time
from collections.abc import Awaitable, Callable
from datetime import UTC, date, datetime, timedelta
from functools import partial
from typing import TYPE_CHECKING, Any
from urllib.parse import quote
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import ValidationError

from hushh_mcp.services import calendar_guest_notice as guest_notice
from hushh_mcp.services import calendar_proposal_options as options
from hushh_mcp.services.calendar_guest_notice import event_time as _event_time
from hushh_mcp.services.calendar_opening_selection import (
    CalendarOpeningSelection,
    CalendarSharedOpeningSelection,
    instant,
)
from hushh_mcp.services.calendar_time_zone import normalize_time_zone
from hushh_mcp.services.google_calendar_account_status import (
    CALENDAR_ACCOUNT_LIMIT,
    calendar_account_capacity,
)
from hushh_mcp.services.google_connection_service import (
    CALENDAR_LIST_READ_SCOPE,
    GoogleConnectionError,
)

if TYPE_CHECKING:
    from hushh_mcp.services.google_calendar_service import GoogleCalendarService


# A board review reads every connected calendar. Confirming within this window of that read does not repeat it:
# the write is still bound to the account binding and to Google's event etag (`If-Match`), and an older review
# is read again in full. Older reviews, and plans without a stamp, always re-verify.
BOARD_REVIEW_FRESH_SECONDS = 45.0


def board_review_is_fresh(plan: dict[str, Any], *, now: float | None = None) -> bool:
    stamp = plan.get("board_checked_at")
    if isinstance(stamp, bool) or not isinstance(stamp, int | float):
        return False
    age = (time.time() if now is None else now) - float(stamp)
    return 0 <= age <= BOARD_REVIEW_FRESH_SECONDS


def _account_status_error(message: str) -> GoogleConnectionError:
    return GoogleConnectionError(message, status_code=409, reason_code="calendar_accounts_changed")


async def checked_accounts(calendar: GoogleCalendarService, user_id: str) -> list[str]:
    """Read the authoritative account selection for a reviewed Calendar change."""
    owner = getattr(calendar.connections, "owner", calendar.connections)
    result = await owner.calendar_accounts_status(user_id=user_id, include_pictures=False)
    return [item["account_id"] for item in result["accounts"]]


async def board_alternatives(
    calendar: GoogleCalendarService, user_id: str, plan: dict[str, Any]
) -> list[dict[str, str]]:
    from hushh_mcp.services.calendar_account_board_service import CalendarAccountBoardService

    owner = getattr(calendar.connections, "owner", calendar.connections)
    focus = {"start": {"dateTime": plan["start_at"]}, "end": {"dateTime": plan["end_at"]}}
    try:
        async with asyncio.timeout(5):
            return await CalendarAccountBoardService(owner).shared_openings(
                user_id=user_id, focus=focus, time_zone=plan["time_zone"], prefer_buffer=True
            )
    except (TimeoutError, GoogleConnectionError):
        return []


async def board_booking_state(
    calendar: GoogleCalendarService, *, user_id: str, plan: dict[str, Any]
) -> list[dict[str, Any]]:
    """Seal and recheck the exact connected-account selection behind a Board opening."""

    owner = getattr(calendar.connections, "owner", calendar.connections)
    status_reader = getattr(owner, "calendar_accounts_status", None)
    if not callable(status_reader):
        raise GoogleConnectionError("Calendar account review is unavailable", status_code=503)
    read_status = partial(status_reader, include_pictures=False)
    status = await read_status(user_id=user_id)
    accounts = status.get("accounts")
    checked = plan.get("checked_account_ids")
    if (
        not isinstance(accounts, list)
        or not 1 <= len(accounts) <= calendar_account_capacity(status)
        or not isinstance(checked, list)
        or len(checked) != len(accounts)
        or len(set(checked)) != len(checked)
        or set(checked) != {item.get("account_id") for item in accounts if isinstance(item, dict)}
        or plan.get("account_id") not in checked
        or any(not isinstance(item, dict) or not item.get("connected") for item in accounts)
    ):
        raise _account_status_error(
            "Calendar accounts changed. Refresh Free time and review again."
        )
    overrides = plan.get("calendar_overrides_by_account") or {}
    if not isinstance(overrides, dict) or set(overrides) - set(checked):
        raise GoogleConnectionError("Calendar selection changed", status_code=409)
    start = datetime.fromisoformat(plan["start_at"].replace("Z", "+00:00"))
    end = datetime.fromisoformat(plan["end_at"].replace("Z", "+00:00"))
    # The board bounds the selection at the runtime's independently scoped accounts.
    # Join all reads before verifying the complete snapshot or admitting a write.
    results = await asyncio.gather(
        *(
            _account_snapshot(
                calendar,
                owner=owner,
                user_id=user_id,
                plan=plan,
                account=account,
                override=overrides.get(account["account_id"]),
                start=start,
                end=end,
            )
            for account in accounts
        ),
        return_exceptions=True,
    )
    snapshots: list[dict[str, Any]] = []
    conflicts: list[dict[str, Any]] = []
    for result in results:
        if isinstance(result, BaseException):
            raise result
        snapshot, busy = result
        snapshots.append(snapshot)
        conflicts.extend(busy)
    await _verify_board_snapshot(
        owner=owner,
        user_id=user_id,
        status_reader=read_status,
        accounts=accounts,
        snapshots=snapshots,
        reviewed=plan.get("board_accounts"),
    )
    plan["board_accounts"] = snapshots
    return conflicts


async def _account_snapshot(
    calendar: GoogleCalendarService,
    *,
    owner: Any,
    user_id: str,
    plan: dict[str, Any],
    account: dict[str, Any],
    override: Any,
    start: datetime,
    end: datetime,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    from hushh_mcp.services.calendar_account_board_service import account_schedule

    account_id = account["account_id"]
    schedule = account_schedule(account_id, owner)
    binding = await schedule._read_binding(user_id)
    inventory = await schedule._included_calendars(user_id, binding=binding)
    selected, _options = schedule._availability_selection(inventory, override)
    calendar_ids = [item["id"] for item in selected]
    if account_id == plan["account_id"]:
        primary = next((item for item in inventory if item.get("primary") is True), None)
        if primary is None or primary.get("access_role") not in {
            "owner",
            "writer",
            "writerWithoutPrivateAccess",
        }:
            raise GoogleConnectionError(
                "Choose a writable primary calendar for this account",
                status_code=403,
                reason_code="calendar_destination_read_only",
            )
        await schedule.calendar.connections.access_token(
            user_id=user_id, service="calendar", access_level="manage"
        )
    target = plan.get("calendar_id")
    source = (
        next(
            (
                item["id"]
                for item in inventory
                if item["id"] == target or target == "primary" and item.get("primary")
            ),
            None,
        )
        if account_id == plan["account_id"] and plan.get("event_id")
        else None
    )
    exact_source = []
    if source:
        exact_source = await schedule.calendar._find_conflicts(
            user_id=user_id,
            start_at=calendar._utc_iso(start),
            end_at=calendar._utc_iso(end),
            calendar_id=source,
            exclude_event_id=plan["event_id"],
            expected_binding=binding,
            access="read",
        )
    other_ids = [item for item in calendar_ids if item != source]
    busy = (
        await schedule._busy_intervals(
            user_id=user_id,
            start=start,
            end=end,
            calendar_ids=other_ids,
            binding=binding,
        )
        if other_ids
        else []
    )
    names: list[dict[str, Any]] = []
    if busy and plan.get("named_conflicts"):
        reads = await asyncio.gather(
            *(
                schedule.calendar._find_conflicts(
                    user_id=user_id,
                    start_at=calendar._utc_iso(start),
                    end_at=calendar._utc_iso(end),
                    calendar_id=calendar_id,
                    expected_binding=binding,
                    access="read",
                )
                for calendar_id in other_ids
            ),
            return_exceptions=True,
        )
        names = [event for result in reads if isinstance(result, list) for event in result]
    await schedule.calendar._check_read_binding(user_id, binding)
    snapshot = {
        "account_id": account_id,
        "account_email": account["google_email"],
        "binding": list(binding),
        "calendar_ids": calendar_ids,
    }
    conflicts = [
        {
            "account_id": account_id,
            "account_email": account["google_email"],
            "start_at": calendar._utc_iso(left),
            "end_at": calendar._utc_iso(right),
        }
        for left, right in busy
    ]
    from hushh_mcp.services.calendar_invitations import event_bounds

    for event in [*names, *exact_source]:
        if any(
            person.get("self") and person.get("response_status") == "declined"
            for person in event.get("attendees") or []
        ):
            continue
        try:
            left, right = event_bounds(event, plan["time_zone"])
        except (AttributeError, KeyError, TypeError, ValueError):
            if event in exact_source:
                raise GoogleConnectionError(
                    "Calendar overlap could not be checked", status_code=502
                ) from None
            continue
        if left >= end or right <= start:
            continue
        conflicts.insert(
            0,
            {
                "account_id": account_id,
                "account_email": account["google_email"],
                "start_at": calendar._utc_iso(left),
                "end_at": calendar._utc_iso(right),
                "title": str(event.get("title") or "Busy")[:200],
            },
        )
    return snapshot, conflicts


async def _verify_board_snapshot(
    *,
    owner: Any,
    user_id: str,
    status_reader: Any,
    accounts: list[dict[str, Any]],
    snapshots: list[dict[str, Any]],
    reviewed: Any,
) -> None:
    from hushh_mcp.services.calendar_account_board_service import account_schedule

    latest = await status_reader(user_id=user_id)
    if [
        (item.get("account_id"), item.get("google_email"), item.get("status"))
        for item in latest.get("accounts", [])
    ] != [
        (item.get("account_id"), item.get("google_email"), item.get("status")) for item in accounts
    ]:
        raise _account_status_error("Calendar accounts changed. Review the time again.")
    # Every account's binding is read at once; the first mismatch still refuses the booking.
    bindings = await asyncio.gather(
        *(account_schedule(item["account_id"], owner)._read_binding(user_id) for item in snapshots)
    )
    for item, current in zip(snapshots, bindings, strict=True):
        if tuple(item["binding"]) != current:
            raise _account_status_error("Calendar account changed. Review the time again.")
    if reviewed is not None and snapshots != reviewed:
        raise GoogleConnectionError(
            "Calendar account or selection changed. Review the time again.",
            status_code=409,
            reason_code="calendar_selection_changed",
        )


def target_fields(payload: dict[str, Any]) -> dict[str, str]:
    account_id = payload.get("account_id", "default")
    calendar_id = payload.get("calendar_id", "primary")
    if not isinstance(account_id, str) or not account_id.strip() or len(account_id) > 128:
        raise GoogleConnectionError("Choose a valid Calendar account", status_code=422)
    if not isinstance(calendar_id, str) or not calendar_id.strip() or len(calendar_id) > 1024:
        raise GoogleConnectionError("Choose a valid calendar", status_code=422)
    return {"account_id": account_id, "calendar_id": calendar_id}


def event_path(plan: dict[str, Any]) -> str:
    target = target_fields(plan)
    return f"/calendars/{quote(target['calendar_id'], safe='')}/events/{quote(plan['event_id'], safe='')}"


def review_event(plan: dict[str, Any], event: dict[str, Any], *, execution: bool = False) -> None:
    """Bind an occurrence to its provider identity, never a guessed series scope."""
    if event.get("id") != plan["event_id"]:
        raise GoogleConnectionError("Calendar event changed. Review it again.", status_code=409)
    if event.get("recurrence") and not plan.get("undo_of"):
        raise GoogleConnectionError(
            "Choose one occurrence of this recurring meeting before reviewing a change.",
            status_code=422,
            reason_code="calendar_occurrence_required",
        )
    if event.get("attendeesOmitted"):
        raise GoogleConnectionError(
            "The complete guest list is required before review.", status_code=409
        )
    if not event.get("etag"):
        raise GoogleConnectionError(
            "Calendar event review is incomplete. Try again.", status_code=409
        )
    boundaries = ["start", "end"]
    if event.get("recurringEventId"):
        boundaries.append("originalStartTime")
    for key in boundaries:
        boundary = event.get(key)
        if not isinstance(boundary, dict):
            raise GoogleConnectionError(
                "Calendar event review is incomplete. Try again.", status_code=409
            )
        try:
            if boundary.get("dateTime"):
                value = datetime.fromisoformat(boundary["dateTime"].replace("Z", "+00:00"))
                if value.tzinfo is None:
                    raise ValueError("unqualified_time")
            else:
                date.fromisoformat(boundary["date"])
        except (KeyError, TypeError, ValueError) as exc:
            raise GoogleConnectionError(
                "Calendar event review is incomplete. Try again.", status_code=409
            ) from exc
    identity = {
        "recurring_event_id": event.get("recurringEventId"),
        "original_start_time": event.get("originalStartTime"),
    }
    if execution and any(plan.get(key) != value for key, value in identity.items()):
        raise GoogleConnectionError(
            "Calendar occurrence changed. Review it again.", status_code=409
        )
    plan.update(identity)


def review_chat_cancellation(
    plan: dict[str, Any],
    event: dict[str, Any],
    *,
    messages: tuple[str, ...] = (),
    execution: bool = False,
) -> None:
    """Only an explicitly named active meeting can reach its separate warning and tap."""
    start, end = (_event_time(event[key]) for key in ("start", "end"))
    if not isinstance(start, datetime) or not isinstance(end, datetime):
        return  # All-day entries are not live calls.
    if not start <= datetime.now(UTC) < end:
        return
    if execution and plan.get("active_cancel_reviewed") is True:
        return  # The occurrence, version, account and owner were already checked.
    title = " ".join(str(event.get("summary") or "").casefold().split())
    if (
        not execution
        and title
        and any(
            re.search(rf"(?<!\w){re.escape(title)}(?!\w)", " ".join(text.casefold().split()))
            for text in messages
        )
    ):
        plan["active_cancel_reviewed"] = True
        return
    raise GoogleConnectionError(
        "That meeting is already in progress. Name it to review cancellation, "
        "or choose an upcoming meeting.",
        status_code=409 if execution else 422,
        reason_code="calendar_meeting_in_progress",
    )


def validate_plan(
    calendar: GoogleCalendarService, *, action: str, payload: dict[str, Any]
) -> dict[str, Any]:
    target = target_fields(payload)
    if action == "create" and target["calendar_id"] != "primary":
        raise GoogleConnectionError(
            "New events currently require the selected account's primary calendar.",
            status_code=422,
            reason_code="calendar_destination_unsupported",
        )
    if target["account_id"] != getattr(calendar.connections, "account_id", "default"):
        raise GoogleConnectionError(
            "Calendar account review changed",
            status_code=409,
            reason_code="calendar_connection_changed",
        )
    for field in ("event_id", "title", "description", "location"):
        if field in payload and payload[field] is not None and not isinstance(payload[field], str):
            raise GoogleConnectionError(
                "Calendar text fields must be strings; use an empty string only to clear a field.",
                status_code=422,
            )
    raw_attendees = payload.get("attendees")
    if raw_attendees is not None and (
        not isinstance(raw_attendees, list)
        or any(not isinstance(item, str) for item in raw_attendees)
    ):
        raise GoogleConnectionError(
            "Calendar attendees must be a list of email addresses.", status_code=422
        )
    if "send_updates" in payload and not isinstance(payload["send_updates"], bool):
        raise GoogleConnectionError(
            "Choose whether Calendar guests should be notified.", status_code=422
        )
    event_id = str(payload.get("event_id") or "").strip()
    title = str(payload.get("title") or "").strip()
    if action in {"reschedule", "cancel"} and not event_id:
        raise GoogleConnectionError("Calendar event id is required", status_code=422)
    if action == "cancel":
        reason = payload.get("cancel_reason")
        if reason is not None and (
            not isinstance(reason, str)
            or not reason.strip()
            or len(reason) > 240
            or reason.splitlines() != [reason]
        ):
            raise options.invalid("Enter a one-line cancellation reason (up to 240 characters).")
        return {
            **target,
            "event_id": event_id,
            **({"cancel_reason": reason.strip()} if reason is not None else {}),
            "send_updates": bool(payload.get("send_updates", True)),
        }
    if (action == "create" and not title) or len(title) > 512:
        raise GoogleConnectionError("Calendar event title is required", status_code=422)
    booking_source = payload.get("booking_source")
    account_id = str(payload.get("account_id") or "default")
    provided_zone = str(payload.get("time_zone") or "")
    # A board booking must name its zone; other callers default to UTC. Either
    # way a zone that is not in the tz database is refused before anything is
    # stored or sent, so no booking can silently fall back to the wrong clock.
    board_zone = normalize_time_zone(
        provided_zone, default="" if booking_source == "board" else "UTC"
    )
    civil = {}
    if payload.get("start_date") is not None or payload.get("end_date") is not None:
        if action != "create" or payload.get("start_at") or payload.get("end_at"):
            raise options.invalid(
                "Use either exact timed boundaries or all-day dates for a new event."
            )
        civil = options.all_day_window(
            payload.get("start_date"), payload.get("end_date"), board_zone
        )
    preserve_time = (
        action == "reschedule" and not payload.get("start_at") and not payload.get("end_at")
    )
    if preserve_time:
        if not any(
            payload.get(key) is not None
            for key in (
                "title",
                "description",
                "location",
                "attendees",
                "add_attendees",
                "remove_attendees",
                "reminder_minutes",
                "add_reminder_minutes",
                "add_meet_link",
            )
        ):
            raise options.invalid("Choose what to change, or provide the new event time.")
        start, end = "", ""
    else:
        start, end = calendar._read_window(
            str(civil.get("start_at") or payload.get("start_at") or ""),
            str(civil.get("end_at") or payload.get("end_at") or ""),
        )
    if booking_source == "board":
        validate_board_request(
            action=action,
            payload=payload,
            account_id=account_id,
            start=start,
            end=end,
            board_zone=board_zone,
        )
    raw_attendees = payload.get("attendees")
    attendees = [
        str(item).strip() for item in (raw_attendees if isinstance(raw_attendees, list) else [])
    ]
    if len(attendees) > 100 or any("@" not in item for item in attendees):
        raise GoogleConnectionError(
            "Calendar attendees must be valid email addresses", status_code=422
        )
    description = str(payload.get("description") or "")[:8000]
    location = str(payload.get("location") or "")[:1024]
    plan: dict[str, Any] = {
        **target,
        "event_id": event_id or None,
        "start_at": start,
        "end_at": end,
        "time_zone": board_zone,
        "send_updates": bool(payload.get("send_updates", True)),
        **civil,
        **({"review_contract": 1} if payload.get("review_contract") == 1 else {}),
    }
    if preserve_time:
        plan["preserve_time"] = True
    if action == "reschedule" and payload.get("add_meet_link") is True:
        plan["add_meet_link"] = True
        plan["conference_request_id"] = f"hushh-meet-{secrets.token_hex(10)}"
    if payload.get("reminder_minutes") is not None:
        plan["reminders"] = options.popup_reminders(payload["reminder_minutes"])
    if payload.get("add_reminder_minutes") is not None:
        if action != "reschedule" or "reminders" in plan:
            raise options.invalid("Choose either additional reminders or replacement reminders.")
        plan["add_reminder_minutes"] = options.reminder_minutes(payload["add_reminder_minutes"])
    if payload.get("add_attendees") is not None:
        raw_additions = payload["add_attendees"]
        if (
            action != "reschedule"
            or payload.get("attendees") is not None
            or (
                not isinstance(raw_additions, list)
                or len(raw_additions) > 100
                or any(not isinstance(item, str) or "@" not in item for item in raw_additions)
            )
        ):
            raise options.invalid(
                "Add verified guest addresses without replacing the existing guest list."
            )
        plan["add_attendees"] = list(dict.fromkeys(item.strip().lower() for item in raw_additions))
    if payload.get("remove_attendees") is not None:
        raw_removals = payload["remove_attendees"]
        if (
            action != "reschedule"
            or payload.get("attendees") is not None
            or (
                not isinstance(raw_removals, list)
                or len(raw_removals) > 100
                or any(not isinstance(item, str) or "@" not in item for item in raw_removals)
            )
        ):
            raise options.invalid("Name the guests to remove without replacing the guest list.")
        plan["remove_attendees"] = list(
            dict.fromkeys(item.strip().lower() for item in raw_removals)
        )
    if action != "create" and any(
        payload.get(key) is not None and payload.get(key) is not False
        for key in ("repeat_weekly", "repeat_count", "repeat_until")
    ):
        raise options.invalid(
            "Weekly recurrence is available for a new series; select one occurrence to edit."
        )
    if booking_source == "board":
        plan.update(
            {
                "booking_source": "board",
                "checked_account_ids": payload["checked_account_ids"],
                "selected_date": str(payload["selected_date"]),
                "named_conflicts": bool(payload.get("named_conflicts")),
            }
        )
    if action == "create":
        meeting_type = str(payload.get("meeting_type") or "google_meet")
        meeting_link = str(payload.get("meeting_link") or "").strip()
        focus_block = payload.get("focus_block") is True
        if focus_block:
            if (
                booking_source != "board"
                or attendees
                or meeting_type != "in_person"
                or meeting_link
            ):
                raise options.invalid("A focus block must be a private booking without guests.")
            plan["focus_block"] = True
        elif booking_source == "board" or payload.get("meeting_type") or meeting_link:
            validate_meeting_place(meeting_type, meeting_link, location)
        plan.update(
            {
                "title": title,
                "attendees": attendees,
                "description": description,
                "location": meeting_link if meeting_type == "external_link" else location,
                "conference_request_id": f"meet_{secrets.token_urlsafe(18)}",
            }
        )
        if booking_source == "board":
            plan.update(board_create_fields(payload, account_id, meeting_type, meeting_link))
        elif payload.get("meeting_type"):
            plan.update(meeting_type=meeting_type, meeting_link=meeting_link)
        if "opening_selection" in payload:
            selection = _opening_selection(payload["opening_selection"], plan)
            plan["opening_selection"] = selection.model_dump(mode="json", exclude_defaults=True)
        if "shared_opening_selection" in payload:
            if "opening_selection" in payload or booking_source == "board":
                raise GoogleConnectionError("Choose one Calendar slot source", status_code=422)
            shared = _shared_opening_selection(payload["shared_opening_selection"], plan)
            # Consume the five-minute lookup at preparation, just like a single-
            # account offer. The issued proposal then owns its advertised TTL.
            if not 0 <= int(time.time() * 1000) - shared.offer_created_at_ms <= 5 * 60 * 1000:
                raise GoogleConnectionError(
                    "This slot expired. Check openings again.", status_code=409
                )
            plan["shared_opening_selection"] = shared.model_dump(mode="json")
        from hushh_mcp.services.advisor_calendar_binding import bind_plan

        bind_plan(plan, payload)
        options.weekly_options(payload, plan)
        return plan
    changes = {"title": title, "description": description, "location": location}
    plan.update(
        {
            key: value
            for key, value in changes.items()
            if key in payload and payload[key] is not None
        }
    )
    if "title" in plan and not plan["title"]:
        raise GoogleConnectionError("Calendar event title is required", status_code=422)
    if "attendees" in payload and payload["attendees"] is not None:
        plan["attendees"] = list(dict.fromkeys(attendees))
    return plan


async def plan_conflicts(calendar: GoogleCalendarService, *, plan: dict[str, Any], **kwargs):
    start, end = (
        options.conflict_window(plan)
        if plan.get("weekly_recurrence")
        else (plan["start_at"], plan["end_at"])
    )
    events = await calendar._find_conflicts(start_at=start, end_at=end, **kwargs)
    return options.series_conflicts(plan, events)


def validate_board_request(
    *,
    action: str,
    payload: dict[str, Any],
    account_id: str,
    start: str,
    end: str,
    board_zone: str,
) -> None:
    if action not in {"create", "reschedule"}:
        raise GoogleConnectionError("Choose a Calendar booking or move", status_code=422)
    start_at = datetime.fromisoformat(start.replace("Z", "+00:00"))
    end_at = datetime.fromisoformat(end.replace("Z", "+00:00"))
    if start_at <= datetime.now(UTC):
        raise GoogleConnectionError("Choose a future time before reviewing", status_code=422)
    if payload.get("focus_block") is True:
        if action != "create" or end_at - start_at != timedelta(hours=2):
            raise GoogleConnectionError("Choose an exact two-hour focus block", status_code=422)
    elif (
        action == "create"
        and not payload.get("named_conflicts")
        and not timedelta(minutes=5) <= end_at - start_at <= timedelta(hours=12)
    ):
        raise GoogleConnectionError(
            "Choose a meeting between 5 minutes and 12 hours", status_code=422
        )
    try:
        zone = ZoneInfo(board_zone)
        selected_date = date.fromisoformat(str(payload.get("selected_date") or ""))
        if start_at.astimezone(zone).date() != selected_date:
            raise ValueError("Selected date does not match the meeting time")
    except (ValueError, ZoneInfoNotFoundError) as exc:
        raise GoogleConnectionError("Choose a valid date and time zone", status_code=422) from exc
    checked = payload.get("checked_account_ids")
    if (
        not isinstance(checked, list)
        or not 1 <= len(checked) <= CALENDAR_ACCOUNT_LIMIT
        or account_id not in checked
    ):
        raise GoogleConnectionError("Refresh Calendar accounts before reviewing", status_code=409)


def validate_meeting_place(meeting_type: str, meeting_link: str, location: str) -> None:
    from hushh_mcp.services.google_calendar_service import _meeting_link

    if meeting_type not in {"google_meet", "external_link", "in_person", "phone"}:
        raise GoogleConnectionError("Choose a meeting place", status_code=422)
    if meeting_type == "external_link" and not _meeting_link(meeting_link):
        raise GoogleConnectionError("Choose a valid existing meeting link", status_code=422)
    if meeting_type == "in_person" and not location.strip():
        raise GoogleConnectionError("Enter an in-person location", status_code=422)
    if meeting_type != "external_link" and meeting_link:
        raise GoogleConnectionError("Remove the unused meeting link", status_code=422)


def board_create_fields(
    payload: dict[str, Any], account_id: str, meeting_type: str, meeting_link: str
) -> dict[str, Any]:
    return {
        "account_id": account_id,
        "booking_source": "board",
        "checked_account_ids": payload["checked_account_ids"],
        "calendar_overrides_by_account": payload.get("calendar_overrides_by_account") or {},
        "selected_date": str(payload["selected_date"]),
        "meeting_type": meeting_type,
        "meeting_link": meeting_link,
    }


async def prepare_proposal_account(
    calendar: GoogleCalendarService,
    *,
    user_id: str,
    plan: dict[str, Any],
    binding: tuple[str, ...],
) -> None:
    if plan.get("account_id", "default") != getattr(calendar.connections, "account_id", "default"):
        raise GoogleConnectionError("Calendar account review changed", status_code=409)
    plan["connection_binding"] = list(binding)
    if plan.get("booking_source") == "board":
        plan["board_conflicts"] = await calendar._board_booking_state(user_id=user_id, plan=plan)
        plan["board_checked_at"] = time.time()


async def prepare_included_conflicts(
    calendar: GoogleCalendarService,
    *,
    user_id: str,
    action: str,
    plan: dict[str, Any],
    binding: tuple[str, ...],
) -> None:
    if (
        action == "create"
        and plan.get("booking_source") != "board"
        and not plan.get("shared_opening_selection")
        and await calendar.connections.has_service_scope(
            user_id=user_id, service="calendar", scope=CALENDAR_LIST_READ_SCOPE
        )
    ):
        plan["included_conflicts"] = await calendar._creation_conflicts(
            user_id=user_id, plan=plan, binding=binding
        )


async def verify_board_execution(
    calendar: GoogleCalendarService, *, user_id: str, plan: dict[str, Any]
) -> None:
    if datetime.fromisoformat(plan["start_at"].replace("Z", "+00:00")) <= datetime.now(UTC):
        raise GoogleConnectionError(
            "This time is in the past. Review another time.", status_code=409
        )
    if not plan.get("board_accounts"):
        raise GoogleConnectionError("Calendar account review is incomplete", status_code=409)
    # Only a review that came back clear is trusted; one that listed any overlap is read again in full.
    if board_review_is_fresh(plan) and not plan.get("board_conflicts"):
        await _verify_reviewed_accounts(calendar, user_id=user_id, plan=plan)
        return
    calendar._reject_board_conflicts(
        planned=plan.get("board_conflicts"),
        current=await calendar._board_booking_state(user_id=user_id, plan=plan),
    )


async def _verify_reviewed_accounts(
    calendar: GoogleCalendarService, *, user_id: str, plan: dict[str, Any]
) -> None:
    """The local half of the board re-check: the same connected accounts on the same grants.

    No Google read happens here. It runs when the review's calendar read is still fresh, and refuses
    when an account was added, removed, disconnected or re-authorized since the review.
    """
    from hushh_mcp.services.calendar_account_board_service import account_schedule

    owner = getattr(calendar.connections, "owner", calendar.connections)
    status_reader = getattr(owner, "calendar_accounts_status", None)
    if not callable(status_reader):
        raise GoogleConnectionError("Calendar account review is unavailable", status_code=503)
    reviewed = plan["board_accounts"]
    latest, bindings = await asyncio.gather(
        status_reader(user_id=user_id, include_pictures=False),
        asyncio.gather(
            *(
                account_schedule(item["account_id"], owner)._read_binding(user_id)
                for item in reviewed
            )
        ),
    )
    current = latest.get("accounts") if isinstance(latest, dict) else None
    if not isinstance(current, list) or sorted(
        (item.get("account_id"), item.get("google_email"))
        for item in current
        if isinstance(item, dict) and item.get("connected")
    ) != sorted((item["account_id"], item["account_email"]) for item in reviewed):
        raise _account_status_error("Calendar accounts changed. Review the time again.")
    for item, binding in zip(reviewed, bindings, strict=True):
        if tuple(item["binding"]) != binding:
            raise _account_status_error("Calendar account changed. Review the time again.")


def booking_event_id(user_id: str, plan: dict[str, Any]) -> str:
    """A provider event id derived from the booking intent, never from one review.

    A confirmation that timed out may already have created the event. Reviewing the same
    intent again sends the same id, so Google answers `duplicate` instead of making a
    second meeting. Google event ids are 5-1024 characters of a-v and 0-9.
    """
    intent = json.dumps(
        [
            user_id,
            plan.get("account_id", "default"),
            plan.get("start_at"),
            plan.get("end_at"),
            plan.get("start_date"),
            plan.get("end_date"),
            plan.get("recurrence"),
            str(plan.get("title") or "").strip(),
            sorted(str(email).casefold() for email in plan.get("attendees") or []),
            plan.get("meeting_type", "google_meet"),
            *(["focus"] if plan.get("focus_block") else []),
            # Booking a cancelled event again is a new event. Its old id is spent.
            *(["undo", plan["undo_of"]] if plan.get("undo_of") else []),
        ]
    )
    digest = hashlib.sha256(intent.encode()).digest()[:20]
    return base64.b32hexencode(digest).decode().lower()


def _reviewed_fields(event: dict[str, Any]) -> tuple:
    start, end = (_event_time(event[key]) for key in ("start", "end"))
    if end <= start:
        raise ValueError("Invalid event window")
    reminders = event.get("reminders", {"useDefault": True})
    conference = event.get("conferenceData") or {}
    request = conference.get("createRequest") or {}
    solution = conference.get("conferenceSolution") or {}
    kind = (solution.get("key") or request.get("conferenceSolutionKey") or {}).get("type")
    if (request.get("status") or {}).get("statusCode") == "failure":
        raise ValueError("Conference creation failed")
    return (
        start,
        end,
        *(event.get(key) or "" for key in ("summary", "location", "description")),
        frozenset(item["email"].strip().casefold() for item in event.get("attendees", [])),
        reminders.get("useDefault", False),
        sorted((item["method"], item["minutes"]) for item in reminders.get("overrides", [])),
        sorted(event.get("recurrence", [])),
        kind or ("hangoutsMeet" if event.get("hangoutLink") else "unknown" if conference else None),
    )


def _same_booking(event: dict[str, Any], plan: dict[str, Any]) -> bool:
    try:
        return (
            event.get("status") == "confirmed"
            and not event.get("attendeesOmitted")
            and _reviewed_fields(event) == _reviewed_fields(event_payload(plan))
        )
    except (AttributeError, KeyError, TypeError, ValueError, ZoneInfoNotFoundError):
        return False


async def execute_create(
    calendar: GoogleCalendarService,
    *,
    user_id: str,
    proposal_id: str,
    plan: dict[str, Any],
    binding: tuple[str, ...] | None,
    before_write: Callable[[], Awaitable[None]] | None = None,
    link_booking_id: str | None = None,
) -> dict[str, Any]:
    if not binding or plan.get("calendar_id", "primary") != "primary":
        raise GoogleConnectionError("Missing primary calendar authority", status_code=403)
    if link_booking_id is not None and (
        not before_write or plan.get("booking_source") != "booking_link"
    ):
        raise GoogleConnectionError("Missing booking authority", status_code=403)
    if not str(plan.get("conference_request_id") or "").strip():
        plan["conference_request_id"] = f"meet_legacy_{proposal_id.removeprefix('gcal_')}"
    if (
        link_booking_id is None
        and plan.get("booking_source") != "board"
        and not plan.get("shared_opening_selection")
        and not plan.get("undo_of")
    ):
        calendar._reject_new_conflicts(
            planned=plan.get("primary_conflicts", plan.get("conflicts")),
            current=await plan_conflicts(
                calendar,
                plan=plan,
                user_id=user_id,
                expected_binding=binding,
            ),
        )

    async def check_source_grants_at_dispatch() -> None:
        if before_write is not None:
            await before_write()
        calendar._check_attendee_grant(plan)
        calendar._check_mail_attendee_grant(user_id, plan)

    # The Calendar token exchange can overlap with a Contacts or Gmail disconnect.
    dispatch_guard = (
        check_source_grants_at_dispatch
        if plan.get("attendee_grant_binding") or plan.get("mail_attendee_grant")
        else before_write
    )
    payload = calendar._event_payload(plan)
    event_id = link_booking_id or payload.get("id") or booking_event_id(user_id, plan)

    # Reconciliation can prove the booking exists, but not a new invitation.
    plan.pop("guests_notified", None)

    async def insert(effective_payload: dict[str, Any]) -> dict[str, Any]:
        updates = guest_notice.send_updates(plan["send_updates"], effective_payload)
        result = await calendar._request(
            user_id=user_id,
            method="POST",
            path="/calendars/primary/events",
            access="manage",
            expected_binding=binding,
            params={
                "sendUpdates": updates,
                **(
                    {"conferenceDataVersion": 1}
                    if plan.get("meeting_type", "google_meet") == "google_meet"
                    else {}
                ),
            },
            payload=effective_payload,
            **({"before_write": dispatch_guard} if dispatch_guard is not None else {}),
        )
        if updates == "all" and result.get("id") == event_id:
            plan["guests_notified"] = True
        return result

    def unconfirmed() -> GoogleConnectionError:
        return GoogleConnectionError(
            "Calendar did not confirm the event. Check Google Calendar before booking again.",
            status_code=502,
            reason_code="calendar_mutation_unconfirmed",
        )

    try:
        inserted = await insert({**payload, "id": event_id})
    except GoogleConnectionError as exc:
        if exc.reason_code not in {"calendar_event_exists", "calendar_timeout"}:
            raise
    else:
        if inserted.get("id") != event_id:
            raise unconfirmed()
        if link_booking_id is not None and _same_booking(inserted, plan):
            # Google echoes the stored event from the same call. When it carries the reviewed id and
            # exactly the reviewed fields, a second read of it adds a round trip and no new proof.
            return inserted

    # Even a successful insert only acknowledges dispatch. Read the reviewed
    # target under the same grant, never a provider-supplied alternative.
    try:
        existing = await calendar._request(
            user_id=user_id,
            method="GET",
            path=f"/calendars/primary/events/{quote(event_id, safe='')}",
            access="manage",
            expected_binding=binding,
        )
    except GoogleConnectionError as exc:
        raise unconfirmed() from exc
    if existing.get("id") == event_id and _same_booking(existing, plan):
        return existing
    cancelled = existing.get("status") == "cancelled"
    raise GoogleConnectionError(
        "The previous booking was cancelled. Review recovery before booking again."
        if cancelled
        else "The existing event differs from the review. Review it again.",
        status_code=409,
        reason_code="calendar_cancelled_requires_review"
        if cancelled
        else "calendar_diverged_requires_review",
    )


def reject_board_conflicts(*, planned: object, current: list[dict[str, Any]]) -> None:
    if planned != current or current:
        raise GoogleConnectionError(
            "This time is no longer free across the checked accounts. Choose another opening.",
            status_code=409,
            reason_code="calendar_availability_changed",
        )


def event_payload(plan: dict[str, Any]) -> dict[str, Any]:
    body = {
        "summary": plan["title"],
        "description": plan["description"] or None,
        "location": plan["location"] or None,
        "start": {"dateTime": plan["start_at"], "timeZone": plan["time_zone"]},
        "end": {"dateTime": plan["end_at"], "timeZone": plan["time_zone"]},
        "attendees": [{"email": email} for email in plan["attendees"]],
    }
    if plan.get("focus_block"):
        from hushh_mcp.services.calendar_insights_memory import FOCUS_PROPERTY

        body.update(
            visibility="private",
            transparency="opaque",
            extendedProperties={"private": {FOCUS_PROPERTY: "1"}},
        )
    if plan.get("all_day"):
        body["start"] = {"date": plan["start_date"]}
        body["end"] = {"date": plan["end_date"]}
    if plan.get("recurrence"):
        body["recurrence"] = plan["recurrence"]
    body.update(plan.get("kept_fields") or {})
    if "reminders" in plan:
        body["reminders"] = plan["reminders"]
    if plan.get("meeting_type", "google_meet") == "google_meet":
        body["conferenceData"] = {
            "createRequest": {
                "requestId": plan["conference_request_id"],
                "conferenceSolutionKey": {"type": "hangoutsMeet"},
            }
        }
    from hushh_mcp.services.advisor_calendar_binding import bind_event

    bind_event(body, plan)
    return body


def _opening_selection(raw: Any, plan: dict[str, Any]) -> CalendarOpeningSelection:
    try:
        selection = CalendarOpeningSelection.model_validate(raw)
        if (
            selection.calendar_id != plan["calendar_id"]
            or selection.slot.start_at != plan["start_at"]
            or selection.slot.end_at != plan["end_at"]
            or selection.time_zone != plan["time_zone"]
        ):
            raise ValueError("Opening target changed")
    except (ValidationError, TypeError, ValueError, KeyError) as exc:
        raise GoogleConnectionError(
            "Calendar slot review changed. Check openings again.", status_code=409
        ) from exc
    return selection


async def check_opening(
    calendar: GoogleCalendarService,
    *,
    user_id: str,
    plan: dict[str, Any],
    binding: tuple[str, ...] | None,
) -> None:
    """A slot reference is free-only, both before review and before dispatch."""
    if plan.get("shared_opening_selection"):
        await _check_shared_opening(calendar, user_id=user_id, plan=plan)
        return
    selection = _opening_selection(plan["opening_selection"], plan)
    if instant(selection.slot.start_at) <= datetime.now(UTC) or not binding:
        raise GoogleConnectionError("This slot expired. Check openings again.", status_code=409)
    if selection.coverage_policy == "board_default":
        from hushh_mcp.services.calendar_schedule_service import CalendarScheduleService

        schedule = CalendarScheduleService(calendar=calendar)
        inventory = await schedule._included_calendars(user_id, binding=binding)
        selected, _ = schedule._availability_selection(inventory)
        if set(schedule.opening_calendar_ids(selected)) != set(selection.calendar_ids):
            raise GoogleConnectionError(
                "Calendar coverage changed. Check openings again.",
                status_code=409,
                reason_code="calendar_selection_changed",
            )
        busy = await schedule._busy_intervals(
            user_id=user_id,
            start=instant(selection.slot.start_at),
            end=instant(selection.slot.end_at),
            calendar_ids=selection.calendar_ids,
            binding=binding,
        )
    else:
        result = await calendar.freebusy(
            user_id=user_id,
            start_at=selection.slot.start_at,
            end_at=selection.slot.end_at,
            calendar_ids=selection.calendar_ids,
            expected_binding=binding,
        )
        busy = calendar._merged_busy_intervals(
            calendars=result.get("calendars"),
            range_start=instant(selection.slot.start_at),
            range_end=instant(selection.slot.end_at),
        )
    if busy:
        raise GoogleConnectionError(
            "This slot is no longer free. Check openings again.",
            status_code=409,
            reason_code="calendar_availability_changed",
        )
    await calendar._check_read_binding(user_id, binding)


def _shared_opening_selection(raw: Any, plan: dict[str, Any]) -> CalendarSharedOpeningSelection:
    try:
        selection = CalendarSharedOpeningSelection.model_validate(raw)
        if (
            plan["calendar_id"] != "primary"
            or plan["account_id"] not in {item.account_id for item in selection.board_accounts}
            or selection.slot.start_at != plan["start_at"]
            or selection.slot.end_at != plan["end_at"]
            or selection.time_zone != plan["time_zone"]
        ):
            raise ValueError("Shared opening target changed")
    except (ValidationError, TypeError, ValueError, KeyError) as exc:
        raise GoogleConnectionError(
            "Calendar slot review changed. Check openings again.", status_code=409
        ) from exc
    return selection


async def _check_shared_opening(
    calendar: GoogleCalendarService, *, user_id: str, plan: dict[str, Any]
) -> None:
    selection = _shared_opening_selection(plan["shared_opening_selection"], plan)
    if instant(selection.slot.start_at) <= datetime.now(UTC):
        raise GoogleConnectionError("This slot expired. Check openings again.", status_code=409)
    # Use Board's existing full-account coverage, grant and write-permission
    # authority, comparing the ORIGINAL read snapshots before sealing anything.
    checked = {
        **plan,
        "checked_account_ids": [item.account_id for item in selection.board_accounts],
        "board_accounts": [item.model_dump() for item in selection.board_accounts],
    }
    if await board_booking_state(calendar, user_id=user_id, plan=checked):
        raise GoogleConnectionError(
            "This slot is no longer free. Check openings again.",
            status_code=409,
            reason_code="calendar_availability_changed",
        )
