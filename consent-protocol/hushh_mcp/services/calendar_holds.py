"""Temporary private busy holds for approved alternative meeting times.

A hold is one busy, private Calendar event with no guests that reserves a time the
owner has offered to an organizer, until the organizer answers or the hold expires.

Rules this module keeps:

* The ledger row is written before the provider call and the event id is derived from
  the review, so an uncertain answer is reconciled with a read, never a second create.
* Success is reported only after the provider acknowledged an event that is exactly the
  hold. Any other answer is ``uncertain`` or ``failed`` and says so.
* Nothing is ever mailed or invited from here: every provider write sends no updates.
* A hold is removed only when it carries this hold's own marker.
* Only identifiers, times and states are stored. No titles, guest or organizer
  addresses (a digest is kept to recognise the organizer), messages or credentials.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import logging
import os
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from typing import Any
from urllib.parse import quote

from hushh_mcp.services.calendar_opening_selection import instant
from hushh_mcp.services.google_connection_contract import GoogleConnectionError

logger = logging.getLogger(__name__)

HOLD_MARKER = "hushhHold"
DEFAULT_HOLD_HOURS = 24
_MAX_HOLD_HOURS = 72
# A timed-out create may still land. Wait before concluding that nothing was made.
_UNCERTAIN_GRACE = timedelta(minutes=2)

# Provider answers that prove nothing was written. Everything else is uncertain.
_DEFINITIVE = frozenset(
    {
        "calendar_invalid_request",
        "calendar_reauthorization_required",
        "calendar_permission_required",
        "calendar_rate_limited",
        "calendar_not_found",
        "calendar_connection_changed",
        "calendar_not_connected",
    }
)
_OPEN = ("creating", "active", "releasing", "uncertain")
_FINAL = {"expired": "expired", "confirmed": "confirmed"}


def hold_hours() -> int:
    """The visible hold length. Configurable, 24 hours unless an operator says otherwise."""
    try:
        value = int(os.getenv("CALENDAR_HOLD_HOURS", str(DEFAULT_HOLD_HOURS)))
    except ValueError:
        return DEFAULT_HOLD_HOURS
    return value if 1 <= value <= _MAX_HOLD_HOURS else DEFAULT_HOLD_HOURS


def holds_enabled() -> bool:
    """Whether new holds may be placed. An operator can switch creation off to roll back
    without a code change; reading, withdrawing, expiring and reconciling existing holds
    never consult this, so a rollback cannot strand a hold on someone's calendar."""
    return os.getenv("CALENDAR_HOLDS_ENABLED", "true").strip().lower() not in {
        "0",
        "false",
        "off",
        "no",
    }


def hold_identity(user_id: str, account_id: str, review_id: str) -> str:
    """Google event ids are 5-1024 characters of a-v and 0-9; this is also the hold id."""
    digest = hashlib.sha256(
        json.dumps(["calendar-hold", user_id, account_id, review_id]).encode()
    ).digest()[:20]
    return base64.b32hexencode(digest).decode().lower()


def organizer_digest(email: str) -> str:
    return hashlib.sha256(email.strip().casefold().encode()).hexdigest()


def _when(value: Any) -> datetime:
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=UTC)
    parsed: datetime = instant(str(value).replace(" ", "T", 1))
    return parsed


def _iso(value: datetime) -> str:
    return value.astimezone(UTC).isoformat().replace("+00:00", "Z")


def _error(message: str, status: int = 409, reason: str = "calendar_hold_unavailable"):
    return GoogleConnectionError(message, status_code=status, reason_code=reason)


def public_hold(row: dict[str, Any]) -> dict[str, Any]:
    """What an owner may see. No provider event id for the hold and no organizer.

    ``invitation`` names the owner's own invitation the time was offered for, so the screen can show
    which reply is waiting; it is the identifier the owner's invitation list already carries.
    """
    source_calendar, source_event = row.get("source_calendar_id"), row.get("source_event_id")
    return {
        "hold_id": row["hold_id"],
        "invitation": (
            {"calendar_id": source_calendar, "event_id": source_event}
            if source_calendar and source_event
            else None
        ),
        "state": row["state"],
        "reason": row.get("state_reason"),
        "calendar_id": row["calendar_id"],
        "start_at": _iso(_when(row["start_at"])),
        "end_at": _iso(_when(row["end_at"])),
        "expires_at": _iso(_when(row["expires_at"])),
    }


