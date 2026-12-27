"""Owner-bound three-account Calendar board assembled from live schedule reads."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo

from hushh_mcp.services.calendar_directory_portraits import calendar_directory_portraits
from hushh_mcp.services.calendar_invitation_review import display
from hushh_mcp.services.calendar_invitations import (
    event_bounds,
    invitation_snapshot,
    occurrence_key,
)
from hushh_mcp.services.calendar_schedule_service import (
    CalendarScheduleService,
    day_window,
    local_day_window,
)
from hushh_mcp.services.calendar_time_zone import normalize_time_zone
from hushh_mcp.services.google_calendar_account_status import (
    account_coverage,
    calendar_account_capacity,
)
from hushh_mcp.services.google_calendar_service import GoogleCalendarService
from hushh_mcp.services.google_connection_service import (
    GoogleConnectionError,
    GoogleConnectionService,
    get_google_connection_service,
)

_MAX_RANGE_DAYS = 41

# Meeting names only label busy time that is already known, so they never hold the day up for long.
_NAMES_TIMEOUT_SECONDS = 3.0
_NAMES_AT_ONCE = 4
_UNNAMED_MEETING = "Busy"


def account_schedule(
    account_id: str,
    connections: GoogleConnectionService | None = None,
    *,
    expected_email: str | None = None,
) -> CalendarScheduleService:
    owner = connections or get_google_connection_service()
    account = (
        owner.for_calendar_account(account_id, expected_email=expected_email)
        if expected_email is not None
        else owner.for_calendar_account(account_id)
    )
    from hushh_mcp.services.pod_google_connections import (
        PodCalendarProposalStore,
        PodCalendarService,
        PodGoogleConnections,
    )

    calendar = (
        PodCalendarService(
            connections=account, proposals=PodCalendarProposalStore(connections=account)
        )
        if isinstance(account, PodGoogleConnections)
        else GoogleCalendarService(db=owner.db, connections=account)
    )
    return CalendarScheduleService(calendar=calendar, db=owner.db)


def _window_intersection(
    left: list[dict[str, Any]], right: list[dict[str, Any]]
) -> list[dict[str, str]]:
    """Intersect sorted half-open UTC free intervals without inventing a slot."""
    result: list[dict[str, str]] = []
    i = j = 0
    while i < len(left) and j < len(right):
        from hushh_mcp.services.calendar_opening_selection import instant

        left_end, right_end = instant(left[i]["end_at"]), instant(right[j]["end_at"])
        start = max(instant(left[i]["start_at"]), instant(right[j]["start_at"]))
        end = min(left_end, right_end)
        if start < end:
            result.append(
                {
                    "start_at": start.isoformat().replace("+00:00", "Z"),
                    "end_at": end.isoformat().replace("+00:00", "Z"),
                }
            )
        if left_end <= right_end:
            i += 1
        else:
            j += 1
    return result


def _shared_free_windows(
    accounts: list[dict[str, Any]], duration_minutes: int
) -> list[dict[str, Any]]:
    shared = accounts[0]["free_windows"]
    for account in accounts[1:]:
        shared = _window_intersection(shared, account["free_windows"])
    return [
        window
        for window in shared
        if (
            datetime.fromisoformat(window["end_at"]) - datetime.fromisoformat(window["start_at"])
        ).total_seconds()
        >= duration_minutes * 60
    ]


def _guests(event: dict[str, Any]) -> list[dict[str, Any]]:
    """Everyone invited except the organiser, one entry per address."""
    organiser = str((event.get("organizer") or {}).get("email") or "").casefold()
    seen: dict[str, dict[str, Any]] = {}
    for attendee in event.get("attendees") or []:
        email = str(attendee.get("email") or "").casefold()
        if email and email != organiser:
            seen.setdefault(email, attendee)
    return list(seen.values())


def _person(attendee: dict[str, Any]) -> dict[str, Any]:
    return {
        "kind": "",
        "email": str(attendee.get("email") or ""),
        "display_name": str(attendee.get("display_name") or "").strip() or None,
        "comment": str(attendee.get("comment") or "").strip() or None,
    }


def _decline_view(event: dict[str, Any], account_email: str) -> dict[str, Any] | None:
    """Who declined this meeting, when this calendar should show it as declined.

    - The owner's own decline always dims their own copy.
    - In a one-to-one meeting the other person declining ends the meeting, so the
      organiser's copy dims too and says who declined.
    - In a group the others can still meet, so nothing dims for the organiser;
      the declined guests are listed in the meeting detail instead.
    """
    own = next(
        (
            attendee
            for attendee in _guests(event)
            if str(attendee.get("email") or "").casefold() == account_email.casefold()
        ),
        None,
    )
    if own and own.get("response_status") == "declined":
        return {**_person(own), "kind": "self"}
    organiser = str((event.get("organizer") or {}).get("email") or "").casefold()
    if not own and organiser == account_email.casefold() and not event.get("attendees_omitted"):
        guests = _guests(event)
        if len(guests) == 1 and guests[0].get("response_status") == "declined":
            return {**_person(guests[0]), "kind": "only_guest"}
    return None


def _mark_declines(accounts: list[dict[str, Any]]) -> None:
    for account in accounts:
        if account["status"] != "complete":
            continue
        for event in account["events"]:
            view = _decline_view(event, account["google_email"])
            if view:
                event["decline_view"] = view


def _event_is_busy(event: dict[str, Any], account_email: str) -> bool:
    if event.get("status") == "cancelled" or event.get("transparency") == "transparent":
        return False
    if event.get("decline_view"):
        return False
    for attendee in event.get("attendees") or []:
        if str(attendee.get("email") or "").casefold() == account_email.casefold():
            return attendee.get("response_status") != "declined"
    return True


def _same_meeting(a: dict[str, Any], b: dict[str, Any], zone: str) -> bool:
    uid_a, uid_b = a.get("ical_uid"), b.get("ical_uid")
    return bool(
        uid_a
        and uid_a == uid_b
        and occurrence_key(a) == occurrence_key(b)
        and event_bounds(a, zone) == event_bounds(b, zone)
    )


def _conflicts(accounts: list[dict[str, Any]], zone: str) -> list[dict[str, Any]]:
    intervals = []
    for account in accounts:
        if account["status"] != "complete":
            continue
        for event in account["events"]:
            if not _event_is_busy(event, account["google_email"]):
                continue
            try:
                start, end = event_bounds(event, zone)
            except (KeyError, TypeError, ValueError):
                continue
            intervals.append((start, end, event))
    intervals.sort(key=lambda item: (item[0], item[1]))
    active: list[tuple[datetime, datetime, dict[str, Any]]] = []
    pairs = []
    for start, end, event in intervals:
        active = [item for item in active if item[1] > start]
        for other_start, other_end, other in active:
            if other["account_id"] == event["account_id"] or _same_meeting(other, event, zone):
                continue
            pairs.append(
                {
                    "left": {
                        "account_id": other["account_id"],
                        "calendar_id": other["calendar_id"],
                        "event_id": other["id"],
                    },
                    "right": {
                        "account_id": event["account_id"],
                        "calendar_id": event["calendar_id"],
                        "event_id": event["id"],
                    },
                    "start_at": max(other_start, start).isoformat(),
                    "end_at": min(other_end, end).isoformat(),
                }
            )
        active.append((start, end, event))
    return pairs


PeopleBusy = Callable[[datetime, datetime], Awaitable[list[tuple[datetime, datetime]]]]


def _union_busy(groups: list[list[tuple[datetime, datetime]]]) -> list[tuple[datetime, datetime]]:
    merged: list[tuple[datetime, datetime]] = []
    for left, right in sorted(interval for group in groups for interval in group):
        if merged and left <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(merged[-1][1], right))
        else:
            merged.append((left, right))
    return merged


def _next_quarter_hour(moment: datetime) -> datetime:
    """The first :00, :15, :30 or :45 at or after ``moment``, so offered times read naturally."""
    moment = moment.replace(second=0, microsecond=0) + (
        timedelta(minutes=1) if moment.second or moment.microsecond else timedelta()
    )
    return moment + timedelta(minutes=(-moment.minute) % 15)


def _next_mark(moment: datetime, step: int) -> datetime:
    """The first minute that is a whole ``step`` of the hour at or after ``moment``."""
    moment = moment.replace(second=0, microsecond=0) + (
        timedelta(minutes=1) if moment.second or moment.microsecond else timedelta()
    )
    return moment + timedelta(minutes=(-moment.minute) % step)


def _utc(moment: datetime) -> str:
    return moment.astimezone(UTC).isoformat().replace("+00:00", "Z")


def _same_time_of_day(original: datetime, date: str, time_zone: str) -> datetime:
    """The instant that has the original's local clock time on ``date``: where nearby times are measured from."""
    zone = ZoneInfo(time_zone)
    day = datetime.fromisoformat(date).date()
    return datetime.combine(day, original.astimezone(zone).time(), tzinfo=zone).astimezone(UTC)


