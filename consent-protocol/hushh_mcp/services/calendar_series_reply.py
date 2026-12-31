"""A guest's answer to more than one date of a repeating meeting.

Google has no "this and following" for a guest. Its guide splits the series, which is an
organizer's edit: a guest who did that would get a meeting of their own. So the chosen date is
answered first, by the caller, and each later date is then answered on its own.

Yes and No are final on every date. A date that already has one is never written. A reply to the
whole series first reads every date that was ever answered or changed on its own. It is refused,
before anything is written, when one of them says otherwise or that list has no certain end.
"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from typing import Any, Literal
from urllib.parse import quote
from zoneinfo import ZoneInfo

from hushh_mcp.services.calendar_invitations import can_reply, own_attendee
from hushh_mcp.services.google_connection_service import GoogleConnectionError

SeriesScope = Literal["instance", "following", "series"]
FINAL = ("accepted", "declined")
# Why a reply to the whole series was refused before anything was written.
ANSWERED = "calendar_series_dates_answered"
NOT_CHECKED = "calendar_series_not_checked"
CHOSEN_UNCONFIRMED = (
    "All events was saved, but this date couldn't be confirmed. Check your calendar."
)
# A series can have no end. These bound one tap: dates in all, how far ahead, and how long it runs.
MAX_DATES = 60
HORIZON = timedelta(days=366)
_BUDGET_SECONDS = 14
_AT_ONCE = 5
_MAX_PAGES = 4


def _original(event: dict[str, Any]) -> datetime:
    """When this date was planned, even if the organizer moved it since."""
    at = event.get("originalStartTime") or event.get("start") or {}
    if at.get("dateTime"):
        parsed = datetime.fromisoformat(at["dateTime"].replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=ZoneInfo(at.get("timeZone") or "UTC"))
        return parsed.astimezone(UTC)
    return datetime.fromisoformat(at["date"]).replace(tzinfo=UTC)


def _belongs(event: dict[str, Any], identity: str, series: str) -> bool:
    """Whether Google returned the date that was asked for, still part of the same series."""
    return event.get("id") == identity and event.get("recurringEventId") == series


def _day(event: dict[str, Any]) -> str:
    start = event.get("start") or {}
    return str(start.get("date") or start.get("dateTime") or "")


class SeriesReply:
    """One owner's tap on one repeating meeting. Every read here is live, never the display copy."""

    def __init__(
        self,
        schedule: Any,
        *,
        user_id: str,
        calendar_id: str,
        email: str,
        binding: tuple[str, ...],
        response: str,
        before_write: Callable[[], Awaitable[None]] | None = None,
    ) -> None:
        self.schedule = schedule
        self.user_id = user_id
        self.calendar_id = calendar_id
        self.email = email
        self.binding = binding
        self.response = response
        self.before_write = before_write
        self.uid = ""
        self.finals: set[str] = set()
        # Whether the chosen date was seen with this answer. Without it no reply is called saved.
        self.confirmed = True

    async def _call(self, method: str, target: str = "", **more: Any) -> dict[str, Any]:
        path = f"/calendars/{quote(self.calendar_id, safe='')}/events" + (target and f"/{target}")
        result = await self.schedule.calendar._request(
            user_id=self.user_id,
            method=method,
            path=path,
            access="manage",
            expected_binding=self.binding,
            **more,
        )
        return dict(result)

    def _mine(self, event: dict[str, Any]) -> str | None:
        return (own_attendee(event, self.email, raw=True) or {}).get("responseStatus")

    async def _dates(self, series: str, since: datetime) -> list[dict[str, Any]]:
        """The dates of the series the owner is invited to, from ``since``, in their planned order."""
        found: list[dict[str, Any]] = []
        page = None
        for _ in range(_MAX_PAGES):
            answer = await self._call(
                "GET",
                quote(series, safe="") + "/instances",
                params={
                    "timeMin": since.isoformat(),
                    "timeMax": (since + HORIZON).isoformat(),
                    "maxResults": 250,
                    **({"pageToken": page} if page else {}),
                },
            )
            found.extend(
                item
                for item in answer.get("items") or []
                if isinstance(item, dict)
                and item.get("id")
                and item.get("etag")
                and item.get("recurringEventId") == series
                and self._mine(item)
            )
            page = answer.get("nextPageToken")
            if not page:
                break
        return sorted(found, key=_original)

    async def _separate(self, series: str) -> list[dict[str, Any]] | None:
        """Every date that differs from its series, however far away. None when that is not certain.

        Google keeps a date that was answered or moved on its own as an event beside the series, and
        lists both, unexpanded, under one calendar UID. So this has no last date, unlike ``_dates``.
        """
        found: list[dict[str, Any]] = []
        page, whole = None, False
        for _ in range(_MAX_PAGES if self.uid else 0):
            answer = await self._call(
                "GET",
                params={
                    "iCalUID": self.uid,
                    "singleEvents": "false",
                    "maxResults": 250,
                    **({"pageToken": page} if page else {}),
                },
            )
            found.extend(item for item in answer.get("items") or [] if isinstance(item, dict))
            page = answer.get("nextPageToken")
            if not page:
                whole = True
                break
        # The series itself must be there, or this is not the list that was asked for.
        if not whole or not any(item.get("id") == series for item in found):
            return None
        return [item for item in found if item.get("recurringEventId") == series]

    async def _write(self, event: dict[str, Any]) -> bool:
        """Set one date quietly. The organizer already heard about the date that was tapped."""
        identity, series = str(event["id"]), str(event["recurringEventId"])
        target = quote(identity, safe="")
        for attempt in range(2):
            if not can_reply(self._mine(event), self.response):
                return False
            try:
                saved = await self._call(
                    "PATCH",
                    target,
                    headers={"If-Match": event["etag"]},
                    params={"sendUpdates": "none"},
                    payload=self.schedule.attendance_patch(event, self.response, self.email),
                    **({"before_write": self.before_write} if self.before_write else {}),
                )
            except GoogleConnectionError as exc:
                # Another date of the series can move this one's version. Look again, once.
                if attempt or exc.status_code != 409:
                    return False
                event = await self._call("GET", target)
                # A date the organizer took out of the series since is not this reply's to answer.
                if not event.get("etag") or not _belongs(event, identity, series):
                    return False
                continue
            return _belongs(saved, identity, series) and self._mine(saved) == self.response
        return False

    async def _write_all(self, wanted: list[dict[str, Any]]) -> list[bool]:
        gate = asyncio.Semaphore(_AT_ONCE)

        async def one(event: dict[str, Any]) -> bool:
            async with gate:
                try:
                    return await self._write(event)
                except GoogleConnectionError:
                    return False

        tasks = [asyncio.create_task(one(event)) for event in wanted]
        try:
            if tasks:
                await asyncio.wait(tasks, timeout=_BUDGET_SECONDS)
        finally:
            for task in tasks:
                if not task.done():
                    task.cancel()
            settled = await asyncio.gather(*tasks, return_exceptions=True)
        for outcome in settled:
            # A refused owner check stops the reply. Time running out only leaves dates unanswered.
            if isinstance(outcome, Exception):
                raise outcome
        return [outcome is True for outcome in settled]

    async def finish(self, scope: SeriesScope, chosen: dict[str, Any]) -> dict[str, Any]:
        """The rest of the reply, once the first write is confirmed. Facts for the owner's screen."""
        if scope == "following":
            return {"scope": scope, **await self.following(chosen)}
        return {"scope": scope, "settled": await self.settle(chosen)}

    async def following(self, chosen: dict[str, Any]) -> dict[str, Any]:
        """Answer the dates after ``chosen``, which already has its answer.

        ``saved`` counts it. ``failed`` dates were not confirmed, and ``through`` is the last date
        that was, so nothing is reported that Google did not return.
        """
        result: dict[str, Any] = {"saved": 1, "failed": 0, "through": _day(chosen)}
        try:
            since = _original(chosen)
            later = [
                event
                for event in await self._dates(str(chosen["recurringEventId"]), since)
                if event["id"] != chosen["id"]
                and _original(event) > since
                and event.get("status") != "cancelled"
                and can_reply(self._mine(event), self.response)
            ][: MAX_DATES - 1]
        except (GoogleConnectionError, ValueError, KeyError):
            return {**result, "failed": None}
        outcomes = await self._write_all(later)
        done = [event for event, ok in zip(later, outcomes, strict=True) if ok]
        result["saved"] += len(done)
        result["failed"] = len(later) - len(done)
        if done:
            result["through"] = _day(done[-1])
        return result

    async def master(self, chosen: dict[str, Any]) -> dict[str, Any]:
        """The series itself, once a reply to it is known to change no earlier Yes or No."""
        series = chosen.get("recurringEventId")
        event = await self._call("GET", quote(str(series), safe="")) if series else {}
        if (
            event.get("id") != series
            or not event.get("recurrence")
            or not event.get("etag")
            or event.get("recurringEventId")
        ):
            raise GoogleConnectionError(
                "This meeting does not repeat any more. Open it again.",
                status_code=409,
                reason_code="calendar_connection_changed",
            )
        if not can_reply(self._mine(event), self.response):
            raise GoogleConnectionError(
                "You already answered all events. Choose This event.",
                status_code=409,
                reason_code="calendar_series_already_responded",
            )
        await self.remember(event)
        return event

    async def remember(self, master: dict[str, Any]) -> None:
        """Read every date that already has a Yes or No. One that says otherwise stops the reply.

        A write to the series can change those dates too, and a repair afterwards may never run. So
        nothing is written unless every earlier answer is the one being given now.
        """
        self.uid = str(master.get("iCalUID") or "")
        answers = await self._answers(str(master["id"]))
        finals = {date: answer for date, answer in (answers or {}).items() if answer in FINAL}
        # Every one of these is looked at again within one tap, so the same limit applies.
        if answers is None or len(finals) > MAX_DATES:
            raise GoogleConnectionError(
                "Some dates couldn't be checked, so nothing was saved. Choose This event.",
                status_code=409,
                reason_code=NOT_CHECKED,
            )
        if any(answer != self.response for answer in finals.values()):
            raise GoogleConnectionError(
                "You already answered some dates, so nothing was saved. Choose This and following.",
                status_code=409,
                reason_code=ANSWERED,
            )
        self.finals = set(finals)

    async def _answers(self, series: str) -> dict[str, str] | None:
        """The owner's answer on every date that differs from its series. None if one is not known.

        A listing can leave out a date's guests. That answer may be a No, so the date is read on its
        own, and a date that still does not show the owner's answer is never taken as open.
        """
        dates = await self._separate(series)
        if dates is None:
            return None
        live = {str(d.get("id") or ""): d for d in dates if d.get("status") != "cancelled"}
        hidden = [identity for identity, date in live.items() if not self._mine(date)]
        if "" in live or len(hidden) > MAX_DATES:
            return None
        live.update(zip(hidden, await self._look(hidden, series), strict=True))
        # Cancelled since it was listed: there is no answer left to keep.
        answers = {
            identity: self._mine(date) if date else None
            for identity, date in live.items()
            if not date or date.get("status") != "cancelled"
        }
        known = {identity: answer for identity, answer in answers.items() if answer}
        return known if len(known) == len(answers) else None

    async def _look(self, identities: list[str], series: str) -> list[dict[str, Any] | None]:
        """These dates, each read on its own. None for one that is not in this series any more."""
        gate = asyncio.Semaphore(_AT_ONCE)

        async def look(identity: str) -> dict[str, Any] | None:
            async with gate:
                event = await self._call("GET", quote(identity, safe=""))
            return event if _belongs(event, identity, series) else None

        return list(await asyncio.gather(*(look(identity) for identity in identities)))

    async def settle(self, chosen: dict[str, Any]) -> bool:
        """After the series is answered, see the answer on the dates that differ from it.

        True only when every one of them, and the chosen date, was seen with this answer.
        """
        try:
            settled = await self._settle_dates(chosen)
        except (GoogleConnectionError, ValueError, KeyError):
            settled = False
        self.confirmed = await self._shows_answer(chosen)
        return settled and self.confirmed

    async def _shows_answer(self, chosen: dict[str, Any]) -> bool:
        """The chosen date itself, read again: still on, still in this series, with this answer."""
        try:
            seen = await self._call("GET", quote(chosen["id"], safe=""))
        except GoogleConnectionError:
            return False
        return (
            _belongs(seen, chosen["id"], chosen["recurringEventId"])
            and seen.get("status") != "cancelled"
            and self._mine(seen) == self.response
        )

    async def _settle_dates(self, chosen: dict[str, Any]) -> bool:
        series = str(chosen["recurringEventId"])
        dates = await self._separate(series)
        if dates is None:
            return False
        held = {str(item.get("id")): item for item in dates}
        kept = {*self.finals, chosen["id"]}
        # Google may drop a date that no longer differs from its series. Look at it directly.
        missing = [identity for identity in kept if identity not in held]
        for identity, event in zip(missing, await self._look(missing, series), strict=True):
            # One that left the series is not written, and the reply is not called settled.
            held[identity] = event or {"status": "cancelled"}
        now = datetime.now(UTC)
        open_dates = [
            event
            for identity, event in held.items()
            if event.get("status") != "cancelled"
            and event.get("etag")
            and self._mine(event) not in (None, self.response)
            and can_reply(self._mine(event), self.response)
            and (identity in kept or _original(event) >= now)
        ]
        written = await self._write_all(open_dates)
        done = {event["id"] for event, ok in zip(open_dates, written, strict=True) if ok}
        return all(written) and all(
            one in done or self._mine(held.get(one, {})) == self.response for one in self.finals
        )
