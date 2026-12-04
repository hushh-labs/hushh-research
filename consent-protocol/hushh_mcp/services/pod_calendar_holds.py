"""A private agent's temporary holds: the Calendar event is the record.

The hub keeps a hold's state in a database row and marks the Calendar event it made. A private
agent has no durable SQL store (its local SQLite is an in-memory index and goes with the pod), and
it must not invent one: this module keeps the same rules with the marked event as the only record.

* A hold is one busy, private event with no guests, written with ``sendUpdates=none``; nothing is
  mailed or invited from here.
* The event id is derived from the owner, account and offer, so asking twice for the same offer
  reads the first back and never makes a second hold.
* Success is reported only after Google returned an event that is exactly the hold.
* A hold is removed only when it carries its own marker.
* What is written on the event is identifiers, times and a digest of the organizer. No guest or
  organizer address, no message, no credential.

State is read from Google every time: an open hold is a live marked event that has not expired. An
expired hold, a hold whose invitation the organizer cancelled, and a hold the organizer confirmed
(their own invitation, accepted by the owner, at exactly the held time) are removed when the
holds are read, as on the hub.
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from typing import Any
from urllib.parse import quote

from hushh_mcp.services.calendar_holds import (
    HOLD_MARKER,
    CalendarHoldService,
    hold_hours,
    hold_identity,
    holds_enabled,
    organizer_digest,
)
from hushh_mcp.services.calendar_opening_selection import instant
from hushh_mcp.services.google_connection_contract import GoogleConnectionError

# Lets every hold be listed with one provider filter; the per-hold marker names the hold itself.
HOLD_KIND = "hushhHoldKind"
_FOR = "hushhHoldFor"
_EXPIRES = "hushhHoldExpires"
_SOURCE = "hushhHoldSource"
_ORGANIZER = "hushhHoldOrganizer"
_MAX_OPEN = 20


def _error(message: str, status: int = 409, reason: str = "calendar_hold_unavailable"):
    return GoogleConnectionError(message, status_code=status, reason_code=reason)


def _iso(value: datetime) -> str:
    return value.astimezone(UTC).isoformat().replace("+00:00", "Z")


def offer_review_id(owner: str, account: str, source_key: str, start_at: str, end_at: str) -> str:
    """One offer, one hold: the same invitation and time always names the same hold."""
    digest = hashlib.sha256(
        json.dumps(["calendar-offer", owner, account, source_key, start_at, end_at]).encode()
    ).hexdigest()
    return digest[:32]


class PodCalendarHolds:
    def __init__(
        self,
        *,
        calendar: Any,
        account: str,
        clock: Callable[[], datetime] = lambda: datetime.now(UTC),
    ) -> None:
        self.calendar = calendar
        self.account = account
        self.clock = clock

    @staticmethod
    def _path(calendar_id: str, event_id: str | None = None) -> str:
        base = f"/calendars/{quote(calendar_id, safe='')}/events"
        return f"{base}/{quote(event_id, safe='')}" if event_id else base

    @staticmethod
    def _public(event: dict[str, Any], calendar_id: str) -> dict[str, Any]:
        private = (event.get("extendedProperties") or {}).get("private") or {}
        return {
            "hold_id": private.get(HOLD_MARKER),
            "state": "active",
            "reason": None,
            "calendar_id": calendar_id,
            "start_at": _iso(instant(str((event.get("start") or {}).get("dateTime")))),
            "end_at": _iso(instant(str((event.get("end") or {}).get("dateTime")))),
            "expires_at": _iso(instant(str(private.get(_EXPIRES)))),
            # The digest the invitation list named; the provider ids stay on the owner's own event.
            "invitation": {"id": private.get(_FOR)},
        }

    @staticmethod
    def _is_ours(event: dict[str, Any]) -> bool:
        private = (event.get("extendedProperties") or {}).get("private") or {}
        return (
            event.get("status") != "cancelled"
            and not event.get("attendees")
            and event.get("id") == private.get(HOLD_MARKER)
            and bool(private.get(HOLD_KIND))
        )

    async def _read(
        self, *, user_id: str, calendar_id: str, binding: tuple[str, ...] | None
    ) -> list[dict[str, Any]]:
        page = await self.calendar._request(
            user_id=user_id,
            method="GET",
            path=self._path(calendar_id),
            access="manage",
            params={
                "privateExtendedProperty": f"{HOLD_KIND}=1",
                "showDeleted": "false",
                "maxResults": _MAX_OPEN + 5,
            },
            expected_binding=binding,
        )
        return [event for event in page.get("items") or [] if self._is_ours(event)]

    async def place(
        self,
        *,
        user_id: str,
        invitation: str,
        source_calendar_id: str,
        source_event_id: str,
        organizer_email: str,
        title: str,
        start_at: str,
        end_at: str,
        time_zone: str,
        binding: tuple[str, ...] | None,
        calendar_id: str = "primary",
    ) -> dict[str, Any]:
        """Reserve the offered time. Returns the hold only once Google shows exactly that event."""
        if not holds_enabled():
            raise _error("New holds are switched off.", 409, "calendar_holds_disabled")
        now = self.clock()
        review_id = offer_review_id(user_id, self.account, invitation, start_at, end_at)
        hold_id = hold_identity(user_id, self.account, review_id)
        open_holds = await self._read(user_id=user_id, calendar_id=calendar_id, binding=binding)
        for event in open_holds:
            private = event["extendedProperties"]["private"]
            if private.get(HOLD_MARKER) == hold_id:
                return self._public(event, calendar_id)
            if private.get(_FOR) == invitation:
                raise _error(
                    "A time is already on hold for this invitation. Withdraw it first.",
                    409,
                    "calendar_hold_exists",
                )
        if len(open_holds) >= _MAX_OPEN:
            raise _error("Too many holds are open. Withdraw one first.", 409, "calendar_hold_limit")
        expires = now + timedelta(hours=hold_hours())
        payload = CalendarHoldService._payload(
            hold_id,
            title=title,
            start_at=_iso(instant(start_at)),
            end_at=_iso(instant(end_at)),
            zone=time_zone,
            until=expires.strftime("%d %b %Y %H:%M UTC"),
        )
        payload["extendedProperties"]["private"].update(
            {
                HOLD_KIND: "1",
                _FOR: invitation,
                _EXPIRES: _iso(expires),
                _SOURCE: json.dumps([source_calendar_id, source_event_id]),
                _ORGANIZER: organizer_digest(organizer_email),
            }
        )
        try:
            created = await self.calendar._request(
                user_id=user_id,
                method="POST",
                path=self._path(calendar_id),
                access="manage",
                params={"sendUpdates": "none"},
                payload=payload,
                expected_binding=binding,
            )
        except GoogleConnectionError as exc:
            if exc.reason_code != "calendar_event_exists":
                raise
            # An earlier answer was lost: read the event back, never create a second one.
            created = await self.calendar._request(
                user_id=user_id,
                method="GET",
                path=self._path(calendar_id, hold_id),
                access="manage",
                expected_binding=binding,
            )
        if not CalendarHoldService._is_hold(created, hold_id, start_at, end_at):
            raise _error(
                "The time could not be held. Check your calendar before trying again.",
                502,
                "calendar_hold_unconfirmed",
            )
        created.setdefault("extendedProperties", {}).setdefault("private", {}).update(
            payload["extendedProperties"]["private"]
        )
        return self._public(created, calendar_id)

    async def release(
        self,
        *,
        user_id: str,
        hold_id: str,
        reason: str,
        binding: tuple[str, ...] | None,
        calendar_id: str = "primary",
    ) -> dict[str, Any]:
        """Remove the event, but only when it carries this hold's own marker."""
        try:
            event = await self.calendar._request(
                user_id=user_id,
                method="GET",
                path=self._path(calendar_id, hold_id),
                access="manage",
                expected_binding=binding,
            )
        except GoogleConnectionError as exc:
            if exc.reason_code == "calendar_not_found":
                return self._closed(hold_id, reason, calendar_id)
            raise
        private = (event.get("extendedProperties") or {}).get("private") or {}
        if event.get("status") != "cancelled":
            if private.get(HOLD_MARKER) != hold_id or not private.get(HOLD_KIND):
                # The id belongs to something that is not this hold. Leave it alone.
                raise _error("This hold was not found.", 404, "calendar_hold_not_found")
            try:
                await self.calendar._request(
                    user_id=user_id,
                    method="DELETE",
                    path=self._path(calendar_id, hold_id),
                    access="manage",
                    params={"sendUpdates": "none"},
                    expected_binding=binding,
                )
            except GoogleConnectionError as exc:
                if exc.reason_code != "calendar_not_found":
                    raise
        return self._closed(hold_id, reason, calendar_id, event)

    def _closed(
        self, hold_id: str, reason: str, calendar_id: str, event: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        closed: dict[str, Any] = {
            "hold_id": hold_id,
            "state": {"expired": "expired", "confirmed": "confirmed"}.get(reason, "released"),
            "reason": reason,
            "calendar_id": calendar_id,
        }
        if event is not None and (event.get("start") or {}).get("dateTime"):
            private = (event.get("extendedProperties") or {}).get("private") or {}
            closed.update(
                {
                    "start_at": _iso(instant(str(event["start"]["dateTime"]))),
                    "end_at": _iso(instant(str(event["end"]["dateTime"]))),
                    "expires_at": _iso(instant(str(private.get(_EXPIRES, _iso(self.clock()))))),
                    "invitation": {"id": private.get(_FOR)},
                }
            )
        return closed

    async def reconcile(
        self, *, user_id: str, binding: tuple[str, ...] | None, calendar_id: str = "primary"
    ) -> list[dict[str, Any]]:
        """Remove what is over, then return the owner's open holds."""
        now = self.clock()
        kept: list[dict[str, Any]] = []
        for event in await self._read(user_id=user_id, calendar_id=calendar_id, binding=binding):
            private = event["extendedProperties"]["private"]
            hold_id = private[HOLD_MARKER]
            try:
                expires = instant(str(private.get(_EXPIRES)))
            except (TypeError, ValueError):
                expires = now
            reason = None
            if expires <= now:
                reason = "expired"
            else:
                reason = await self._organizer_outcome(
                    user_id=user_id, event=event, calendar_id=calendar_id, binding=binding
                )
            if reason:
                await self.release(
                    user_id=user_id,
                    hold_id=hold_id,
                    reason=reason,
                    binding=binding,
                    calendar_id=calendar_id,
                )
            else:
                kept.append(self._public(event, calendar_id))
        return kept

    async def _organizer_outcome(
        self,
        *,
        user_id: str,
        event: dict[str, Any],
        calendar_id: str,
        binding: tuple[str, ...] | None,
    ) -> str | None:
        """``organizer_cancelled`` or ``confirmed`` once the organizer has answered, else nothing."""
        private = event["extendedProperties"]["private"]
        try:
            source_calendar, source_event = json.loads(private.get(_SOURCE) or "[]")
            original = await self.calendar._request(
                user_id=user_id,
                method="GET",
                path=self._path(str(source_calendar), str(source_event)),
                access="manage",
                expected_binding=binding,
            )
            if original.get("status") == "cancelled":
                return "organizer_cancelled"
        except GoogleConnectionError as exc:
            return "organizer_cancelled" if exc.reason_code == "calendar_not_found" else None
        except (TypeError, ValueError):
            return None
        start, end = event["start"]["dateTime"], event["end"]["dateTime"]
        try:
            page = await self.calendar.list_events(
                user_id=user_id,
                start_at=_iso(instant(start)),
                end_at=_iso(instant(end)),
                calendar_id=calendar_id,
                max_results=50,
                expected_binding=binding,
            )
        except GoogleConnectionError:
            return None
        for other in page.get("events") or []:
            if self._confirms(other, event):
                return "confirmed"
        return None

    @staticmethod
    def _confirms(other: dict[str, Any], hold: dict[str, Any]) -> bool:
        """The organizer's own event, at exactly the held time, accepted by the owner."""
        try:
            private = hold["extendedProperties"]["private"]
            organizer = str((other.get("organizer") or {}).get("email") or "")
            own = next(
                (a for a in other.get("attendees") or [] if a.get("self")),
                None,
            )
            return (
                other.get("id") != hold.get("id")
                and other.get("status") != "cancelled"
                and bool(organizer)
                and organizer_digest(organizer) == private.get(_ORGANIZER)
                and own is not None
                and own.get("response_status") == "accepted"
                and instant(str((other.get("start") or {}).get("dateTime")))
                == instant(str(hold["start"]["dateTime"]))
                and instant(str((other.get("end") or {}).get("dateTime")))
                == instant(str(hold["end"]["dateTime"]))
            )
        except (TypeError, ValueError, KeyError):
            return False
