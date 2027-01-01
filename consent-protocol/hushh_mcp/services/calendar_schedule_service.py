"""Connected Calendar workspace. Live reads and narrowly reviewed attendance.

No event cache or booking authority: public links disclose only explicitly
reviewed alternatives, recheck them live, and let the organizer reply/update
its own meeting. Opaque encrypted capabilities are account/grant bound.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import ipaddress
import json
import logging
import re
import secrets
from dataclasses import replace
from datetime import UTC, datetime, time, timedelta
from datetime import date as local_date
from functools import partial
from typing import Any, Literal
from urllib.parse import quote, urlparse
from zoneinfo import ZoneInfo

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from hushh_mcp.runtime_settings import get_app_runtime_settings, get_core_security_settings
from hushh_mcp.services.calendar_attendance_confirmation import (
    claim_attendance_review,
    preflight_direct_attendance_grant,
    recheck_accepted_invitation,
    require_review_account_email,
    require_rsvp_review,
    selected_organizer_sender,
    send_reviewed_organizer_mail,
)
from hushh_mcp.services.calendar_decline_comment import clean_decline_reason, patch_with_comment
from hushh_mcp.services.calendar_holds import CalendarHoldService, hold_hours, holds_enabled
from hushh_mcp.services.calendar_invitations import can_reply, own_attendee
from hushh_mcp.services.calendar_series_reply import CHOSEN_UNCONFIRMED, SeriesReply, SeriesScope
from hushh_mcp.services.gmail_delivery_service import get_gmail_delivery_service
from hushh_mcp.services.google_calendar_service import (
    GoogleCalendarService,
    get_google_calendar_service,
)
from hushh_mcp.services.google_connection_service import GoogleConnectionError
from hushh_mcp.services.product_value_receipts import capture_value_epoch, record_calendar_effect

logger = logging.getLogger(__name__)

_READABLE_CALENDAR_ROLES = frozenset({"reader", "writer", "owner", "writerWithoutPrivateAccess"})
_INVENTORY_MAX = 100
_PAGE_MAX = 10
# Other people shown beside the owner when proposing a time; the organizer is always one of them.
_DAY_VIEW_PEOPLE = 8
AttendanceReviewKind = Literal["legacy_owner", "workspace", "rsvp"]


def _error(message: str, status: int = 422, reason: str = "calendar_invalid_request"):
    return GoogleConnectionError(message, status_code=status, reason_code=reason)


def _require_reply(current: str | None, requested: str, *, mail_only_retry: bool = False) -> None:
    if mail_only_retry:
        if current != "declined" or requested != "declined":
            raise _error(
                "This invitation is no longer declined. Review it again before sending Mail.",
                409,
            )
        return
    if not can_reply(current, requested):
        raise _error(
            "You already responded to this invitation.",
            409,
            "calendar_invitation_already_responded",
        )


def _recipient_origin(value: str | None) -> str:
    """Emails must never carry an owner-local development link."""
    try:
        url = urlparse(value or "")
        host = (url.hostname or "").rstrip(".").lower()
        try:
            address = ipaddress.ip_address(host)
            publicly_addressed = address.is_global and not address.is_multicast
        except ValueError:
            publicly_addressed = bool(
                re.fullmatch(
                    r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?",
                    host,
                )
            ) and not host.endswith((".localhost", ".local", ".internal"))
        if (
            url.scheme != "https"
            or not publicly_addressed
            or url.username is not None
            or url.password is not None
            or url.port not in (None, 443)
            or url.path not in ("", "/")
            or url.query
            or url.fragment
        ):
            raise ValueError()
    except ValueError as exc:
        raise _error(
            "A public HTTPS Calendar link must be configured before offering another time.",
            503,
            "calendar_rescheduling_unavailable",
        ) from exc
    return (value or "").rstrip("/")


def proposed_time_paragraph(
    start_at: str, end_at: str, minutes: int, time_zone: str, *, hold: bool
) -> str:
    """The exact time an owner offers, as the organizer's email states it.

    One wording for a shared owner's reviewed email and a private agent's draft, so the
    owner reviews the same sentence whichever cloud holds their Google login.
    """
    display_zone = ZoneInfo(time_zone)
    start, end = (
        datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(display_zone)
        for value in (start_at, end_at)
    )
    whole_day = whole_local_day(start, end, time_zone)
    if whole_day:
        text = f"\n\nProposed time: {start:%a %d %b %Y}, all day ({time_zone}). "
    else:
        until = f"{end:%H:%M}" if end.date() == start.date() else f"{end:%a %d %b %Y, %H:%M}"
        text = f"\n\nProposed time: {start:%a %d %b %Y, %H:%M} – {until} ({time_zone}), {minutes} minutes. "
    text += "Please confirm and update your invitation."
    if hold:
        text += f"\nI am holding this {'day' if whole_day else 'time'} for {hold_hours()} hours."
    return text


def whole_local_day(start: datetime, end: datetime, time_zone: str) -> bool:
    """Whether these instants are exactly one civil day in this zone, however many hours it has."""
    try:
        day = start.astimezone(ZoneInfo(time_zone)).date().isoformat()
        return local_day_window(day, time_zone) == (start.astimezone(UTC), end.astimezone(UTC))
    except (GoogleConnectionError, ValueError, KeyError):
        return False


def signed_message(body: str, signature: str) -> str:
    """``body`` closed with the owner's name, once. A message already signed is left as written."""
    name = " ".join(signature.split())
    if not name or re.search(r"\nbest regards,?[ \t]*(\n[^\n]*)?\s*$", body, re.IGNORECASE):
        return body
    return f"{body.rstrip()}\n\nBest regards,\n{name}"