def _nearest_openings(
    gaps: list[tuple[datetime, datetime]],
    minutes: int,
    anchor: datetime,
    limit: int,
    *,
    step: int,
) -> tuple[list[dict[str, str]], bool]:
    """Full-length starts inside free gaps: the ``limit`` nearest ``anchor``, in time order.

    A start is the free gap's own edge or a whole ``step`` of the hour, so offered times read
    naturally. Nothing here decides what is free: ``gaps`` is the verified free time.
    """
    duration = timedelta(minutes=minutes)
    candidates: list[tuple[datetime, datetime]] = []
    for left, right in gaps:
        starts = {left}
        cursor = _next_mark(left, step)
        while cursor + duration <= right:
            starts.add(cursor)
            cursor += timedelta(minutes=step)
        candidates.extend((start, right) for start in starts if start + duration <= right)
    ranked = sorted(candidates, key=lambda item: (abs(item[0] - anchor), item[0]))[:limit]
    return (
        [
            {
                "start_at": _utc(start),
                "end_at": _utc(start + duration),
                "available_until": _utc(until),
            }
            for start, until in sorted(ranked)
        ],
        len(candidates) > limit,
    )


# Calendars Google refuses are named by asking for each one; an account with more is reported whole.
_PER_CALENDAR_RETRY = 20
_PUBLIC_REASONS = frozenset(
    {
        "calendar_reauthorization_required",
        "calendar_selection_empty",
        "calendar_selection_changed",
        "calendar_unreadable",
        "calendar_provider_unavailable",
        "calendar_invalid_response",
        "calendar_accounts_unavailable",
    }
)


def _failure_reason(exc: GoogleConnectionError) -> str:
    """Why an account could not be read, as a code the owner's screen can act on."""
    if exc.status_code == 401:
        return "calendar_reauthorization_required"
    return exc.reason_code if exc.reason_code in _PUBLIC_REASONS else "calendar_unavailable"


def _calendar_label(calendar: dict[str, Any]) -> dict[str, str]:
    return {"id": str(calendar.get("id") or ""), "name": str(calendar.get("name") or "")}


# Consumer mail domains. An address here says nothing about an organisation, so it never selects
# an account to ask on someone's behalf and never prompts "sign in with your work account".
_PERSONAL_MAIL_DOMAINS = frozenset(
    {
        "gmail.com",
        "googlemail.com",
        "outlook.com",
        "hotmail.com",
        "live.com",
        "msn.com",
        "yahoo.com",
        "icloud.com",
        "me.com",
        "mac.com",
        "aol.com",
        "proton.me",
        "protonmail.com",
    }
)