def holds_all_day_event(event: dict[str, Any], start_at: datetime, end_at: datetime) -> bool:
    """Whether an all-day event falls on exactly the civil day a hold covers.

    An all-day event carries dates and no zone, and a hold carries instants. The offset between
    the date and the held midnight must be a real one, and the same at both ends within a clock
    change, so the day before or after is never taken for the held day.
    """
    first = str((event.get("start") or {}).get("date") or "")
    last = str((event.get("end") or {}).get("date") or "")
    if not first or not last or not timedelta(hours=23) <= end_at - start_at <= timedelta(hours=25):
        return False
    before = datetime.fromisoformat(first).replace(tzinfo=UTC) - start_at
    after = datetime.fromisoformat(last).replace(tzinfo=UTC) - end_at
    return timedelta(hours=-10) <= before < timedelta(hours=14) and abs(
        before - after
    ) <= timedelta(hours=1)


def at_held_time(event: dict[str, Any], start_at: datetime, end_at: datetime) -> bool:
    """The event is at exactly the held time, or is the all-day event of a held day."""
    if (event.get("start") or {}).get("date"):
        return holds_all_day_event(event, start_at, end_at)
    return bool(
        instant(str((event.get("start") or {}).get("dateTime"))) == start_at
        and instant(str((event.get("end") or {}).get("dateTime"))) == end_at
    )


