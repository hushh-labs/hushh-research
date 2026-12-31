"""A guest's answer to more than one date of a repeating meeting.

Google has no "this and following" for a guest. Its guide splits the series, which is an
organizer's edit: a guest who did that would get a meeting of their own. So the chosen date is
answered first, by the caller, and each later date is then answered on its own.

Yes and No are final on every date. A date that already has one is never written, and a reply to
the whole series puts back any such answer that Google changed with it.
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
        self.finals: dict[str, str] = {}

    async def _call(self, method: str, target: str, **more: Any) -> dict[str, Any]:
        path = f"/calendars/{quote(self.calendar_id, safe='')}/events/{target}"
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

    async def _write(self, event: dict[str, Any], answer: str, *, allowed: bool = True) -> bool:
        """Set one date quietly. The organizer already heard about the date that was tapped."""
        target = quote(event["id"], safe="")
        for attempt in range(2):
            if allowed and not can_reply(self._mine(event), answer):
                return False
            try:
                saved = await self._call(
                    "PATCH",
                    target,
                    headers={"If-Match": event["etag"]},
                    params={"sendUpdates": "none"},
                    payload=self.schedule.attendance_patch(event, answer, self.email),
                    **({"before_write": self.before_write} if self.before_write else {}),
                )
            except GoogleConnectionError as exc:
                # Another date of the series can move this one's version. Look again, once.
                if attempt or exc.status_code != 409:
                    return False
                event = await self._call("GET", target)
                if not event.get("etag"):
                    return False
                continue
            return self._mine(saved) == answer
        return False

    async def _write_all(self, wanted: list[tuple[dict[str, Any], str, bool]]) -> list[bool]:
        gate = asyncio.Semaphore(_AT_ONCE)

        async def one(event: dict[str, Any], answer: str, allowed: bool) -> bool:
            async with gate:
                try:
                    return await self._write(event, answer, allowed=allowed)
                except GoogleConnectionError:
                    return False

        tasks = [asyncio.create_task(one(*item)) for item in wanted]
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
        outcomes = await self._write_all([(event, self.response, True) for event in later])
        done = [event for event, ok in zip(later, outcomes, strict=True) if ok]
        result["saved"] += len(done)
        result["failed"] = len(later) - len(done)
        if done:
            result["through"] = _day(done[-1])
        return result

    async def master(self, chosen: dict[str, Any]) -> dict[str, Any]:
        """The series itself, still answerable, with the later answers a reply to it must keep."""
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
        await self.remember(str(series))
        return event

    async def remember(self, series: str) -> None:
        """The later dates that already have a Yes or No, read before the series is answered."""
        self.finals = {
            item["id"]: str(self._mine(item))
            for item in await self._dates(series, datetime.now(UTC))
            if self._mine(item) in FINAL
        }

    async def settle(self, chosen: dict[str, Any]) -> bool:
        """After the series is answered: the tapped date shows it, and earlier answers stand."""
        try:
            since = min(datetime.now(UTC), _original(chosen))
            dates = await self._dates(str(chosen["recurringEventId"]), since)
        except (GoogleConnectionError, ValueError, KeyError):
            return False
        wanted = [
            (event, self.finals[event["id"]], False)
            for event in dates
            if event["id"] in self.finals and self._mine(event) != self.finals[event["id"]]
        ]
        wanted += [
            (event, self.response, True)
            for event in dates
            if event["id"] == chosen["id"]
            and event["id"] not in self.finals
            and can_reply(self._mine(event), self.response)
        ]
        return all(await self._write_all(wanted))