def workspace_domain(email: object) -> str | None:
    """The organisation an address belongs to, or None for a personal mailbox or no address."""
    address = str(email or "").strip().casefold()
    local, _, domain = address.rpartition("@")
    if not local or not domain or "." not in domain or domain in _PERSONAL_MAIL_DOMAINS:
        return None
    return domain


def _named_meetings(
    listing: dict[str, Any], start: datetime, end: datetime
) -> list[tuple[datetime, datetime, str]]:
    """The meetings of one calendar listing that take up time in a stretch, by name and time only.

    A meeting Google hides from this account arrives without a name and stays "Busy".
    """
    named = []
    for item in listing.get("events") or []:
        if (
            item.get("status") == "cancelled"
            or item.get("transparency") == "transparent"
            or item.get("self_response_status") == "declined"
            or item.get("event_type") in ("workingLocation", "birthday")
        ):
            continue
        try:
            left, right = event_bounds(item, listing.get("time_zone") or "UTC")
        except (KeyError, TypeError, ValueError):
            continue
        left, right = max(left, start), min(right, end)
        if left >= right:
            continue
        title = display(item.get("title"))
        named.append(
            (left, right, title if title and title != "Untitled event" else _UNNAMED_MEETING)
        )
    return named


class CalendarAccountBoardService:
    def __init__(self, connections: GoogleConnectionService | None = None) -> None:
        self.connections = connections or get_google_connection_service()

    async def owner_identities(self, *, user_id: str) -> tuple[list[dict[str, Any]], int]:
        """The owner's connected Google accounts and how many this runtime admits.

        Used only to decide whose credential may ask about a colleague and whose address is the
        owner's own. A list that cannot be read, or that does not hold together, is ``([], 0)``:
        nothing is then asked through another account and nobody is called the owner.
        """
        if not callable(getattr(self.connections, "calendar_accounts_status", None)):
            return [], 0
        try:
            status = await self.connections.calendar_accounts_status(
                user_id=user_id, include_pictures=False
            )
        except GoogleConnectionError:
            return [], 0
        listed = status.get("accounts", []) if isinstance(status, dict) else []
        identities = [item for item in listed if isinstance(item, dict)]
        capacity = calendar_account_capacity(status if isinstance(status, dict) else None)
        if (
            len(identities) != len(listed)
            or len(identities) > capacity
            or len({item.get("account_id") for item in identities}) != len(identities)
        ):
            return [], 0
        return identities, capacity

    async def colleague_busy(
        self,
        *,
        user_id: str,
        emails: list[str],
        identities: list[dict[str, Any]],
        invited_account_id: str,
        start_at: str,
        end_at: str,
    ) -> dict[str, dict[str, Any]]:
        """Busy time of people the invited account could not see, asked through the owner's own
        connected account in their organisation.

        A personal address invited to a work meeting cannot see its colleagues' calendars, while
        the owner's work account can. Each person is asked about only through another connected,
        healthy account whose address is on the same domain, never through a personal mailbox and
        never by guessing. Free/busy only: Google returns intervals, never a title. Only answers
        that are ``known`` are returned; anyone still hidden stays unknown for the caller, and an
        account that cannot answer never fails the day.
        """
        pending = list(dict.fromkeys(emails))
        found: dict[str, dict[str, Any]] = {}
        for identity in identities:
            if not pending:
                break
            account_id = str(identity.get("account_id") or "")
            domain = workspace_domain(identity.get("google_email"))
            if not identity.get("connected") or account_id == invited_account_id or not domain:
                continue
            asked = [email for email in pending if workspace_domain(email) == domain]
            if not asked:
                continue
            try:
                schedule = account_schedule(account_id, self.connections)
                binding = await schedule._read_binding(user_id)
                answers = await schedule.calendar.attendee_freebusy(
                    user_id=user_id,
                    start_at=start_at,
                    end_at=end_at,
                    emails=asked,
                    expected_binding=binding,
                )
                await schedule.calendar._check_read_binding(user_id, binding)
            except GoogleConnectionError:
                # This account could not help; those people stay unknown, never free.
                continue
            for email, answer in answers.items():
                if answer.get("status") == "known":
                    found[email] = answer
                    pending = [item for item in pending if item != email]
        return found

    async def meeting_names(
        self,
        *,
        user_id: str,
        people: dict[str, list[tuple[datetime, datetime]]],
        own_busy: list[tuple[datetime, datetime]],
        identities: list[dict[str, Any]],
        invited_account_id: str,
        invited_calendar: Any,
        invited_binding: Any,
        start: datetime,
        end: datetime,
    ) -> tuple[list[dict[str, str]], dict[str, list[dict[str, str]]]]:
        """What the busy time already shown is called, where the owner's own accounts may see it.

        ``people`` is the busy time of each colleague who could be read, by address. Each is asked
        about through the owner's connected account in their organisation, else the account that
        was invited: exactly what Google Calendar shows that account, with the access it already
        granted. Names never decide what is free. Only meetings inside the known busy time are
        returned, one Google hides stays "Busy", and a calendar that cannot be listed (or not in
        time) leaves its busy time unnamed. Returns the owner's own, then each colleague's.
        """
        connected = [item for item in identities if item.get("connected")]
        gate = asyncio.Semaphore(_NAMES_AT_ONCE)

        async def listed(account_id: str, calendar_id: str) -> list[tuple[datetime, datetime, str]]:
            async with gate:
                if account_id == invited_account_id:
                    calendar, binding = invited_calendar, invited_binding
                else:
                    schedule = account_schedule(account_id, self.connections)
                    calendar, binding = schedule.calendar, await schedule._read_binding(user_id)
                listing = await calendar.list_events(
                    user_id=user_id,
                    start_at=_utc(start),
                    end_at=_utc(end),
                    max_results=100,
                    calendar_id=calendar_id,
                    expected_binding=binding,
                )
            return _named_meetings(listing, start, end)

        def account_for(email: str) -> str:
            domain = workspace_domain(email)
            return next(
                (
                    str(item.get("account_id") or "")
                    for item in connected
                    if domain and workspace_domain(item.get("google_email")) == domain
                ),
                invited_account_id,
            )

        reads: dict[asyncio.Task[list[tuple[datetime, datetime, str]]], str | None] = {}
        if own_busy:
            for account_id in [str(item.get("account_id") or "") for item in connected] or [
                invited_account_id
            ]:
                reads[asyncio.create_task(listed(account_id, "primary"))] = None
        for email, busy in people.items():
            if busy:
                reads[asyncio.create_task(listed(account_for(email), email))] = email
        if not reads:
            return [], {}
        try:
            done, late = await asyncio.wait(reads, timeout=_NAMES_TIMEOUT_SECONDS)
        except asyncio.CancelledError:
            for task in reads:
                task.cancel()
            raise
        for task in late:
            task.cancel()
        found: dict[str | None, set[tuple[datetime, datetime, str]]] = {}
        for task in done:
            # Only a label is lost when a calendar cannot be listed; its busy time still shows.
            if task.cancelled() or task.exception() is not None:
                continue
            found.setdefault(reads[task], set()).update(task.result())

        def within(email: str | None, busy: list[tuple[datetime, datetime]]):
            return [
                {"title": title, "start_at": _utc(left), "end_at": _utc(right)}
                for left, right, title in sorted(found.get(email, ()))
                if any(left < stop and right > begin for begin, stop in busy)
            ]

        return within(None, own_busy), {
            email: within(email, busy) for email, busy in people.items()
        }

    async def invitation_coverage(
        self,
        *,
        user_id: str,
        focus: dict[str, Any],
        invited_account_id: str,
        time_zone: str,
        review_events: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        """Name busy meetings overlapping one invitation on the owner's other accounts.

        Reuses the invitation reader per account, never a second conflict engine. The
        invitation and verified copies of the same occurrence do not conflict with
        themselves. An account that cannot be fully read is reported, never assumed free.
        """
        start, end = event_bounds(focus, time_zone)
        status = await self.connections.calendar_accounts_status(
            user_id=user_id, include_pictures=False
        )
        identities = [item for item in status.get("accounts", []) if isinstance(item, dict)]
        if len(identities) > calendar_account_capacity(status) or len(
            {item.get("account_id") for item in identities}
        ) != len(identities):
            raise GoogleConnectionError("Calendar accounts changed", status_code=409)

        async def check(identity: dict[str, Any]) -> dict[str, Any]:
            account = {
                "account_id": identity["account_id"],
                "account_email": identity.get("google_email"),
                "status": "unavailable",
                "calendars": [],
                "unchecked_calendars": [],
                "conflicts": [],
            }
            if not identity.get("connected"):
                return {**account, "reason_code": "calendar_reauthorization_required"}
            schedule = account_schedule(identity["account_id"], self.connections)
            try:
                snapshot = await invitation_snapshot(
                    schedule,
                    user_id=user_id,
                    start_at=start.isoformat(),
                    end_at=end.isoformat(),
                    time_zone=time_zone,
                    include_window_events=True,
                )
            except GoogleConnectionError as exc:
                return {**account, "reason_code": exc.reason_code or "calendar_unavailable"}
            email = snapshot["account_email"]
            conflicts = []
            if review_events is not None:
                from hushh_mcp.services.calendar_invitations import add_conflicts

                candidates = [
                    {**e, "account_id": identity["account_id"]}
                    for e in snapshot["window_events"]
                    if _event_is_busy(e, email)
                ]
                add_conflicts(review_events, candidates, email, time_zone)
            for event in snapshot["window_events"] if review_events is None else []:
                if not _event_is_busy(event, email) or _same_meeting(focus, event, time_zone):
                    continue
                left, right = event_bounds(event, time_zone)
                if left < end and right > start:
                    conflicts.append(
                        {
                            **{
                                key: event.get(key)
                                for key in ("calendar_id", "id", "etag", "title", "start", "end")
                            },
                            "account_id": identity["account_id"],
                            "account_email": email,
                        }
                    )
            unreadable = {item["id"] for item in snapshot["unreadable_calendars"]}
            return {
                **account,
                "status": "incomplete" if unreadable else "checked",
                "calendars": [
                    _calendar_label(item)
                    for item in snapshot["calendars"]
                    if item["id"] not in unreadable
                ],
                "unchecked_calendars": [
                    _calendar_label(item) for item in snapshot["unreadable_calendars"]
                ],
                "conflicts": conflicts,
            }

        others = [item for item in identities if item["account_id"] != invited_account_id]
        return {
            "accounts": await asyncio.gather(*(check(item) for item in others)),
            "connected_account_ids": [item["account_id"] for item in identities],
        }

    async def shared_openings(
        self,
        *,
        user_id: str,
        focus: dict[str, Any],
        time_zone: str,
        days: int = 7,
        limit: int = 3,
        prefer_buffer: bool = False,
        people_busy: PeopleBusy | None = None,
    ) -> list[dict[str, str]]:
        """Earliest full-duration openings free on every connected account, else none.

        ``people_busy`` reads when the other people asked about are busy across the same days, so an
        opening suits them too. Only people who could be read count; no one else is called free.
        """
        from hushh_mcp.services.calendar_opening_selection import opening_options

        start, end = event_bounds(focus, time_zone)
        seconds = (end - start).total_seconds()
        minutes = int((seconds + (59 if prefer_buffer else 0)) // 60)
        if not 1 <= minutes <= 1440:
            return []
        status = await self.connections.calendar_accounts_status(
            user_id=user_id, include_pictures=False
        )
        identities = [item for item in status.get("accounts", []) if isinstance(item, dict)]
        if (
            not identities
            or len(identities) > calendar_account_capacity(status)
            or not all(item.get("connected") for item in identities)
        ):
            return []
        floor = max(start, datetime.now(UTC) + timedelta(minutes=1))
        first = floor.astimezone(ZoneInfo(time_zone)).date()
        windows = []
        for offset in range(days):
            try:
                day_start, day_end = day_window(
                    (first + timedelta(days=offset)).isoformat(), time_zone, "09:00", "17:00"
                )
            except GoogleConnectionError:
                continue
            day_start = max(day_start, floor.replace(second=0, microsecond=0))
            if day_end - day_start >= end - start:
                windows.append((day_start, day_end))
        if not windows:
            return []

        try:
            union = _union_busy(
                await asyncio.gather(
                    *(
                        self._account_busy(item, user_id, windows[0][0], windows[-1][1])
                        for item in identities
                    )
                )
            )
        except GoogleConnectionError:
            return []
        if people_busy is not None:
            union = _union_busy([union, await people_busy(windows[0][0], windows[-1][1])])
        gaps = [
            gap
            for day_start, day_end in windows
            for gap in CalendarScheduleService._free_gaps(
                day_start,
                day_end,
                [
                    (max(left, day_start), min(right, day_end))
                    for left, right in union
                    if left < day_end and right > day_start
                ],
            )
        ]
        if prefer_buffer:
            # Editable time fields show minutes. A suggested instant must never
            # round down into the busy interval preceding it.
            rounded = []
            for left, right in gaps:
                minute = left.replace(second=0, microsecond=0)
                if minute < left:
                    minute += timedelta(minutes=1)
                if right - minute >= timedelta(minutes=minutes):
                    rounded.append((minute, right))
            gaps = rounded
            buffer = timedelta(minutes=5)
            buffered = [
                (left + buffer, right - buffer)
                for left, right in gaps
                if right - left >= end - start + 2 * buffer
            ]
            preferred = opening_options(buffered, minutes, limit)["openings"]
            if preferred:
                return preferred
        return opening_options(gaps, minutes, limit)["openings"]

    async def _account_busy(
        self, identity: dict[str, Any], user_id: str, start: datetime, end: datetime
    ) -> list[tuple[datetime, datetime]]:
        """One connected account's busy intervals across the calendars it counts for availability."""
        schedule = account_schedule(identity["account_id"], self.connections)
        binding = await schedule._read_binding(user_id)
        calendars, _ = schedule._availability_selection(
            await schedule._included_calendars(user_id, binding=binding)
        )
        intervals = await schedule._busy_intervals(
            user_id=user_id,
            start=start,
            end=end,
            calendar_ids=[item["id"] for item in calendars],
            binding=binding,
        )
        await schedule.calendar._check_read_binding(user_id, binding)
        return intervals

    async def _account_day(
        self, identity: dict[str, Any], user_id: str, start: datetime, end: datetime
    ) -> tuple[dict[str, Any], list[tuple[datetime, datetime]]]:
        """One connected account's busy time for a stretch, and why it could not be read if it could not.

        Never raises for a provider or connection problem: the account is reported with a public
        reason (not connected, no calendar chosen for availability, a calendar Google will not
        show, the provider unavailable) and no busy time, so the caller names it and never treats
        it as free. When only some calendars of an account cannot be read, those are named and
        the others still contribute their busy time.
        """
        account: dict[str, Any] = {
            "account_id": str(identity.get("account_id") or ""),
            "account_email": identity.get("google_email"),
            "status": "unavailable",
            "reason_code": None,
            "unchecked_calendars": [],
        }
        if not identity.get("connected"):
            return {**account, "reason_code": "calendar_reauthorization_required"}, []
        try:
            schedule = account_schedule(identity["account_id"], self.connections)
            binding = await schedule._read_binding(user_id)
            calendars, _ = schedule._availability_selection(
                await schedule._included_calendars(user_id, binding=binding)
            )
            ids = [item["id"] for item in calendars]
            try:
                intervals = await schedule._busy_intervals(
                    user_id=user_id, start=start, end=end, calendar_ids=ids, binding=binding
                )
            except GoogleConnectionError as exc:
                if exc.reason_code != "calendar_unreadable" or len(calendars) > _PER_CALENDAR_RETRY:
                    raise
                # Google refused at least one calendar: ask for each, so the ones it refuses are named.
                answers = await asyncio.gather(
                    *(
                        schedule._busy_intervals(
                            user_id=user_id,
                            start=start,
                            end=end,
                            calendar_ids=[item["id"]],
                            binding=binding,
                        )
                        for item in calendars
                    ),
                    return_exceptions=True,
                )
                refused = [
                    _calendar_label(item)
                    for item, answer in zip(calendars, answers, strict=True)
                    if isinstance(answer, GoogleConnectionError)
                ]
                if not refused:
                    raise
                for answer in answers:
                    if isinstance(answer, BaseException) and not isinstance(
                        answer, GoogleConnectionError
                    ):
                        raise answer
                await schedule.calendar._check_read_binding(user_id, binding)
                return (
                    {
                        **account,
                        "status": "incomplete",
                        "reason_code": "calendar_unreadable",
                        "unchecked_calendars": refused,
                    },
                    _union_busy([answer for answer in answers if isinstance(answer, list)]),
                )
            await schedule.calendar._check_read_binding(user_id, binding)
        except GoogleConnectionError as exc:
            return {**account, "reason_code": _failure_reason(exc)}, []
        return {**account, "status": "checked"}, intervals

    async def _owner_day(
        self, *, user_id: str, day_start: datetime, day_end: datetime
    ) -> tuple[list[dict[str, Any]], list[tuple[datetime, datetime]]]:
        """Every connected account's busy time for a stretch: who was read, who was not, and the union."""
        try:
            status = await self.connections.calendar_accounts_status(
                user_id=user_id, include_pictures=False
            )
        except GoogleConnectionError:
            status = {}
        identities = [item for item in status.get("accounts", []) if isinstance(item, dict)]
        if len(identities) > calendar_account_capacity(status):
            return [
                {
                    "account_id": item["account_id"],
                    "account_email": item.get("google_email"),
                    "status": "unavailable",
                    "reason_code": "account_cap_exceeded",
                    "unchecked_calendars": [],
                }
                for item in identities
            ], []
        if (
            not identities
            or len(identities) != len(status.get("accounts", []))
            or len({item.get("account_id") for item in identities}) != len(identities)
        ):
            # Without the account inventory the other calendars are unknown, never free.
            return [
                {
                    "account_id": "*",
                    "account_email": None,
                    "status": "unavailable",
                    "reason_code": "calendar_accounts_unavailable",
                    "unchecked_calendars": [],
                }
            ], []
        results = await asyncio.gather(
            *(self._account_day(item, user_id, day_start, day_end) for item in identities)
        )
        return [account for account, _ in results], _union_busy([busy for _, busy in results])

    async def day_view(
        self,
        *,
        user_id: str,
        focus: dict[str, Any],
        time_zone: str,
        date: str,
    ) -> dict[str, Any]:
        """The owner's own busy time across every connected account for one local day.

        Free/busy only: no title, no place, nothing of any event. ``complete`` is true only when
        every connected account and calendar was read for the whole day; otherwise ``accounts``
        says which was not and why, and the day is never reported as free.
        """
        day_start, day_end = day_window(date, time_zone, "00:00", "24:00")
        accounts, busy = await self._owner_day(
            user_id=user_id, day_start=day_start, day_end=day_end
        )
        original_start, original_end = event_bounds(focus, time_zone)
        return {
            "complete": all(item["status"] == "checked" for item in accounts),
            "accounts": accounts,
            "busy": [
                {"start_at": _utc(max(left, day_start)), "end_at": _utc(min(right, day_end))}
                for left, right in busy
                if left < day_end and right > day_start
            ],
            "window": {"start_at": _utc(day_start), "end_at": _utc(day_end)},
            "original": {"start_at": _utc(original_start), "end_at": _utc(original_end)},
        }

    async def day_openings(
        self,
        *,
        user_id: str,
        focus: dict[str, Any],
        time_zone: str,
        date: str,
        limit: int = 20,
        people_busy: list[tuple[datetime, datetime]] | None = None,
    ) -> dict[str, Any]:
        """Openings on one local day that fit the invitation's full length on every connected account.

        This does not depend on whether the original request is free. The whole local day is
        offered (an 11 pm invitation can be moved to the evening), and the openings returned are
        the ``limit`` nearest the original's time of day, in time order. ``complete`` is true only
        when every connected account and calendar was read for the whole day, so a read that
        failed is "not checked", never "no openings", and ``accounts`` names which account (and
        which calendar) was not read and why. The original requested interval is held back as
        busy so it is never offered as the alternative, past time is never offered, and the
        owner's active holds count as busy because each one is an opaque event on the calendar.
        ``people_busy`` is the busy time of the other people on the invitation whose calendars
        could be read: an opening is then free for them too. A person who could not be read is
        left out of it (unknown never blocks and is never taken as free). Nothing is written.
        """
        unchecked: dict[str, Any] = {
            "date": date,
            "openings": [],
            "complete": False,
            "limited": False,
            "accounts": [],
        }
        start, end = event_bounds(focus, time_zone)
        minutes = int((end - start).total_seconds() // 60)
        if not 1 <= minutes <= 1440:
            return unchecked
        # A bad date or zone is the caller's mistake and is reported as one, not as "no openings".
        day_start, day_end = day_window(date, time_zone, "00:00", "24:00")
        day_start = max(day_start, _next_quarter_hour(datetime.now(UTC) + timedelta(minutes=1)))
        if day_end - day_start < end - start:
            # Nothing left of the day, or the invitation is longer than the day: known, not unread.
            return {**unchecked, "complete": True}
        accounts, owner_busy = await self._owner_day(
            user_id=user_id, day_start=day_start, day_end=day_end
        )
        if any(item["status"] != "checked" for item in accounts):
            # An unread account leaves the day unknown. Say which, and offer nothing from it.
            return {**unchecked, "accounts": accounts}
        blocked = _union_busy([owner_busy, [(start, end)], list(people_busy or [])])
        gaps = CalendarScheduleService._free_gaps(
            day_start,
            day_end,
            [
                (max(left, day_start), min(right, day_end))
                for left, right in blocked
                if left < day_end and right > day_start
            ],
        )
        anchor = _same_time_of_day(start, date, time_zone)
        openings, limited = _nearest_openings(
            gaps, minutes, anchor, min(max(limit, 1), 20), step=15 if minutes < 30 else 30
        )
        return {
            "date": date,
            "openings": openings,
            "complete": True,
            "limited": limited,
            "accounts": accounts,
        }

    async def availability(
        self, *, user_id: str, date: str, time_zone: str, duration_minutes: int = 30
    ) -> dict[str, Any]:
        """Board free time without event/portrait reads; snapshots stay private.

        This is an internal service result, not an API/model projection. Callers
        must allowlist public fields and keep board_accounts in encrypted state.
        """
        from hushh_mcp.services.google_calendar_booking import _verify_board_snapshot

        if (
            isinstance(duration_minutes, bool)
            or not isinstance(duration_minutes, int)
            or duration_minutes not in (15, 30, 60)
        ):
            raise GoogleConnectionError("Choose 15, 30 or 60 minutes", status_code=422)
        time_zone = normalize_time_zone(time_zone, default="")
        start, end = local_day_window(date, time_zone)
        status = await self.connections.calendar_accounts_status(user_id=user_id)
        identities = status.get("accounts", [])
        if not identities:
            raise GoogleConnectionError(
                "Connect Calendar first", status_code=403, reason_code="calendar_not_connected"
            )
        coverage = account_coverage(len(identities), calendar_account_capacity(status))
        if coverage:
            return {
                **coverage,
                "date": date,
                "time_zone": time_zone,
                "duration_minutes": duration_minutes,
                "time_min": GoogleCalendarService._utc_iso(start),
                "time_max": GoogleCalendarService._utc_iso(end),
                "accounts": [
                    {
                        "account_id": item["account_id"],
                        "account_email": item.get("google_email"),
                        "status": "incomplete",
                        "reason_code": "account_cap_exceeded",
                        "free_windows": [],
                    }
                    for item in identities
                ],
                "shared_free_windows": [],
                "board_accounts": [],
            }
        if len({x["account_id"] for x in identities}) != len(identities):
            raise GoogleConnectionError("Calendar accounts changed", status_code=409)

        async def load(identity: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any] | None]:
            public = {
                "account_id": identity["account_id"],
                "account_email": identity["google_email"],
                "status": "incomplete",
                "free_windows": [],
            }
            if not identity.get("connected"):
                return {**public, "reason_code": "calendar_reauthorization_required"}, None
            schedule = account_schedule(identity["account_id"], self.connections)
            try:
                binding = await schedule._read_binding(user_id)
                result = await schedule.free_windows(
                    user_id=user_id,
                    date=date,
                    time_zone=time_zone,
                    duration_minutes=duration_minutes,
                    max_windows=None,
                )
                if not binding or await schedule._read_binding(user_id) != binding:
                    raise GoogleConnectionError("Calendar connection changed", status_code=409)
                calendar_ids = [item["id"] for item in result["calendars"]]
                return {
                    **public,
                    "status": "complete",
                    "calendar_ids": calendar_ids,
                    "free_windows": result["windows"],
                }, {
                    "account_id": identity["account_id"],
                    "account_email": identity["google_email"],
                    "binding": list(binding),
                    "calendar_ids": calendar_ids,
                }
            except GoogleConnectionError as exc:
                return {**public, "reason_code": exc.reason_code}, None

        loaded = await asyncio.gather(*(load(identity) for identity in identities))
        accounts = [item[0] for item in loaded]
        snapshots = [item[1] for item in loaded if item[1] is not None]
        # A can reconnect while B/C finish, even with unchanged email/status.
        await _verify_board_snapshot(
            owner=self.connections,
            user_id=user_id,
            status_reader=self.connections.calendar_accounts_status,
            accounts=identities,
            snapshots=snapshots,
            reviewed=None,
        )
        complete = all(item["status"] == "complete" for item in accounts)
        return {
            "date": date,
            "time_zone": time_zone,
            "time_min": GoogleCalendarService._utc_iso(start),
            "time_max": GoogleCalendarService._utc_iso(end),
            "duration_minutes": duration_minutes,
            "complete": complete,
            "accounts": accounts,
            "board_accounts": snapshots if complete else [],
            "shared_free_windows": _shared_free_windows(accounts, duration_minutes)
            if complete
            else [],
        }

    async def events_between(
        self, *, user_id: str, start_date: str, end_date: str, time_zone: str
    ) -> dict[str, Any]:
        """Events on every connected account across inclusive civil dates, for Week and Month.

        Events only: free time, conflicts and portraits stay with the single-day read, so
        a month of dots never costs a month of availability checks. An account that
        cannot be read is reported, never treated as having no meetings.
        """
        zone = normalize_time_zone(time_zone, default="")
        first, last = local_day_window(start_date, zone)[0], local_day_window(end_date, zone)[0]
        if last < first or (last - first) > timedelta(days=_MAX_RANGE_DAYS):
            raise GoogleConnectionError("Choose up to six weeks at a time", status_code=422)
        status = await self.connections.calendar_accounts_status(user_id=user_id)
        identities = status["accounts"]
        if not identities:
            raise GoogleConnectionError(
                "Connect Calendar first", status_code=403, reason_code="calendar_not_connected"
            )

        coverage = account_coverage(len(identities), calendar_account_capacity(status))

        async def load(identity: dict[str, Any]) -> dict[str, Any]:
            base = {
                "account_id": identity["account_id"],
                "google_email": identity["google_email"],
                "connection_status": identity["status"],
            }
            if coverage:
                return {
                    **base,
                    "status": "incomplete",
                    "events": [],
                    "free_windows": [],
                    "unreadable_calendars": [],
                    "reason_code": "account_cap_exceeded",
                    "error": "Disconnect extra accounts before checking Calendar.",
                }
            if not identity["connected"]:
                return {
                    **base,
                    "status": "needs_reauth",
                    "events": [],
                    "unreadable_calendars": [],
                    "error": "Reconnect this Calendar account.",
                }
            schedule = account_schedule(identity["account_id"], self.connections)
            try:
                binding = await schedule._read_binding(user_id)
                result = await schedule.today(
                    user_id=user_id,
                    date=start_date,
                    through=end_date,
                    time_zone=zone,
                    include_hidden_invitations=True,
                )
                if binding != await schedule._read_binding(user_id):
                    raise GoogleConnectionError(
                        "Calendar account changed during the check", status_code=409
                    )
                return {
                    **base,
                    "status": "complete",
                    "events": [
                        {
                            **event,
                            "account_id": identity["account_id"],
                            "account_email": identity["google_email"],
                        }
                        for event in result["events"]
                    ],
                    "unreadable_calendars": result["unreadable_calendars"],
                }
            except GoogleConnectionError as exc:
                return {
                    **base,
                    "status": "incomplete",
                    "events": [],
                    "unreadable_calendars": [],
                    "error": str(exc),
                    "reason_code": exc.reason_code,
                }

        accounts = await asyncio.gather(*(load(identity) for identity in identities))
        _mark_declines(accounts)
        latest = await self.connections.calendar_accounts_status(user_id=user_id)
        if [
            (item["account_id"], item["google_email"], item["status"])
            for item in latest["accounts"]
        ] != [(item["account_id"], item["google_email"], item["status"]) for item in identities]:
            raise GoogleConnectionError(
                "Calendar account list changed. Refresh the schedule.", status_code=409
            )
        return {
            **coverage,
            "start_date": start_date,
            "end_date": end_date,
            "time_zone": zone,
            "accounts": accounts,
            "complete": all(account["status"] == "complete" for account in accounts),
            "checked_at": datetime.now(UTC).isoformat(),
        }

    async def day(
        self,
        *,
        user_id: str,
        date: str,
        time_zone: str,
        duration_minutes: int = 30,
        calendar_overrides_by_account: dict[str, dict[str, bool]] | None = None,
    ) -> dict[str, Any]:
        if duration_minutes not in (15, 30, 60):
            raise GoogleConnectionError("Choose 15, 30 or 60 minutes", status_code=422)
        status = await self.connections.calendar_accounts_status(user_id=user_id)
        identities = status["accounts"]
        if not identities:
            raise GoogleConnectionError(
                "Connect Calendar first", status_code=403, reason_code="calendar_not_connected"
            )
        overrides = calendar_overrides_by_account or {}
        if set(overrides) - {item["account_id"] for item in identities}:
            raise GoogleConnectionError(
                "Calendar account selection changed. Refresh the board.", status_code=409
            )

        coverage = account_coverage(len(identities), calendar_account_capacity(status))

        async def load(identity: dict[str, Any]) -> dict[str, Any]:
            base = {
                "account_id": identity["account_id"],
                "google_email": identity["google_email"],
                "connection_status": identity["status"],
            }
            if coverage:
                return {
                    **base,
                    "status": "incomplete",
                    "events": [],
                    "free_windows": [],
                    "unreadable_calendars": [],
                    "reason_code": "account_cap_exceeded",
                    "error": "Disconnect extra accounts before checking Calendar.",
                }
            if not identity["connected"]:
                return {
                    **base,
                    "status": "needs_reauth",
                    "events": [],
                    "free_windows": [],
                    "unreadable_calendars": [],
                    "error": "Reconnect this Calendar account.",
                }
            schedule = account_schedule(identity["account_id"], self.connections)
            try:
                binding = await schedule._read_binding(user_id)
                day, availability = await asyncio.gather(
                    schedule.today(
                        user_id=user_id,
                        date=date,
                        time_zone=time_zone,
                        include_hidden_invitations=True,
                    ),
                    schedule.free_windows(
                        user_id=user_id,
                        date=date,
                        time_zone=time_zone,
                        duration_minutes=duration_minutes,
                        max_windows=None,
                        calendar_overrides=overrides.get(identity["account_id"]),
                    ),
                )
                if binding != await schedule._read_binding(user_id):
                    raise GoogleConnectionError(
                        "Calendar account changed during the check", status_code=409
                    )
                return {
                    **base,
                    "status": "complete",
                    "events": [
                        {
                            **event,
                            "account_id": identity["account_id"],
                            "account_email": identity["google_email"],
                        }
                        for event in day["events"]
                    ],
                    "calendars": day["calendars"],
                    "calendar_options": availability["calendar_options"],
                    "unreadable_calendars": day["unreadable_calendars"],
                    "free_windows": availability["windows"]
                    if not day["unreadable_calendars"]
                    else [],
                    "checked_at": datetime.now(UTC).isoformat(),
                }
            except GoogleConnectionError as exc:
                return {
                    **base,
                    "status": "incomplete",
                    "events": [],
                    "free_windows": [],
                    "unreadable_calendars": [],
                    "error": str(exc),
                    "reason_code": exc.reason_code,
                }

        accounts = await asyncio.gather(*(load(identity) for identity in identities))
        _mark_declines(accounts)
        latest = await self.connections.calendar_accounts_status(user_id=user_id)
        if [
            (item["account_id"], item["google_email"], item["status"])
            for item in latest["accounts"]
        ] != [(item["account_id"], item["google_email"], item["status"]) for item in identities]:
            raise GoogleConnectionError(
                "Calendar account list changed. Refresh the board.", status_code=409
            )
        for account, identity in zip(accounts, latest["accounts"], strict=True):
            account["profile_photo_url"] = identity.get("profile_photo_url")
        complete = all(
            account["status"] == "complete" and not account["unreadable_calendars"]
            for account in accounts
        )
        shared = _shared_free_windows(accounts, duration_minutes) if complete else []
        conflicts_complete = complete and not any(
            account["unreadable_calendars"] for account in accounts
        )
        return {
            "date": date,
            "time_zone": time_zone,
            "duration_minutes": duration_minutes,
            "accounts": accounts,
            "complete": complete,
            **coverage,
            "conflicts_complete": conflicts_complete,
            "conflicts": _conflicts(accounts, time_zone),
            # The same HUSSH names and photos Invitations shows, so a person looks
            # identical on the board, in a meeting's detail and in Insights.
            "people": await calendar_directory_portraits(
                owner_user_id=user_id,
                events=[event for account in accounts for event in account["events"]],
                account_emails=[
                    identity["google_email"]
                    for identity in latest["accounts"]
                    if identity.get("connected") and identity.get("google_email_verified") is True
                ],
            ),
            "shared_free_windows": shared,
            "checked_at": datetime.now(UTC).isoformat(),
        }