class CalendarHoldService:
    def __init__(
        self,
        *,
        calendar: Any,
        db: Any,
        clock: Callable[[], datetime] = lambda: datetime.now(UTC),
    ) -> None:
        self.calendar = calendar
        self.db = db
        self.clock = clock

    async def _sql(self, sql: str, params: dict[str, Any]) -> Any:
        return await asyncio.to_thread(self.db.execute_raw, sql, params)

    @property
    def _account(self) -> str:
        return str(getattr(self.calendar.connections, "account_id", "default") or "default")

    @staticmethod
    def _path(calendar_id: str, provider_id: str) -> str:
        return f"/calendars/{quote(calendar_id, safe='')}/events/{quote(provider_id, safe='')}"

    async def _row(self, user_id: str, *, hold_id: str | None = None, review_id: str | None = None):
        value: str | None = hold_id or review_id
        if hold_id:
            sql = "SELECT * FROM calendar_holds WHERE user_id = :user_id AND hold_id = :value"
        else:
            sql = "SELECT * FROM calendar_holds WHERE user_id = :user_id AND review_id = :value"
        result = await self._sql(sql, {"user_id": user_id, "value": value})
        return dict(result.data[0]) if result.data else None

    async def _move(
        self,
        user_id: str,
        hold_id: str,
        *,
        to: str,
        reason: str | None,
        allowed: tuple[str, ...],
        confirmed_event_id: str | None = None,
    ) -> bool:
        """One compare-and-set transition. False means another worker already moved it."""
        now = self.clock()
        result = await self._sql(
            "UPDATE calendar_holds SET state = CAST(:to AS TEXT), "
            "state_reason = CAST(:reason AS TEXT), updated_at = :now, "
            "confirmed_event_id = COALESCE(CAST(:confirmed AS TEXT), confirmed_event_id), "
            "settled_at = CASE WHEN CAST(:to AS TEXT) IN ('released','expired','confirmed','failed') "
            "THEN :now ELSE settled_at END "
            "WHERE hold_id = :hold_id AND user_id = :user_id "
            "AND state = ANY(CAST(:allowed AS TEXT[])) "
            "RETURNING hold_id",
            {
                "to": to,
                "reason": reason,
                "now": now,
                "confirmed": confirmed_event_id,
                "hold_id": hold_id,
                "user_id": user_id,
                "allowed": list(allowed),
            },
        )
        return bool(result.data)

    # -- create ---------------------------------------------------------------------

    @staticmethod
    def _payload(hold_id: str, *, title: str, start_at: str, end_at: str, zone: str, until: str):
        return {
            "id": hold_id,
            "summary": ("Hold: " + " ".join(title.split()))[:200],
            "description": (
                "A temporary hold from One while you wait for the organizer to confirm. "
                f"It is removed automatically after {until}, or sooner if you withdraw it."
            ),
            "start": {"dateTime": start_at, "timeZone": zone},
            "end": {"dateTime": end_at, "timeZone": zone},
            "visibility": "private",
            "transparency": "opaque",
            "status": "confirmed",
            "reminders": {"useDefault": False, "overrides": []},
            "guestsCanModify": False,
            "guestsCanInviteOthers": False,
            "extendedProperties": {"private": {HOLD_MARKER: hold_id}},
        }

    @staticmethod
    def _is_hold(event: dict[str, Any], hold_id: str, start_at: Any, end_at: Any) -> bool:
        """True only for an event that is exactly this hold: marker, no guests, same time."""
        try:
            private = (event.get("extendedProperties") or {}).get("private") or {}
            return (
                event.get("id") == hold_id
                and event.get("status") != "cancelled"
                and private.get(HOLD_MARKER) == hold_id
                and not event.get("attendees")
                and instant(str((event.get("start") or {}).get("dateTime"))) == _when(start_at)
                and instant(str((event.get("end") or {}).get("dateTime"))) == _when(end_at)
            )
        except (TypeError, ValueError):
            return False

    async def create(
        self,
        *,
        user_id: str,
        review_id: str,
        binding: tuple[str, ...] | None,
        source_calendar_id: str,
        source_event_id: str,
        title: str,
        organizer_email: str,
        start_at: str,
        end_at: str,
        time_zone: str,
        calendar_id: str = "primary",
        before_write: Callable[[], Awaitable[None]] | None = None,
    ) -> dict[str, Any]:
        """Reserve the slot. Returns the hold as it stands; never raises for a provider answer."""
        account = self._account
        hold_id = hold_identity(user_id, account, review_id)
        now = self.clock()
        expires = now + timedelta(hours=hold_hours())
        inserted = await self._sql(
            "INSERT INTO calendar_holds (hold_id, user_id, account_id, calendar_id, provider_event_id, "
            "source_calendar_id, source_event_id, organizer_hash, start_at, end_at, review_id, state, "
            "expires_at, created_at, updated_at) VALUES (:hold_id, :user_id, :account, :calendar_id, "
            ":hold_id, :source_calendar_id, :source_event_id, :organizer, :start_at, :end_at, "
            ":review_id, 'creating', :expires, :now, :now) "
            # No conflict target: the hold id and the (owner, review) pair are both unique, and two
            # concurrent offers for one review collide on whichever index they reach first.
            "ON CONFLICT DO NOTHING RETURNING hold_id",
            {
                "hold_id": hold_id,
                "user_id": user_id,
                "account": account,
                "calendar_id": calendar_id,
                "source_calendar_id": source_calendar_id,
                "source_event_id": source_event_id,
                "organizer": organizer_digest(organizer_email),
                "start_at": _when(start_at),
                "end_at": _when(end_at),
                "review_id": review_id,
                "expires": expires,
                "now": now,
            },
        )
        if not inserted.data:
            # This review already tried. Reconcile what happened; never create a second hold.
            existing = await self._row(user_id, review_id=review_id)
            if existing is None:
                raise _error("The hold could not be recorded.", 503)
            return await self._reconcile_one(existing, binding=binding)
        payload = self._payload(
            hold_id,
            title=title,
            start_at=_iso(_when(start_at)),
            end_at=_iso(_when(end_at)),
            zone=time_zone,
            until=expires.strftime("%d %b %Y %H:%M UTC"),
        )
        try:
            created = await self.calendar._request(
                user_id=user_id,
                method="POST",
                path=f"/calendars/{quote(calendar_id, safe='')}/events",
                access="manage",
                params={"sendUpdates": "none"},
                payload=payload,
                expected_binding=binding,
                **({"before_write": before_write} if before_write is not None else {}),
            )
        except GoogleConnectionError as exc:
            if exc.reason_code == "calendar_event_exists":
                return await self._reconcile_one(
                    await self._row(user_id, hold_id=hold_id), binding=binding
                )
            definitive = exc.reason_code in _DEFINITIVE
            await self._move(
                user_id,
                hold_id,
                to="failed" if definitive else "uncertain",
                reason=exc.reason_code or "calendar_unavailable",
                allowed=("creating",),
            )
            return public_hold(await self._row(user_id, hold_id=hold_id))
        if self._is_hold(created, hold_id, start_at, end_at):
            await self._move(user_id, hold_id, to="active", reason=None, allowed=("creating",))
        else:
            await self._move(
                user_id, hold_id, to="uncertain", reason="unexpected_answer", allowed=("creating",)
            )
        return public_hold(await self._row(user_id, hold_id=hold_id))

    # -- read back an event that may or may not exist -----------------------------

    async def _provider_event(self, row: dict[str, Any], binding: tuple[str, ...] | None):
        try:
            return await self.calendar._request(
                user_id=row["user_id"],
                method="GET",
                path=self._path(row["calendar_id"], row["provider_event_id"]),
                access="manage",
                expected_binding=binding,
            )
        except GoogleConnectionError as exc:
            if exc.reason_code == "calendar_not_found":
                return None
            raise

    async def _reconcile_one(
        self, row: dict[str, Any], *, binding: tuple[str, ...] | None
    ) -> dict[str, Any]:
        """Settle an unfinished create from Google's own record."""
        user_id, hold_id = row["user_id"], row["hold_id"]
        if row["state"] not in ("creating", "uncertain"):
            return public_hold(row)
        try:
            event = await self._provider_event(row, binding)
        except GoogleConnectionError as exc:
            await self._move(
                user_id,
                hold_id,
                to="uncertain",
                reason=exc.reason_code or "calendar_unavailable",
                allowed=("creating", "uncertain"),
            )
            return public_hold(await self._row(user_id, hold_id=hold_id))
        if event is not None and self._is_hold(event, hold_id, row["start_at"], row["end_at"]):
            await self._move(
                user_id, hold_id, to="active", reason=None, allowed=("creating", "uncertain")
            )
        elif event is None and self.clock() - _when(row["updated_at"]) > _UNCERTAIN_GRACE:
            await self._move(
                user_id,
                hold_id,
                to="failed",
                reason="not_created",
                allowed=("creating", "uncertain"),
            )
        elif event is not None:
            await self._move(
                user_id,
                hold_id,
                to="failed",
                reason="event_id_in_use",
                allowed=("creating", "uncertain"),
            )
        return public_hold(await self._row(user_id, hold_id=hold_id))

    # -- release --------------------------------------------------------------------

    async def release(
        self,
        *,
        user_id: str,
        hold_id: str,
        reason: str,
        confirmed_event_id: str | None = None,
        binding: tuple[str, ...] | None = None,
    ) -> dict[str, Any]:
        """Remove the provider event, then settle. A hold that cannot be removed stays visible."""
        row = await self._row(user_id, hold_id=hold_id)
        if row is None or row["account_id"] != self._account:
            raise _error("This hold was not found.", 404, "calendar_hold_not_found")
        if row["state"] in ("released", "expired", "confirmed", "failed"):
            return public_hold(row)
        if row["state"] != "releasing":
            await self._move(
                user_id,
                hold_id,
                to="releasing",
                reason=reason,
                allowed=("active", "uncertain", "creating"),
                confirmed_event_id=confirmed_event_id,
            )
            row = await self._row(user_id, hold_id=hold_id)
        reason = row.get("state_reason") or reason
        try:
            event = await self._provider_event(row, binding)
            if event is not None and event.get("status") != "cancelled":
                private = (event.get("extendedProperties") or {}).get("private") or {}
                if private.get(HOLD_MARKER) != hold_id:
                    # The id now belongs to something that is not this hold. Leave it alone.
                    await self._settle(row, reason="not_this_hold")
                    return public_hold(await self._row(user_id, hold_id=hold_id))
                await self.calendar._request(
                    user_id=user_id,
                    method="DELETE",
                    path=self._path(row["calendar_id"], row["provider_event_id"]),
                    access="manage",
                    params={"sendUpdates": "none"},
                    expected_binding=binding,
                )
        except GoogleConnectionError as exc:
            if exc.reason_code != "calendar_not_found":
                grant_gone = exc.reason_code in {
                    "calendar_not_connected",
                    "calendar_reauthorization_required",
                    "calendar_permission_required",
                }
                await self._move(
                    user_id,
                    hold_id,
                    to="uncertain" if grant_gone else "releasing",
                    reason="grant_unavailable" if grant_gone else (exc.reason_code or reason),
                    allowed=("releasing",),
                )
                return public_hold(await self._row(user_id, hold_id=hold_id))
        await self._settle(row, reason=reason)
        return public_hold(await self._row(user_id, hold_id=hold_id))

    async def _settle(self, row: dict[str, Any], *, reason: str) -> None:
        target = _FINAL.get(reason, "released")
        await self._move(
            row["user_id"], row["hold_id"], to=target, reason=reason, allowed=("releasing",)
        )

    # -- reading, confirmation and expiry -------------------------------------------

    async def active(self, user_id: str) -> list[dict[str, Any]]:
        result = await self._sql(
            "SELECT * FROM calendar_holds WHERE user_id = :user_id AND account_id = :account "
            "AND state = ANY(CAST(:open AS TEXT[])) ORDER BY start_at",
            {"user_id": user_id, "account": self._account, "open": list(_OPEN)},
        )
        return [dict(row) for row in result.data]

    async def reconcile(
        self, *, user_id: str, binding: tuple[str, ...] | None = None
    ) -> list[dict[str, Any]]:
        """Bring every open hold up to date, then return the owner's open holds.

        Expired holds are removed; unfinished creates are read back; a hold is released
        once the organizer's own invitation for exactly this time is accepted, or the
        organizer cancelled the invitation it was held for.
        """
        now = self.clock()
        for row in await self.active(user_id):
            state = row["state"]
            if state in ("creating", "uncertain") and _when(row["expires_at"]) > now:
                await self._reconcile_one(row, binding=binding)
                continue
            if _when(row["expires_at"]) <= now and state != "releasing":
                await self.release(
                    user_id=user_id, hold_id=row["hold_id"], reason="expired", binding=binding
                )
                continue
            if state == "releasing":
                await self.release(
                    user_id=user_id, hold_id=row["hold_id"], reason="withdrawn", binding=binding
                )
                continue
            if state == "active":
                await self._check_organizer(row, binding=binding)
        return [public_hold(row) for row in await self.active(user_id)]

    async def _check_organizer(
        self, row: dict[str, Any], *, binding: tuple[str, ...] | None
    ) -> None:
        user_id = row["user_id"]
        try:
            original = await self.calendar._request(
                user_id=user_id,
                method="GET",
                path=self._path(row["source_calendar_id"], row["source_event_id"]),
                access="manage",
                expected_binding=binding,
            )
            if original.get("status") == "cancelled":
                await self.release(
                    user_id=user_id,
                    hold_id=row["hold_id"],
                    reason="organizer_cancelled",
                    binding=binding,
                )
                return
        except GoogleConnectionError as exc:
            if exc.reason_code == "calendar_not_found":
                await self.release(
                    user_id=user_id,
                    hold_id=row["hold_id"],
                    reason="organizer_cancelled",
                    binding=binding,
                )
            return
        try:
            page = await self.calendar.list_events(
                user_id=user_id,
                start_at=_iso(_when(row["start_at"])),
                end_at=_iso(_when(row["end_at"])),
                calendar_id=row["calendar_id"],
                max_results=50,
                expected_binding=binding,
            )
        except GoogleConnectionError:
            return
        for event in page.get("events") or []:
            if self._confirms(event, row):
                await self.release(
                    user_id=user_id,
                    hold_id=row["hold_id"],
                    reason="confirmed",
                    confirmed_event_id=str(event["id"]),
                    binding=binding,
                )
                return

    @staticmethod
    def _confirms(event: dict[str, Any], row: dict[str, Any]) -> bool:
        """The organizer's own event, at exactly the held time, accepted by the owner."""
        try:
            organizer = str((event.get("organizer") or {}).get("email") or "")
            own = next((a for a in event.get("attendees") or [] if a.get("self")), None)
            return (
                event.get("id") != row["provider_event_id"]
                and event.get("status") != "cancelled"
                and bool(organizer)
                and organizer_digest(organizer) == row["organizer_hash"]
                and own is not None
                and own.get("response_status") == "accepted"
                and at_held_time(event, _when(row["start_at"]), _when(row["end_at"]))
            )
        except (TypeError, ValueError):
            return False