def _instant(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def day_window(
    date: str, time_zone: str, start_time: str = "00:00", end_time: str = "24:00"
) -> tuple[datetime, datetime]:
    """Convert civil boundaries separately; a local day can be 23 or 25 hours.

    Ambiguous/nonexistent editable boundaries require correction rather than
    silently choosing one occurrence of a wall-clock time.
    """
    try:
        day, zone = local_date.fromisoformat(date), ZoneInfo(time_zone)

        def boundary(value: str, *, end: bool) -> datetime:
            if value == "24:00" and end:
                naive = datetime.combine(day + timedelta(days=1), time())
            else:
                if len(value) != 5 or value[2] != ":":
                    raise ValueError()
                clock = time.fromisoformat(value)
                naive = datetime.combine(day, clock)
            candidates = {
                naive.replace(tzinfo=zone, fold=fold).astimezone(UTC)
                for fold in (0, 1)
                if naive.replace(tzinfo=zone, fold=fold)
                .astimezone(UTC)
                .astimezone(zone)
                .replace(tzinfo=None)
                == naive
            }
            if len(candidates) != 1:
                raise ValueError(
                    "This time is skipped or repeated by daylight saving; choose another boundary."
                )
            return candidates.pop()

        start, end = boundary(start_time, end=False), boundary(end_time, end=True)
        if end <= start:
            raise ValueError("Availability end must be after start on the selected date.")
        return start, end
    except (ValueError, KeyError) as exc:
        raise _error(str(exc) or "Choose a valid date, time zone and availability window.") from exc


def local_day_window(date: str, time_zone: str) -> tuple[datetime, datetime]:
    """First instant of each civil date, including midnight offset transitions.

    Editable booking boundaries remain strict in day_window. For a full day,
    repeated midnight starts at its first occurrence; skipped midnight starts
    at the first existing local time. No fixed 24-hour duration is assumed.
    """
    try:
        day, zone = local_date.fromisoformat(date), ZoneInfo(time_zone)

        def first_instant(target):
            midnight = datetime.combine(target, time())
            candidates = sorted(
                {midnight.replace(tzinfo=zone, fold=fold).astimezone(UTC) for fold in (0, 1)}
            )
            exact = [
                instant
                for instant in candidates
                if instant.astimezone(zone).replace(tzinfo=None) == midnight
            ]
            if exact:
                return exact[0]
            # The two folds bracket the missing midnight. Find the transition
            # into the civil date, rather than shifting midnight by the gap.
            left, right = candidates[0], candidates[-1]
            while right - left > timedelta(microseconds=1):
                middle = left + (right - left) // 2
                if middle.astimezone(zone).date() < target:
                    left = middle
                else:
                    right = middle
            return right

        start, end = first_instant(day), first_instant(day + timedelta(days=1))
        if start >= end:
            raise ValueError("This local date does not exist in the selected time zone.")
        return start, end
    except (ValueError, KeyError, OverflowError) as exc:
        raise _error(str(exc) or "Choose a valid date and time zone.") from exc


class CalendarScheduleService:
    def __init__(self, *, calendar=None, db=None, mail=None):
        self.calendar = calendar or get_google_calendar_service()
        self.db = db or self.calendar.db
        self.mail = mail

    @staticmethod
    def day_window(date: str, time_zone: str, start_time="00:00", end_time="24:00"):
        return day_window(date, time_zone, start_time, end_time)

    async def _sql(self, sql, params):
        return await asyncio.to_thread(self.db.execute_raw, sql, params)

    async def today(
        self,
        *,
        user_id: str,
        date: str,
        time_zone: str,
        include_hidden_invitations: bool = False,
        through: str | None = None,
    ):
        """One civil day, or the inclusive civil dates ``date`` through ``through``.

        The range form feeds the Week and Month views with exactly the same
        per-event contract as a single day, so a meeting never reads differently
        in two views.
        """
        start = day_window(date, time_zone)[0]
        end = day_window(through or date, time_zone)[1]
        binding = await self._read_binding(user_id)
        calendars = await self._included_calendars(user_id, binding=binding)
        unreadable = [
            {**calendar, "reason": "calendar_event_details_unavailable"}
            for calendar in calendars
            if calendar.get("access_role") not in _READABLE_CALENDAR_ROLES
        ]
        semaphore = asyncio.Semaphore(4)

        async def load(calendar):
            async with semaphore:
                return await self._day_events(
                    user_id=user_id,
                    calendar=calendar,
                    date=date,
                    start=start,
                    end=end,
                    binding=binding,
                    include_hidden_invitations=include_hidden_invitations,
                    through=through,
                )

        tasks = [
            asyncio.create_task(load(calendar))
            for calendar in calendars
            if calendar.get("access_role") in _READABLE_CALENDAR_ROLES
        ]
        try:
            groups = await asyncio.gather(*tasks)
        finally:
            for task in tasks:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
        events = [event for group in groups for event in group]
        colors = {}
        if any(event.get("color_id") is not None for event in events):
            colors = await self.calendar.event_colors(user_id=user_id, expected_binding=binding)
            await self.calendar._check_read_binding(user_id, binding)
        for event in events:
            identifier = event.get("color_id")
            if identifier is not None:
                if not isinstance(identifier, str) or identifier not in colors:
                    raise _error(
                        "Event colors could not be checked.", 502, "calendar_invalid_response"
                    )
                event["event_color"] = colors[identifier]
            else:
                event["event_color"] = event.get("calendar_color")
            if event.get("recurring_event_id"):
                # Tells the app this server can answer more than one date. An older one says nothing.
                event["series_reply"] = True
        events.sort(
            key=lambda event: (
                self._event_sort_time(event, time_zone),
                event["calendar_id"],
                event["id"],
            )
        )
        await self.calendar._check_read_binding(user_id, binding)
        return {
            "events": events,
            "date": date,
            **({"through": through} if through else {}),
            "time_zone": time_zone,
            "calendars": calendars,
            "unreadable_calendars": unreadable,
            "calendar_options": self._availability_options(calendars),
        }

    async def _day_events(
        self,
        *,
        user_id,
        calendar,
        date,
        start,
        end,
        binding,
        include_hidden_invitations=False,
        through=None,
    ):
        # Google matches all-day dates using the source calendar's zone. Fetch
        # around both civil days, then apply the selected day's exact contract.
        action_id = "primary" if calendar.get("primary") is True else calendar["id"]
        query_start, query_end = start - timedelta(days=2), end + timedelta(days=2)
        if calendar.get("time_zone"):
            try:
                source_start = day_window(date, calendar["time_zone"])[0]
                source_end = day_window(through or date, calendar["time_zone"])[1]
                query_start, query_end = min(start, source_start), max(end, source_end)
            except GoogleConnectionError:
                # Some valid source zones skip/repeat midnight. Keep the broad
                # safe query; exact selected-day filtering still happens below.
                pass
        events, page, seen_pages = {}, None, set()
        for _ in range(_PAGE_MAX):
            response = await self.calendar.list_events(
                user_id=user_id,
                calendar_id=action_id,
                start_at=query_start.isoformat(),
                end_at=query_end.isoformat(),
                max_results=250,
                page_token=page,
                expected_binding=binding,
                include_hidden_invitations=include_hidden_invitations,
            )
            await self.calendar._check_read_binding(user_id, binding)
            for event in response["events"]:
                if event.get("status") == "cancelled":
                    continue
                if not isinstance(event.get("id"), str) or not event["id"]:
                    raise _error(
                        "The day's events could not be checked.", 502, "calendar_invalid_response"
                    )
                if not self._event_in_day(event, date=date, start=start, end=end, through=through):
                    continue
                events[event["id"]] = {
                    **event,
                    "calendar_id": action_id,
                    "source_calendar_id": calendar["id"],
                    "source_time_zone": calendar.get("time_zone"),
                    "calendar_name": calendar["name"],
                    "calendar_color": calendar.get("background_color"),
                    "calendar_foreground_color": calendar.get("foreground_color"),
                    "can_decline": action_id == "primary" and event.get("can_decline") is True,
                }
            page = response.get("next_page_token")
            if not page:
                if response.get("truncated"):
                    raise _error(
                        "The day's events could not be fully loaded.",
                        502,
                        "calendar_invalid_response",
                    )
                return list(events.values())
            if page in seen_pages:
                raise _error(
                    "The day's events could not be fully loaded.", 502, "calendar_invalid_response"
                )
            seen_pages.add(page)
        raise _error("Too many events to load this day. Open Google Calendar to see them all.")

    @staticmethod
    def _event_in_day(event, *, date, start, end, through=None):
        try:
            left, right = event["start"], event["end"]
            if left.get("date") and right.get("date"):
                first = local_date.fromisoformat(left["date"])
                last = local_date.fromisoformat(right["date"])
                if last <= first:
                    raise ValueError()
                # An all-day event ends on an exclusive civil date.
                return first <= local_date.fromisoformat(through or date) and last > (
                    local_date.fromisoformat(date)
                )
            first = datetime.fromisoformat(left["dateTime"].replace("Z", "+00:00"))
            last = datetime.fromisoformat(right["dateTime"].replace("Z", "+00:00"))
            if first.tzinfo is None or last.tzinfo is None or last <= first:
                raise ValueError()
            return first < end and last > start
        except (AttributeError, KeyError, TypeError, ValueError) as exc:
            raise _error(
                "The day's events could not be checked.", 502, "calendar_invalid_response"
            ) from exc

    @staticmethod
    def _event_sort_time(event, time_zone):
        value = event["start"]
        if value.get("dateTime"):
            return datetime.fromisoformat(value["dateTime"].replace("Z", "+00:00")).timestamp()
        return datetime.combine(
            local_date.fromisoformat(value["date"]), time(), ZoneInfo(time_zone)
        ).timestamp()

    async def _read_binding(self, user_id: str):
        binding = await self.calendar.connections.read_grant_binding(
            user_id=user_id, service="calendar"
        )
        if not binding:
            raise _error(
                "Reconnect Calendar to continue.", 401, "calendar_reauthorization_required"
            )
        return binding

    async def _included_calendars(self, user_id: str, *, binding=None):
        binding = binding or await self._read_binding(user_id)
        calendars, page, seen_pages = {}, None, set()
        for _ in range(_PAGE_MAX):
            response = await self.calendar.list_calendars(
                user_id=user_id, max_results=250, page_token=page, expected_binding=binding
            )
            await self.calendar._check_read_binding(user_id, binding)
            items = response.get("calendars")
            if not isinstance(items, list) or any(
                not isinstance(item, dict) or not isinstance(item.get("id"), str) or not item["id"]
                for item in items
            ):
                raise _error(
                    "Calendar inventory could not be checked.", 502, "calendar_invalid_response"
                )
            for item in items:
                if item["id"] in calendars:
                    raise _error(
                        "Calendar inventory could not be fully checked.",
                        502,
                        "calendar_invalid_response",
                    )
                calendars[item["id"]] = item
            if len(calendars) > _INVENTORY_MAX:
                raise _error(
                    "More than 100 calendars are connected. Calendar could not be fully checked."
                )
            page = response.get("next_page_token")
            if not page:
                if response.get("truncated") or not calendars:
                    raise _error(
                        "Calendar inventory could not be fully checked.",
                        502,
                        "calendar_invalid_response",
                    )
                return list(calendars.values())
            if page in seen_pages:
                raise _error(
                    "Calendar inventory could not be fully checked.",
                    502,
                    "calendar_invalid_response",
                )
            seen_pages.add(page)
        raise _error(
            "Calendar inventory could not be fully checked.", 502, "calendar_invalid_response"
        )

    async def _busy_intervals(self, *, user_id, start, end, calendar_ids, binding):
        if not calendar_ids or len(calendar_ids) > _INVENTORY_MAX:
            raise _error(
                "Calendar availability could not be fully checked.",
                502,
                "calendar_invalid_response",
            )
        semaphore = asyncio.Semaphore(3)

        async def check_batch(identifiers):
            async with semaphore:
                response = await self.calendar.freebusy(
                    user_id=user_id,
                    start_at=GoogleCalendarService._utc_iso(start),
                    end_at=GoogleCalendarService._utc_iso(end),
                    calendar_ids=identifiers,
                    expected_binding=binding,
                )
                await self.calendar._check_read_binding(user_id, binding)
                calendars = response.get("calendars")
                if not isinstance(calendars, dict) or any(
                    identifier not in calendars for identifier in identifiers
                ):
                    raise _error(
                        "Availability could not be fully checked.", 502, "calendar_invalid_response"
                    )
                return calendars

        tasks = [
            asyncio.create_task(check_batch(calendar_ids[offset : offset + 20]))
            for offset in range(0, len(calendar_ids), 20)
        ]
        try:
            batches = await asyncio.gather(*tasks)
        finally:
            for task in tasks:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
        combined = {key: value for batch in batches for key, value in batch.items()}
        return self.calendar._merged_busy_intervals(
            calendars=combined, range_start=start, range_end=end
        )

    @staticmethod
    def _free_gaps(start, end, busy):
        gaps, cursor = [], start
        for left, right in [*busy, (end, end)]:
            if left > cursor:
                gaps.append((cursor, left))
            cursor = max(cursor, right)
        return gaps

    @staticmethod
    def _availability_options(calendars, overrides=None):
        # Google owns this exact feed namespace. Titles, access roles and
        # CalendarList.selected describe neither holiday identity nor consent
        # to block time. Unknown feeds remain included until explicitly excluded.
        overrides = overrides or {}
        options = []
        for calendar in calendars:
            default_included = not bool(
                re.fullmatch(
                    r"[a-zA-Z0-9_.-]+#holiday@group\.v\.calendar\.google\.com", calendar["id"]
                )
            )
            options.append(
                {
                    **calendar,
                    "availability_default_included": default_included,
                    "availability_included": overrides.get(calendar["id"], default_included),
                }
            )
        return options

    def _availability_selection(self, calendars, overrides=None):
        """One selection policy for Free time and confirmation-bound booking checks."""
        options = self._availability_options(calendars)
        overrides = overrides if overrides is not None else {}
        identifiers = {calendar["id"] for calendar in calendars}
        if (
            not isinstance(overrides, dict)
            or len(overrides) > _INVENTORY_MAX
            or any(
                key not in identifiers or type(value) is not bool
                for key, value in overrides.items()
            )
        ):
            error = _error(
                "Calendar selection changed. Review your calendars in settings.",
                409,
                "calendar_selection_changed",
            )
            error.calendar_options = options
            raise error
        options = self._availability_options(calendars, overrides)
        calendars = [calendar for calendar in options if calendar["availability_included"]]
        if not calendars:
            error = _error(
                "Choose at least one calendar for availability in settings.",
                422,
                "calendar_selection_empty",
            )
            error.calendar_options = options
            raise error
        return calendars, options

    @staticmethod
    def opening_calendar_ids(calendars):
        """Use the provider's verified primary identity, never an extra calendar."""
        return ["primary" if item.get("primary") is True else item["id"] for item in calendars]

    async def openings_in_window(
        self,
        *,
        user_id,
        start_at,
        end_at,
        duration_minutes,
        limit,
        expected_binding=None,
        extra_busy_intervals: list[tuple[datetime, datetime]] | None = None,
        spread=None,
    ):
        start_at, end_at = self.calendar._read_window(start_at, end_at)
        start, end = datetime.fromisoformat(start_at), datetime.fromisoformat(end_at)
        binding = await self._read_binding(user_id)
        if expected_binding is not None and binding != expected_binding:
            raise _error("Calendar connection changed.", 409, "calendar_connection_changed")
        inventory = await self._included_calendars(user_id, binding=binding)
        calendars, _ = self._availability_selection(inventory)
        ids = self.opening_calendar_ids(calendars)
        busy = await self._busy_intervals(
            user_id=user_id, start=start, end=end, calendar_ids=ids, binding=binding
        )
        own_busy = busy
        if extra_busy_intervals:
            busy = GoogleCalendarService.merge_busy_intervals(
                [*busy, *extra_busy_intervals],
                range_start=start,
                range_end=end,
            )
        from hushh_mcp.services.calendar_booking_store import internal_schedule
        from hushh_mcp.services.calendar_opening_selection import choose_openings

        schedule = await internal_schedule(self.calendar, user_id)
        gaps = self._free_gaps(start, end, busy)
        if schedule:
            gaps = [
                (max(a, left), min(b, right))
                for left, right in schedule.windows(start, end)
                for a, b in gaps
                if a < right and b > left
            ]
            # The owner's own weekly hours say more than a general idea of daytime.
            spread = replace(spread, daytime_only=False) if spread else None
        options = choose_openings(
            gaps,
            duration_minutes,
            limit,
            window_start=start,
            window_end=end,
            spread=spread,
            own_busy=own_busy,
        )
        await self.calendar._check_read_binding(user_id, binding)
        return {
            "time_min": start_at,
            "time_max": end_at,
            "duration_minutes": duration_minutes,
            "calendar_ids": ids,
            "coverage_policy": "board_default",
            "coverage_complete": True,
            **options,
        }

    async def free_windows(
        self,
        *,
        user_id,
        date,
        time_zone,
        duration_minutes,
        start_time="00:00",
        end_time="24:00",
        calendar_overrides=None,
        max_windows: int | None = 3,
    ):
        if not 15 <= duration_minutes <= 180:
            raise _error("Choose a length from 15 minutes to 3 hours.")
        start, end = (
            local_day_window(date, time_zone)
            if (start_time, end_time) == ("00:00", "24:00")
            else day_window(date, time_zone, start_time, end_time)
        )
        binding = await self._read_binding(user_id)
        calendars = await self._included_calendars(user_id, binding=binding)
        await self.calendar._check_read_binding(user_id, binding)
        calendars, options = self._availability_selection(calendars, calendar_overrides)
        next_minute = (datetime.now(UTC) + timedelta(minutes=1)).replace(second=0, microsecond=0)
        offer_start = min(max(start, next_minute), end)
        try:
            busy = (
                await self._busy_intervals(
                    user_id=user_id,
                    start=start,
                    end=end,
                    calendar_ids=[item["id"] for item in calendars],
                    binding=binding,
                )
                if start < end
                else []
            )
        except GoogleConnectionError as error:
            await self.calendar._check_read_binding(user_id, binding)
            # Scope selection conflicts to Free time; shared chat/voice callers
            # retain the provider service's existing unavailable status.
            if error.reason_code == "calendar_unreadable":
                error.status_code = 409
            # Owner-only selection metadata enables recovery without declaring
            # partial availability or exposing any event contents.
            if error.reason_code in {
                "calendar_unreadable",
                "calendar_invalid_response",
                "calendar_provider_unavailable",
            }:
                error.calendar_options = options
            raise
        windows = [
            {
                "start_at": GoogleCalendarService._utc_iso(left),
                "end_at": GoogleCalendarService._utc_iso(right),
                "duration_minutes": int((right - left).total_seconds() // 60),
            }
            for left, right in self._free_gaps(offer_start, end, busy)
            if right - left >= timedelta(minutes=duration_minutes)
        ]
        await self.calendar._check_read_binding(user_id, binding)
        return {
            "windows": windows if max_windows is None else windows[:max_windows],
            "full_count": len(windows),
            "requested_duration_minutes": duration_minutes,
            "calendars": calendars,
            "calendar_options": options,
            "date": date,
            "time_zone": time_zone,
            "time_min": GoogleCalendarService._utc_iso(start),
            "time_max": GoogleCalendarService._utc_iso(end),
        }

    async def availability(
        self,
        *,
        user_id: str,
        date: str,
        time_zone: str,
        start_time: str,
        end_time: str,
        duration_minutes: int,
        future_only: bool = False,
        invitation_duration: bool = False,
    ):
        if (
            not (
                invitation_duration
                and isinstance(duration_minutes, int)
                and 1 <= duration_minutes <= 1440
            )
            and not 15 <= duration_minutes <= 180
        ):
            raise _error("Choose a length from 15 minutes to 3 hours.")
        start, end = day_window(date, time_zone, start_time, end_time)
        binding = await self._read_binding(user_id)
        if future_only:
            # Clamp before finding the first opening in each gap; dropping a
            # past candidate afterwards would lose the remaining free gap.
            next_minute = (datetime.now(UTC) + timedelta(minutes=1)).replace(
                second=0, microsecond=0
            )
            start = max(start, next_minute)
            if end - start < timedelta(minutes=duration_minutes):
                raise _error(
                    "No alternative times are available in this window. Choose another date or window."
                )
        calendars = await self._included_calendars(user_id, binding=binding)
        await self.calendar._check_read_binding(user_id, binding)
        calendars, _ = self._availability_selection(calendars)
        # The owning service merges overlapping busy intervals in UTC and fails
        # closed on missing/failed calendars. No client-side slot calculation.
        ids = [item["id"] for item in calendars]
        if len(ids) <= 20 and not invitation_duration:
            result = await self.calendar.find_openings(
                user_id=user_id,
                start_at=start.isoformat().replace("+00:00", "Z"),
                end_at=end.isoformat().replace("+00:00", "Z"),
                duration_minutes=duration_minutes,
                limit=20,
                calendar_ids=ids,
            )
        else:
            busy = await self._busy_intervals(
                user_id=user_id, start=start, end=end, calendar_ids=ids, binding=binding
            )
            from hushh_mcp.services.calendar_opening_selection import opening_options

            result = {
                "time_min": GoogleCalendarService._utc_iso(start),
                "time_max": GoogleCalendarService._utc_iso(end),
                "duration_minutes": duration_minutes,
                "coverage_complete": True,
                **opening_options(self._free_gaps(start, end, busy), duration_minutes, 20),
            }
        await self.calendar._check_read_binding(user_id, binding)
        return {**result, "time_zone": time_zone, "calendars": calendars}

    @staticmethod
    def attendance_patch(
        event: dict[str, Any],
        response_status="declined",
        owner_email=None,
        *,
        verified_series=False,
    ):
        if response_status not in {"accepted", "declined", "tentative"}:
            raise _error("Choose a valid invitation response.")
        organizer = event.get("organizer") or {}
        attendees = event.get("attendees") or []
        matched = own_attendee(event, owner_email, raw=True) if owner_email else None
        own = (
            [matched]
            if matched
            else (
                []
                if owner_email
                else [
                    item
                    for item in attendees
                    if item.get("self") is True and not item.get("organizer")
                ]
            )
        )
        if (
            (organizer.get("self") and not owner_email)
            or (event.get("recurrence") and not verified_series)
            or event.get("status") == "cancelled"
            or event.get("attendeesOmitted")
            or len(own) != 1
            or not own[0].get("email")
        ):
            raise _error(
                "Only your own attendance on a single invitation can be changed.",
                403,
                "calendar_attendance_forbidden",
            )
        # https://developers.google.com/workspace/calendar/api/v3/reference/events
        return {
            "attendeesOmitted": True,
            "attendees": [{"email": own[0]["email"], "responseStatus": response_status}],
        }

    @staticmethod
    def _key(purpose: str):
        secret = get_core_security_settings().app_signing_key
        if not secret:
            raise _error("Calendar review is unavailable.", 503)
        return hashlib.sha256((purpose + secret).encode()).digest()

    @classmethod
    def _seal(cls, plan: dict, purpose: str):
        nonce = secrets.token_bytes(12)
        encrypted = AESGCM(cls._key(purpose)).encrypt(
            nonce, json.dumps(plan).encode(), purpose.encode()
        )
        return base64.urlsafe_b64encode(nonce + encrypted).decode().rstrip("=")

    @classmethod
    def _open(cls, token: str, purpose: str, *, max_length: int = 40000):
        try:
            if not 40 <= len(token) <= max_length:
                raise ValueError()
            raw = base64.urlsafe_b64decode(token + "=" * (-len(token) % 4))
            plan = json.loads(
                AESGCM(cls._key(purpose)).decrypt(raw[:12], raw[12:], purpose.encode())
            )
            if plan["expires"] <= datetime.now(UTC).timestamp():
                raise ValueError()
            return plan
        except Exception as exc:
            raise _error(
                "This Calendar link or review expired. Ask for a new one.",
                410,
                "calendar_review_expired",
            ) from exc

    async def invitations(self, *, user_id, **kwargs):
        from hushh_mcp.services.calendar_invitation_review import review_invitations
        from hushh_mcp.services.calendar_invitations import invitation_snapshot

        if kwargs.get("binding") or kwargs.get("include_window_events"):
            return await invitation_snapshot(self, user_id=user_id, **kwargs)
        binding = await self._read_binding(user_id)
        data = await invitation_snapshot(self, user_id=user_id, binding=binding, **kwargs)
        return await review_invitations(self, data, user_id, binding)

    async def _event(
        self,
        user_id: str,
        event_id: str,
        calendar_id: str,
        expected_binding=None,
        response_status="declined",
    ):
        if not calendar_id or len(calendar_id) > 1024 or not event_id or len(event_id) > 2048:
            raise _error("Choose a valid invitation.")
        if calendar_id != "primary":
            calendars = await self._included_calendars(user_id, binding=expected_binding)
            if calendar_id not in {c["id"] for c in calendars}:
                raise _error("This calendar is no longer accessible.", 403)
        event = await self.calendar._request(
            user_id=user_id,
            method="GET",
            path=f"/calendars/{quote(calendar_id, safe='')}/events/{quote(event_id, safe='')}",
            access="manage",
            expected_binding=expected_binding,
        )
        status = await self.calendar.connections.status(user_id=user_id, service="calendar")
        email = str(status.get("google_email") or "").lower()
        if not email:
            raise _error(
                "Your Calendar account could not be verified.", 403, "calendar_attendance_forbidden"
            )
        patch = self.attendance_patch(event, response_status, email)
        if not event.get("etag"):
            raise _error("The invitation could not be checked. Try again.", 502)
        return event, patch, email

    async def _invitation_focus(self, *, user_id, event, calendar_id, time_zone, binding):
        """The invitation as the availability readers take it: its summary and the zone it was made in."""
        calendars = await self._included_calendars(user_id, binding=binding)
        source = next(
            (
                c
                for c in calendars
                if c["id"] == calendar_id or (calendar_id == "primary" and c.get("primary"))
            ),
            {},
        )
        return {
            **self.calendar._event_summary(event),
            "calendar_id": calendar_id,
            "source_time_zone": source.get("time_zone") or time_zone,
        }

    @staticmethod
    def day_view_people(
        event: dict[str, Any], owner_email: str, exclude: frozenset[str] | set[str] = frozenset()
    ) -> list[dict[str, Any]]:
        """The people whose day is worth showing next to the owner's: organizer first, at most eight.

        Chosen here from the invitation itself, never by the caller, so a request cannot ask for
        anyone else's calendar. The owner, rooms and resources, and people who declined are left
        out; the organizer always stays, since they are the one who decides. ``exclude`` holds
        addresses already shown as the owner (their other connected accounts, case-folded), so
        one person is never both "You" and a colleague column.
        """
        raw_organizer = event.get("organizer")
        organizer = raw_organizer if isinstance(raw_organizer, dict) else {}
        organizer_email = str(organizer.get("email") or "").strip()
        owner_addresses = {owner_email.casefold(), *exclude}
        order = {"accepted": 1, "tentative": 2, "needsAction": 3}
        people: dict[str, dict[str, Any]] = {}
        for item in event.get("attendees") or []:
            if not isinstance(item, dict):
                continue
            email = str(item.get("email") or "").strip()
            key = email.casefold()
            if (
                not email
                or "@" not in email
                or key in owner_addresses
                or item.get("self") is True
                or item.get("resource") is True
            ):
                continue
            is_organizer = item.get("organizer") is True or key == organizer_email.casefold()
            if item.get("responseStatus") == "declined" and not is_organizer:
                continue
            people[key] = {
                "email": email,
                "label": str(item.get("displayName") or email).strip()[:200] or email,
                "organizer": is_organizer,
                "rank": 0 if is_organizer else order.get(str(item.get("responseStatus")), 4),
            }
        if organizer_email and organizer_email.casefold() not in people:
            if (
                organizer_email.casefold() not in owner_addresses
                and organizer.get("self") is not True
            ):
                people[organizer_email.casefold()] = {
                    "email": organizer_email,
                    "label": str(organizer.get("displayName") or organizer_email).strip()[:200]
                    or organizer_email,
                    "organizer": True,
                    "rank": 0,
                }
        ranked = sorted(
            people.values(), key=lambda person: (person["rank"], person["label"].casefold())
        )
        return ranked[:_DAY_VIEW_PEOPLE]

    async def invitation_day_view(
        self,
        *,
        user_id,
        event_id,
        calendar_id,
        time_zone,
        date,
        expected_account_email=None,
    ):
        """One local day for proposing a new time: the owner's busy time and the other people's.

        Read only; nothing is written. Free/busy decides who is busy; ``events`` then names that
        busy time where the owner's own accounts may see the meeting, as Google Calendar shows
        them, and is left out where they may not. Never a body, place, guest or link of anyone
        else's calendar. The owner's side is every connected account (an account that could not be
        read is named, never taken as free). Each other person is ``known`` with their busy time,
        or ``unknown`` with a reason (not shared with this account, or unavailable): unknown is
        never free, and one person who cannot be read never blocks the day.
        """
        from hushh_mcp.services.calendar_account_board_service import CalendarAccountBoardService

        binding = await self._read_binding(user_id)
        event, _patch, email = await self._event(
            user_id, event_id, calendar_id, binding, "declined"
        )
        require_review_account_email(expected_account_email, email)
        focus = await self._invitation_focus(
            user_id=user_id,
            event=event,
            calendar_id=calendar_id,
            time_zone=time_zone,
            binding=binding,
        )
        owner = getattr(self.calendar.connections, "owner", self.calendar.connections)
        view = await CalendarAccountBoardService(owner).day_view(
            user_id=user_id, focus=focus, time_zone=time_zone, date=date
        )
        window = view["window"]
        seen = await self._day_people(
            user_id=user_id,
            event=event,
            owner_email=email,
            binding=binding,
            start_at=window["start_at"],
            end_at=window["end_at"],
        )
        own_names, names = await CalendarAccountBoardService(owner).meeting_names(
            user_id=user_id,
            people={
                person["email"]: person["busy"]
                for person in seen["people"]
                if person["status"] == "known"
            },
            own_busy=[
                (_instant(item["start_at"]), _instant(item["end_at"])) for item in view["busy"]
            ],
            identities=seen["identities"],
            invited_account_id=str(getattr(self.calendar.connections, "account_id", "default")),
            invited_calendar=self.calendar,
            invited_binding=binding,
            start=_instant(window["start_at"]),
            end=_instant(window["end_at"]),
        )
        await self.calendar._check_read_binding(user_id, binding)
        columns = [
            {
                "key": f"p{index}",
                "label": person["label"],
                "organizer": person["organizer"],
                "status": person["status"],
                "reason": person["reason"],
                "busy": [
                    {
                        "start_at": GoogleCalendarService._utc_iso(left),
                        "end_at": GoogleCalendarService._utc_iso(right),
                    }
                    for left, right in person["busy"]
                ],
                **({"events": names[person["email"]]} if names.get(person["email"]) else {}),
            }
            for index, person in enumerate(seen["people"])
        ]
        return {
            "date": date,
            "time_zone": time_zone,
            "you": {**view, "events": own_names} if own_names else view,
            "people": columns,
            "workspace_domain": seen["workspace_domain"],
        }

    async def _day_people(
        self, *, user_id, event, owner_email, binding, start_at, end_at
    ) -> dict[str, Any]:
        """The other people on the invitation for one stretch, as the owner's accounts can see them.

        Free/busy only. The account that received the invitation is asked first. A colleague it
        cannot see (an invitation read on a personal address, say, to a work meeting) is then
        asked about through the owner's own connected account on the colleague's domain, if there
        is one: the same view Google Calendar gives that account. Anyone still hidden stays
        ``unknown`` and is never free, and nobody who cannot be read blocks the day. The owner's
        other connected addresses are not people: they are already "You".

        ``workspace_domain`` is the one organisation whose calendars stayed hidden because the
        owner has no account on it and could still connect one, else ``None``; it only lets the
        screen say which account to sign in with.
        """
        from hushh_mcp.services.calendar_account_board_service import (
            CalendarAccountBoardService,
            workspace_domain,
        )

        owner = getattr(self.calendar.connections, "owner", self.calendar.connections)
        board = CalendarAccountBoardService(owner)
        identities, capacity = await board.owner_identities(user_id=user_id)
        mine = {str(item.get("google_email") or "").strip().casefold() for item in identities} - {
            ""
        }
        people = self.day_view_people(event, owner_email, exclude=mine)
        emails = [person["email"] for person in people]
        known: dict[str, dict[str, Any]] = {}
        try:
            known = dict(
                await self.calendar.attendee_freebusy(
                    user_id=user_id,
                    start_at=start_at,
                    end_at=end_at,
                    emails=emails,
                    expected_binding=binding,
                )
            )
        except GoogleConnectionError as exc:
            if exc.status_code == 422:
                raise
            # The whole request failed: every person is unknown, and the owner's own day still shows.
        hidden = [email for email in emails if (known.get(email) or {}).get("status") != "known"]
        if hidden and identities:
            known.update(
                await board.colleague_busy(
                    user_id=user_id,
                    emails=hidden,
                    identities=identities,
                    invited_account_id=str(
                        getattr(self.calendar.connections, "account_id", "default")
                    ),
                    start_at=start_at,
                    end_at=end_at,
                )
            )
        seen = []
        for person in people:
            answer = known.get(person["email"]) or {
                "status": "unknown",
                "reason": "unavailable",
                "busy": [],
            }
            seen.append({**person, **{key: answer[key] for key in ("status", "reason", "busy")}})
        connected_domains = {workspace_domain(item.get("google_email")) for item in identities} - {
            None
        }
        sealed = [
            person
            for person in seen
            if person["status"] == "unknown" and person["reason"] == "not_shared"
        ]
        domain_to_connect = None
        if identities and len(identities) < capacity and sealed:
            tally: dict[str, int] = {}
            for person in sealed:
                domain = workspace_domain(person["email"])
                if domain and domain not in connected_domains:
                    tally[domain] = tally.get(domain, 0) + 1
            if tally:
                domain, count = max(tally.items(), key=lambda item: (item[1], item[0]))
                # Only when most of the hidden calendars are one organisation's: a lone outside
                # guest never prompts "sign in with another account".
                if count * 2 > len(sealed):
                    domain_to_connect = domain
        return {"people": seen, "workspace_domain": domain_to_connect, "identities": identities}

    async def _people_busy(
        self, *, user_id, event, owner_email, binding, date, time_zone
    ) -> list[tuple[datetime, datetime]]:
        """Busy time on one local day of every other person on the invitation who can be read.

        What makes a suggested time free for the group and not only for the owner. A person who
        cannot be read adds nothing (unknown is neither busy nor free here, and never blocks), and
        so does a failure to read them at all: the owner's own openings are still offered. A bad
        date is the caller's mistake and is reported as one.
        """
        start, end = day_window(date, time_zone, "00:00", "24:00")
        return await self._people_busy_between(
            start,
            end,
            user_id=user_id,
            event=event,
            owner_email=owner_email,
            binding=binding,
        )

    async def _people_busy_between(
        self, start, end, *, user_id, event, owner_email, binding
    ) -> list[tuple[datetime, datetime]]:
        """``_people_busy`` for any stretch of time, so a search across days can use it."""
        try:
            seen = await self._day_people(
                user_id=user_id,
                event=event,
                owner_email=owner_email,
                binding=binding,
                start_at=start.isoformat().replace("+00:00", "Z"),
                end_at=end.isoformat().replace("+00:00", "Z"),
            )
        except GoogleConnectionError as exc:
            if exc.status_code == 422:
                raise
            return []
        return [
            interval
            for person in seen["people"]
            if person["status"] == "known"
            for interval in person["busy"]
        ]

    async def _invitation_availability(
        self, *, user_id, event, calendar_id, time_zone, binding, suggest=False, opening_date=None
    ):
        """Conflicts for the invitation's whole interval on every connected account.

        Coverage is explicit: an account or calendar that could not be read leaves the
        state unknown, never free. Only the invited account is ever written to.
        """
        from hushh_mcp.services.calendar_invitations import event_bounds, occurrence_key

        focus = await self._invitation_focus(
            user_id=user_id,
            event=event,
            calendar_id=calendar_id,
            time_zone=time_zone,
            binding=binding,
        )
        start, end = event_bounds(focus, time_zone)
        snapshot = await self.invitations(
            user_id=user_id,
            start_at=start.isoformat(),
            end_at=end.isoformat(),
            time_zone=time_zone,
            binding=binding,
        )
        selected = next(
            (
                e
                for e in snapshot["events"]
                if (e["id"] == event["id"] and e["calendar_id"] == calendar_id)
                or occurrence_key(e) == occurrence_key(focus)
            ),
            None,
        )
        if selected is None:
            raise _error("This invitation changed. Load it again before responding.", 409)
        invited_id = getattr(self.calendar.connections, "account_id", "default")
        unreadable = {c["id"] for c in snapshot["unreadable_calendars"]}
        label = lambda c: {"id": c["id"], "name": c.get("name") or ""}  # noqa: E731
        conflicts = [
            {**c, "account_id": invited_id, "account_email": snapshot["account_email"]}
            for c in selected["conflicts"]
        ]
        unchecked = [c["id"] for c in snapshot["unreadable_calendars"]]
        accounts = [
            {
                "account_id": invited_id,
                "account_email": snapshot["account_email"],
                "invited": True,
                "status": "incomplete" if unreadable else "checked",
                "calendars": [label(c) for c in snapshot["calendars"] if c["id"] not in unreadable],
                "unchecked_calendars": [label(c) for c in snapshot["unreadable_calendars"]],
            }
        ]
        owner = getattr(self.calendar.connections, "owner", self.calendar.connections)
        board = None
        if callable(getattr(owner, "calendar_accounts_status", None)):
            from hushh_mcp.services.calendar_account_board_service import (
                CalendarAccountBoardService,
            )

            board = CalendarAccountBoardService(owner)
            try:
                coverage = await board.invitation_coverage(
                    user_id=user_id, focus=focus, invited_account_id=invited_id, time_zone=time_zone
                )
            except GoogleConnectionError as exc:
                # Without the account inventory the other calendars are unknown, not free.
                coverage = {"accounts": []}
                accounts.append(
                    {
                        "account_id": "*",
                        "account_email": None,
                        "invited": False,
                        "status": "unavailable",
                        "reason_code": exc.reason_code or "calendar_accounts_unavailable",
                        "calendars": [],
                        "unchecked_calendars": [],
                    }
                )
                unchecked.append("*:*")
            for other in coverage["accounts"]:
                conflicts.extend(other.pop("conflicts"))
                accounts.append({**other, "invited": False})
                unchecked.extend(
                    f"{other['account_id']}:{c['id']}" for c in other["unchecked_calendars"]
                )
                if other["status"] == "unavailable":
                    unchecked.append(f"{other['account_id']}:*")
        complete = all(item["status"] == "checked" for item in accounts)
        state = "busy" if conflicts else "free" if complete else "unknown"
        openings: list[dict[str, str]] = []
        day: dict[str, Any] | None = None
        if opening_date:
            # Another time on a chosen day does not depend on whether the original is free.
            day = {
                "date": opening_date,
                "openings": [],
                "complete": False,
                "limited": False,
                "accounts": [],
            }
            if board is not None:
                try:
                    day = await board.day_openings(
                        user_id=user_id,
                        focus=focus,
                        time_zone=time_zone,
                        date=opening_date,
                        people_busy=await self._people_busy(
                            user_id=user_id,
                            event=event,
                            owner_email=str(snapshot["account_email"] or ""),
                            binding=binding,
                            date=opening_date,
                            time_zone=time_zone,
                        ),
                    )
                except GoogleConnectionError as exc:
                    if exc.status_code == 422:
                        raise
            openings = day["openings"]
        elif suggest and state == "busy" and board is not None and complete:
            try:
                openings = await board.shared_openings(
                    user_id=user_id,
                    focus=focus,
                    time_zone=time_zone,
                    people_busy=partial(
                        self._people_busy_between,
                        user_id=user_id,
                        event=event,
                        owner_email=str(snapshot["account_email"] or ""),
                        binding=binding,
                    ),
                )
            except GoogleConnectionError:
                openings = []
        return {
            "conflicts": conflicts,
            "unchecked": unchecked,
            "availability": {
                "state": state,
                "complete": complete,
                "checked_at": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
                "accounts": accounts,
                "suggested_openings": openings,
                **(
                    {
                        "openings_date": day["date"],
                        "openings_complete": day["complete"],
                        "openings_limited": day["limited"],
                        "openings_accounts": day.get("accounts", []),
                    }
                    if day is not None
                    else {}
                ),
            },
        }

    async def invitation_decision(
        self,
        *,
        user_id,
        event_id,
        calendar_id,
        time_zone,
        expected_account_email=None,
        opening_date=None,
    ):
        """The invitation's whole interval checked on every connected account, without replying.

        The same check an accept review makes, so what the card shows is what accepting would
        find: the meetings that overlap, which calendars were and were not read, and the earliest
        openings free on every connected account for the full duration. Nothing is written.

        With ``opening_date`` (a local ``YYYY-MM-DD``) the openings are instead the times on that
        day that fit the full length on every connected account, whether or not the original
        request is free, and the answer says whether every calendar was read for that day.
        """
        binding = await self._read_binding(user_id)
        event, _patch, email = await self._event(
            user_id, event_id, calendar_id, binding, "accepted"
        )
        require_review_account_email(expected_account_email, email)
        checked = await self._invitation_availability(
            user_id=user_id,
            event=event,
            calendar_id=calendar_id,
            time_zone=time_zone,
            binding=binding,
            suggest=True,
            opening_date=opening_date,
        )
        await self.calendar._check_read_binding(user_id, binding)
        return {
            "event_id": event_id,
            "calendar_id": calendar_id,
            "account_email": email,
            "conflicts": checked["conflicts"],
            "availability": checked["availability"],
        }

    async def respond_direct(
        self,
        *,
        user_id,
        event_id,
        calendar_id,
        response_status,
        time_zone,
        reason="",
        accept_conflicts=False,
        expected_account_email=None,
        allow_change=False,
        scope: SeriesScope = "instance",
        before_write=None,
    ):
        """Answer one invitation on the owner's own calendar: no email, no hold, no stored review.

        ``scope`` also answers the dates after this one, or the whole repeating meeting.

        The provider's current answer determines what can be sent. Older clients may still
        pass allow_change, which never grants an override. A conditional write protects the
        checked invitation while the owner reviews conflicts.
        """
        if response_status not in {"accepted", "declined", "tentative"}:
            raise _error("Choose a valid invitation response.")
        binding = await self._read_binding(user_id)
        event, patch, email = await self._event(
            user_id, event_id, calendar_id, binding, response_status
        )
        require_review_account_email(expected_account_email, email)
        own = own_attendee(event, email, raw=True) or {}
        _require_reply(own.get("responseStatus"), response_status)
        if response_status == "accepted" and not accept_conflicts:
            checked = await self._invitation_availability(
                user_id=user_id,
                event=event,
                calendar_id=calendar_id,
                time_zone=time_zone,
                binding=binding,
            )
            if checked["availability"]["state"] != "free":
                raise _error(
                    "This time is already booked or could not be fully checked. Confirm to accept anyway.",
                    409,
                    "calendar_conflict_unconfirmed",
                )
        await self.calendar._check_read_binding(user_id, binding)
        comment = clean_decline_reason(reason, response_status)
        target, patch, series = await self._series_target(
            scope,
            event,
            patch,
            response_status,
            user_id=user_id,
            calendar_id=calendar_id,
            email=email,
            binding=binding,
            before_write=before_write,
        )
        result: dict[str, Any] = {
            "calendar": "failed",
            "email": "not_sent",
            "calendar_error": None,
            "email_error": None,
        }
        try:
            response = await self.calendar._request(
                user_id=user_id,
                method="PATCH",
                path=f"/calendars/{quote(calendar_id, safe='')}/events/{quote(target.get('id') or event_id, safe='')}",
                access="manage",
                headers={"If-Match": target["etag"]},
                params={"sendUpdates": "all"},
                payload=patch_with_comment(patch, comment),
                expected_binding=binding,
                **({"before_write": before_write} if before_write else {}),
            )
        except GoogleConnectionError as exc:
            # A write that may have landed is unknown, never failed: the owner checks before retrying.
            result["calendar"] = "unknown" if exc.status_code in (409, 502, 503, 504) else "failed"
            result["calendar_error"] = str(exc)
            return result
        mine = own_attendee(response, email, raw=True) or {}
        if (
            mine.get("responseStatus") != response_status
            or (comment and mine.get("comment") != comment)
            or (series and response.get("id") != target["id"])
        ):
            result["calendar"] = "unknown"
            result["calendar_error"] = (
                "Calendar did not confirm your response. Check the invitation before retrying."
            )
            return result
        result["calendar"] = response_status
        if series:
            result["series"] = await series.finish(scope, event)
            if not series.confirmed:
                result["calendar"], result["calendar_error"] = "unknown", CHOSEN_UNCONFIRMED
        return result

    async def _series_target(
        self, scope: SeriesScope, event, patch, response_status, **owner
    ) -> tuple[dict[str, Any], dict[str, Any], SeriesReply | None]:
        """What the first write answers: this date, or the series itself once it is checked."""
        if scope == "instance":
            return event, patch, None
        if not event.get("recurringEventId"):
            raise _error(
                "This meeting does not repeat any more. Open it again.",
                409,
                "calendar_connection_changed",
            )
        series = SeriesReply(self, response=response_status, **owner)
        if scope == "following":
            return event, patch, series
        master = await series.master(event)
        return (
            master,
            self.attendance_patch(master, response_status, owner["email"], verified_series=True),
            series,
        )

    async def _proposed_time(self, *, user_id, date, time_zone, start_time, end_time):
        """An exact proposal, never represented as a free opening when busy."""
        start, end = day_window(date, time_zone, start_time, end_time)
        if start <= datetime.now(UTC):
            raise _error("Choose a proposed time in the future.")
        binding = await self._read_binding(user_id)
        calendars = await self._included_calendars(user_id, binding=binding)
        calendars, _ = self._availability_selection(calendars)
        busy = await self._busy_intervals(
            user_id=user_id,
            start=start,
            end=end,
            calendar_ids=[item["id"] for item in calendars],
            binding=binding,
        )
        await self.calendar._check_read_binding(user_id, binding)
        return {
            "start_at": GoogleCalendarService._utc_iso(start),
            "end_at": GoogleCalendarService._utc_iso(end),
            "duration_minutes": int((end - start).total_seconds() // 60),
            "calendar_ids": [item["id"] for item in calendars],
            "conflicts": [
                {
                    "id": "busy-" + left.isoformat(),
                    "title": "Already booked",
                    "start": {"dateTime": GoogleCalendarService._utc_iso(left)},
                    "end": {"dateTime": GoogleCalendarService._utc_iso(right)},
                }
                for left, right in busy
            ],
        }

    async def review(
        self,
        *,
        user_id: str,
        event_id: str,
        calendar_id: str = "primary",
        offer_times: bool = False,
        send_message: bool = False,
        mail_only_retry: bool = False,
        exact_time: bool = False,
        message: str = "",
        decline_reason: str = "",
        compose_message: bool = False,
        date: str = "",
        time_zone: str = "UTC",
        start_time: str = "09:00",
        end_time: str = "17:00",
        duration_minutes: int = 30,
        response_status: str = "declined",
        expected_account_email: str | None = None,
        review_kind: AttendanceReviewKind = "legacy_owner",
        hold: bool = False,
        signature: str = "",
        allow_change: bool = False,
        scope: SeriesScope = "instance",
    ):
        # Older clients still send allow_change. Only the live invitation grants a reply.
        if hold and not (
            offer_times and exact_time and response_status == "declined" and not mail_only_retry
        ):
            raise _error("A hold needs one exact alternative time offered with your decline.")
        if hold and not holds_enabled():
            raise _error(
                "Holding a time is switched off right now. Offer the time without a hold.",
                409,
                "calendar_hold_unavailable",
            )
        if compose_message and not (send_message or offer_times):
            raise _error("Email composition requires an organiser message.")
        if (offer_times or send_message) and response_status != "declined":
            raise _error("Alternative-time messages require a decline response.")
        if exact_time and not offer_times:
            raise _error("An exact proposed time requires an alternative-time response.")
        if send_message and not message.strip():
            raise _error("Write a reason for declining before sending your email.")
        if mail_only_retry and (
            not send_message or offer_times or exact_time or response_status != "declined"
        ):
            raise _error(
                "An email-only retry requires a declined invitation and one reviewed note."
            )
        binding = await self._read_binding(user_id)
        event, patch, email = await self._event(
            user_id, event_id, calendar_id, binding, response_status
        )
        require_review_account_email(expected_account_email, email)
        current_status = (own_attendee(event, email, raw=True) or {}).get("responseStatus")
        _require_reply(current_status, response_status, mail_only_retry=mail_only_retry)
        if scope != "instance" and (review_kind != "rsvp" or not event.get("recurringEventId")):
            raise _error("Only a repeating meeting can be answered for more than one date.", 409)
        conflicts, unchecked, availability = [], [], None
        if response_status == "accepted":
            checked = await self._invitation_availability(
                user_id=user_id,
                event=event,
                calendar_id=calendar_id,
                time_zone=time_zone,
                binding=binding,
                suggest=True,
            )
            conflicts, unchecked = checked["conflicts"], checked["unchecked"]
            availability = checked["availability"]
        review_id = secrets.token_urlsafe(24)
        await self.calendar._check_read_binding(user_id, binding)
        plan = {
            "user_id": user_id,
            "account_id": getattr(self.calendar.connections, "account_id", "default"),
            "review_id": review_id,
            "review_kind": review_kind,
            "expires": (datetime.now(UTC) + timedelta(minutes=10)).timestamp(),
            "event_id": event_id,
            "calendar_id": calendar_id,
            "response_status": response_status,
            "scope": scope,
            "mail_only_retry": mail_only_retry,
            "conflicts": conflicts,
            "unchecked_calendars": unchecked,
            "time_zone": time_zone,
            "etag": event["etag"],
            "patch": patch,
            "decline_reason": clean_decline_reason(decline_reason, response_status),
            "binding": list(binding),
        }
        mail_review, link, draft, alternatives = None, None, None, []
        if offer_times or send_message:
            organizer_email = str((event.get("organizer") or {}).get("email") or "")
            if not organizer_email:
                raise _error("This invitation has no organizer email address.")
            proposed = None
            if exact_time:
                proposed = await self._proposed_time(
                    user_id=user_id,
                    date=date,
                    time_zone=time_zone,
                    start_time=start_time,
                    end_time=end_time,
                )
                conflicts = proposed["conflicts"]
                plan["conflicts"] = conflicts
                plan["proposed_calendar_ids"] = proposed["calendar_ids"]
                plan["proposed_time"] = {
                    "date": date,
                    "time_zone": time_zone,
                    "start_time": start_time,
                    "end_time": end_time,
                }
                alternatives = [
                    {key: proposed[key] for key in ("start_at", "end_at", "duration_minutes")}
                ]
                if hold:
                    if conflicts:
                        raise _error(
                            "This time is not free on every included calendar, so it cannot be held. Choose another time.",
                            409,
                            "calendar_hold_conflict",
                        )
                    plan["hold"] = {
                        "calendar_id": "primary",
                        "start_at": proposed["start_at"],
                        "end_at": proposed["end_at"],
                        "time_zone": time_zone,
                        "title": str(event.get("summary") or "our meeting"),
                        "organizer_email": organizer_email,
                    }
            elif offer_times:
                openings = await self.availability(
                    user_id=user_id,
                    date=date,
                    time_zone=time_zone,
                    start_time=start_time,
                    end_time=end_time,
                    duration_minutes=duration_minutes,
                    future_only=True,
                    invitation_duration=True,
                )
                openings["openings"] = [
                    slot
                    for slot in openings["openings"]
                    if datetime.fromisoformat(slot["start_at"].replace("Z", "+00:00"))
                    > datetime.now(UTC)
                ]
                if not openings["openings"]:
                    raise _error(
                        "No alternative times are available in this window. Choose another date or window."
                    )
                alternatives = openings["openings"]
                origin = _recipient_origin(get_app_runtime_settings().app_frontend_origin)
                public_plan = {
                    "user_id": user_id,
                    "account_id": getattr(self.calendar.connections, "account_id", "default"),
                    "email": email,
                    "binding": list(binding),
                    "expires": (datetime.now(UTC) + timedelta(days=3)).timestamp(),
                    "openings": openings["openings"],
                    "calendar_ids": [c["id"] for c in openings["calendars"]],
                    "time_zone": time_zone,
                    "event_link": event.get("htmlLink"),
                }
                link = (
                    origin.rstrip("/")
                    + "/calendar/reschedule#"
                    + self._seal(public_plan, "calendar-public-v1")
                )
            composed = None
            if compose_message:
                from hushh_mcp.services.calendar_response_writer import compose_calendar_response

                # Resolve Mail authority before exposing bounded facts to the writer.
                mail = self.mail or get_gmail_delivery_service()
                await selected_organizer_sender(self, user_id=user_id, mail=mail, binding=binding)
                composed = await compose_calendar_response(
                    user_id=user_id,
                    operation_id=review_id,
                    reason=decline_reason.strip() or message.strip(),
                    title=str(event.get("summary") or "our meeting"),
                    organizer_name=str((event.get("organizer") or {}).get("displayName") or ""),
                    offer_times=offer_times,
                )
                await self.calendar._check_read_binding(user_id, binding)
                message = composed.body
                plan["decline_reason"] = composed.reason
            body = (
                message.strip()
                or "I can't attend our meeting. Please choose an alternative time using the link below and update the invitation."
            )
            if proposed:
                body += proposed_time_paragraph(
                    proposed["start_at"],
                    proposed["end_at"],
                    proposed["duration_minutes"],
                    time_zone,
                    hold=bool(hold),
                )
            # The sealed plan binds the exact recipient and message to confirmation.
            draft = {
                "to": organizer_email,
                "subject": (
                    ("Another time for " if offer_times else "Unable to attend: ")
                    + " ".join(str(event.get("summary") or "our meeting").split())
                )[:256],
                "body": signed_message(body + ("\n\n" + link if link else ""), signature),
            }
            if composed is not None:
                draft["subject"] = composed.subject
            mail = self.mail or get_gmail_delivery_service()
            sender = await selected_organizer_sender(
                self, user_id=user_id, mail=mail, binding=binding
            )
            mail_review = await mail.prepare(
                user_id=user_id, draft_payload=draft, idempotency_key="calendar-" + review_id
            )
            if sender is not None and (
                sender
                != await selected_organizer_sender(
                    self, user_id=user_id, mail=mail, binding=binding
                )
                or mail_review.get("sender_label") != sender.get("account_label")
            ):
                raise _error(
                    "The Mail account changed. Review this invitation again.",
                    409,
                    "calendar_mail_account_mismatch",
                )
            draft["sender_token"] = mail_review["sender_token"]
            plan["mail"] = {"action_id": mail_review["action_id"], "draft": draft}
        review_token = self._seal(plan, "calendar-review-v1")
        if len(review_token) > 40000:
            raise _error(
                "The organizer note is too long for this Calendar review. Shorten it and review again.",
                422,
                "calendar_review_too_large",
            )
        await self.calendar._check_read_binding(user_id, binding)
        await self._sql("DELETE FROM calendar_attendance_reviews WHERE expires_at <= NOW()", {})
        await self._sql(
            "INSERT INTO calendar_attendance_reviews (review_id, user_id, expires_at) VALUES (:review_id, :user_id, :expires_at)",
            {
                "review_id": review_id,
                "user_id": user_id,
                "expires_at": datetime.now(UTC) + timedelta(minutes=10),
            },
        )
        await self.calendar._check_read_binding(user_id, binding)
        return {
            "review_id": review_id,
            "calendar_id": calendar_id,
            "response_status": response_status,
            "conflicts": conflicts,
            "unchecked_calendars": unchecked,
            "availability": availability,
            "openings": alternatives,
            "exact_time": exact_time,
            **({"hold": {"hours": hold_hours()}} if plan.get("hold") else {}),
            "review_token": review_token,
            "title": event.get("summary") or "Untitled event",
            "start": event.get("start"),
            "end": event.get("end"),
            "recipient": draft["to"] if draft else None,
            "subject": draft["subject"] if draft else None,
            "message": draft["body"] if draft else None,
            "rescheduling_link": link,
            "sender_label": mail_review["sender_label"] if mail_review else None,
            "expires_at": datetime.fromtimestamp(plan["expires"], UTC).isoformat(),
        }

    async def confirm_rsvp(self, *, user_id: str, review_id: str, review_token: str):
        """Use Firebase authority only for an exact, mail-free Calendar review."""
        plan = self._open(review_token, "calendar-review-v1")
        account_id = getattr(self.calendar.connections, "account_id", "default")
        require_rsvp_review(plan, review_id=review_id, account_id=account_id)
        return await self.confirm(
            user_id=user_id,
            review_id=review_id,
            review_token=review_token,
            review_kind="rsvp",
        )

    async def confirm(
        self,
        *,
        user_id: str,
        review_id: str,
        review_token: str,
        review_kind: AttendanceReviewKind = "legacy_owner",
    ):
        plan = self._open(review_token, "calendar-review-v1")
        if plan["user_id"] != user_id or plan["review_id"] != review_id:
            raise _error("This review belongs to another account.", 403)
        if plan.get("review_kind", "legacy_owner") != review_kind:
            raise _error(
                "This review belongs to a different Calendar action. Review it again.", 403
            )
        if plan.get("account_id", "default") != getattr(
            self.calendar.connections, "account_id", "default"
        ):
            raise _error(
                "The connected Calendar account changed. Review this invitation again.", 409
            )
        if review_kind != "legacy_owner":
            await preflight_direct_attendance_grant(self, user_id=user_id, plan=plan)
        params = {"review_id": review_id, "user_id": user_id}
        replay = await claim_attendance_review(
            self,
            user_id=user_id,
            review_id=review_id,
            reject_completed_replay=review_kind != "legacy_owner",
        )
        if replay is not None:
            return replay
        value_epoch = await capture_value_epoch(user_id)
        patch_attempted = False
        result = {
            "calendar": "failed",
            "email": "not_sent",
            "calendar_error": None,
            "email_error": None,
        }
        try:
            await self.calendar._check_read_binding(user_id, tuple(plan["binding"]))
            current, patch, email = await self._event(
                user_id,
                plan["event_id"],
                plan.get("calendar_id", "primary"),
                tuple(plan["binding"]),
                plan.get("response_status", "declined"),
            )
            attendee = own_attendee(current, email, raw=True) or {}
            mail_only_retry = bool(plan.get("mail_only_retry"))
            target_status = plan.get("response_status", "declined")
            _require_reply(
                attendee.get("responseStatus"), target_status, mail_only_retry=mail_only_retry
            )
            if current["etag"] != plan["etag"] or patch != plan["patch"]:
                raise _error("The invitation changed. Review it again before confirming.", 409)
            await self.calendar._check_read_binding(user_id, tuple(plan["binding"]))
            if target_status == "accepted":
                await recheck_accepted_invitation(self, user_id=user_id, plan=plan, event=current)
            if plan.get("proposed_time"):
                proposed = await self._proposed_time(user_id=user_id, **plan["proposed_time"])
                if set(proposed["calendar_ids"]) != set(plan.get("proposed_calendar_ids", [])):
                    raise _error("Included calendars changed. Review the proposed time again.", 409)
                self.calendar._reject_new_conflicts(
                    planned=plan.get("conflicts", []), current=proposed["conflicts"]
                )
            if plan.get("hold") and not mail_only_retry:
                # Reserve the time first: it is private and reversible. If it cannot be
                # placed, nothing has been declined or sent and the owner can try again.
                if not holds_enabled():
                    raise _error(
                        "Holding a time was switched off after this review, so nothing was declined or sent. Offer the time without a hold.",
                        409,
                        "calendar_hold_unavailable",
                    )
                held = plan["hold"]
                placed = await CalendarHoldService(calendar=self.calendar, db=self.db).create(
                    user_id=user_id,
                    review_id=review_id,
                    binding=tuple(plan["binding"]),
                    source_calendar_id=plan.get("calendar_id", "primary"),
                    source_event_id=plan["event_id"],
                    title=held["title"],
                    organizer_email=held["organizer_email"],
                    start_at=held["start_at"],
                    end_at=held["end_at"],
                    time_zone=held["time_zone"],
                    calendar_id=held.get("calendar_id", "primary"),
                )
                result["hold"] = placed
                if placed["state"] != "active":
                    raise _error(
                        "The time could not be held, so nothing was declined or sent. Try again, or offer the time without a hold.",
                        409,
                        "calendar_hold_unavailable",
                    )
            if not mail_only_retry:
                scope = plan.get("scope", "instance")
                target, patch, series = await self._series_target(
                    scope,
                    current,
                    patch,
                    target_status,
                    user_id=user_id,
                    calendar_id=plan.get("calendar_id", "primary"),
                    email=email,
                    binding=tuple(plan["binding"]),
                )
                patch_attempted = True
                response = await self.calendar._request(
                    user_id=user_id,
                    method="PATCH",
                    path=f"/calendars/{quote(plan.get('calendar_id', 'primary'), safe='')}/events/{quote(target.get('id') or plan['event_id'], safe='')}",
                    access="manage",
                    headers={"If-Match": target["etag"]},
                    params={"sendUpdates": "all"},
                    payload=patch_with_comment(patch, plan.get("decline_reason")),
                    expected_binding=tuple(plan["binding"]),
                )
                own = own_attendee(response, email, raw=True) or {}
                if own.get("responseStatus") != target_status or (
                    series and response.get("id") != target["id"]
                ):
                    result["calendar"] = "unknown"
                    raise _error(
                        "Calendar did not confirm your response. Check the invitation before retrying.",
                        502,
                    )
                if plan.get("decline_reason") and own.get("comment") != plan["decline_reason"]:
                    result["calendar"] = "unknown"
                    raise _error(
                        "Calendar did not confirm your reason. Check the invitation before retrying.",
                        502,
                    )
                result["calendar"] = target_status
                if series:
                    result["series"] = await series.finish(scope, current)
                    if not series.confirmed:
                        result["calendar"] = "unknown"
                        raise _error(CHOSEN_UNCONFIRMED, 502)
            result["calendar"] = target_status
        except Exception as exc:
            if (
                result["calendar"] != "unknown"
                and patch_attempted
                and (
                    not isinstance(exc, GoogleConnectionError)
                    or exc.status_code in (409, 502, 503, 504)
                )
            ):
                result["calendar"] = "unknown"
            result["calendar_error"] = (
                str(exc)
                if isinstance(exc, GoogleConnectionError)
                else "Calendar could not confirm your response."
            )
        await send_reviewed_organizer_mail(self, user_id=user_id, plan=plan, result=result)
        if (result.get("hold") or {}).get("state") == "active" and result["calendar"] == "failed":
            # The decline did not happen, so nothing was offered. Do not keep the time.
            try:
                result["hold"] = await CalendarHoldService(
                    calendar=self.calendar, db=self.db
                ).release(
                    user_id=user_id,
                    hold_id=result["hold"]["hold_id"],
                    reason="not_declined",
                    binding=tuple(plan["binding"]),
                )
            except GoogleConnectionError:
                logger.warning("calendar.hold.release_after_failed_decline_unconfirmed")
        await self._sql(
            "UPDATE calendar_attendance_reviews SET state = 'complete', result_json = CAST(:result AS jsonb) WHERE review_id = :review_id AND user_id = :user_id",
            {**params, "result": json.dumps(result)},
        )
        if patch_attempted and result["calendar"] in {"accepted", "declined", "tentative"}:
            await record_calendar_effect(
                user_id=user_id,
                kind="attendance",
                source_id=params["review_id"],
                generation=value_epoch,
            )
        return result

    async def public_options(self, *, token: str):
        plan = self._open(token, "calendar-public-v1")
        await self.calendar._check_read_binding(plan["user_id"], tuple(plan["binding"]))
        offered = [
            opening
            for opening in plan["openings"]
            if datetime.fromisoformat(opening["start_at"].replace("Z", "+00:00"))
            > datetime.now(UTC)
        ]
        available = []
        if offered:
            start = min(opening["start_at"] for opening in offered)
            end = max(opening["end_at"] for opening in offered)
            busy = await self._busy_intervals(
                user_id=plan["user_id"],
                start=datetime.fromisoformat(start.replace("Z", "+00:00")),
                end=datetime.fromisoformat(end.replace("Z", "+00:00")),
                calendar_ids=plan["calendar_ids"],
                binding=tuple(plan["binding"]),
            )
            for opening in offered:
                left = datetime.fromisoformat(opening["start_at"].replace("Z", "+00:00"))
                right = datetime.fromisoformat(opening["end_at"].replace("Z", "+00:00"))
                if not any(left < busy_end and right > busy_start for busy_start, busy_end in busy):
                    available.append({"start_at": opening["start_at"], "end_at": opening["end_at"]})
        await self.calendar._check_read_binding(plan["user_id"], tuple(plan["binding"]))
        return {
            "openings": available,
            "time_zone": plan["time_zone"],
            "reply_to": plan["email"],
            "event_link": plan.get("event_link"),
        }


def get_calendar_schedule_service():
    return CalendarScheduleService()