async def drain_due_holds(
    *,
    db: Any,
    service_for: Callable[[str, str], Awaitable[Any] | Any],
    clock: Callable[[], datetime] = lambda: datetime.now(UTC),
    limit: int = 25,
) -> dict[str, int]:
    """Scheduler entry: settle holds past their expiry and finish interrupted releases.

    Each owner and account is handled with its own Calendar connection. One failure
    never stops the rest.
    """
    now = clock()
    result = await asyncio.to_thread(
        db.execute_raw,
        "SELECT DISTINCT user_id, account_id FROM calendar_holds WHERE "
        "(state IN ('active','creating','uncertain') AND expires_at <= :now) OR state = 'releasing' "
        "LIMIT :limit",
        {"now": now, "limit": limit},
    )
    counts = {"owners": 0, "failed": 0}
    for row in result.data:
        counts["owners"] += 1
        try:
            calendar = service_for(row["user_id"], row["account_id"])
            if asyncio.iscoroutine(calendar):
                calendar = await calendar
            await CalendarHoldService(calendar=calendar, db=db, clock=clock).reconcile(
                user_id=row["user_id"]
            )
        except Exception:  # noqa: BLE001 - isolate owners; the row stays for the next run
            counts["failed"] += 1
            logger.warning("calendar.holds.drain_owner_failed")
    return counts
