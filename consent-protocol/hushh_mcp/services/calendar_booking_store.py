"""Sealed, owner-scoped Calendar records. Serialize competing mutations in Postgres."""

from __future__ import annotations

import json
import re
import secrets
from contextlib import asynccontextmanager

from hushh_mcp.services.calendar_schedule_service import CalendarScheduleService as Seal
from hushh_mcp.services.google_connection_contract import GoogleConnectionError


def refusal(
    code="booking_conflict", message="That option changed. Refresh and choose again.", status=409
):
    return GoogleConnectionError(message, status_code=status, reason_code=code)


def identifier():
    return secrets.token_urlsafe(24)


SHORT_CODE = re.compile(r"^[A-Za-z0-9_-]{10}$")


def short_code():
    """A new link's id and its public /b/<code>: 10 URL-safe characters, 56 random bits.

    Short enough to read aloud and to paste in chat. Like the full capability it is a bearer secret, so it is
    never enumerable (the public routes are rate limited) and it is only ever generated here.
    """
    return secrets.token_urlsafe(7)


def capability(owner: str, link: str, booking: str | None = None):
    return Seal._seal(
        {"owner": owner, "link": link, "booking": booking, "expires": 253402300799},
        "calendar-booker-v1",
    )


def open_capability(token: str):
    import base64

    try:
        if (
            base64.urlsafe_b64encode(base64.urlsafe_b64decode(token + "=" * (-len(token) % 4)))
            .decode()
            .rstrip("=")
            != token
        ):
            raise ValueError()
    except ValueError:
        raise refusal(status=410) from None
    return Seal._open(token, "calendar-booker-v1", max_length=2048)


class Records:
    def __init__(self, conn, owner):
        self.conn = conn
        self.owner = owner

    def purpose(self, kind, key):
        return json.dumps(["calendar-links-v1", self.owner, kind, key])

    async def list(self, kind, key=None):
        rows = await self.conn.fetch(
            """SELECT record_id, sealed FROM calendar_booking_records
            WHERE user_id=$1 AND kind=$2 AND ($3::text IS NULL OR record_id=$3)
            AND (retire_at IS NULL OR retire_at>clock_timestamp())""",
            self.owner,
            kind,
            key,
        )
        return [
            Seal._open(row["sealed"], self.purpose(kind, row["record_id"]), max_length=262144)[
                "value"
            ]
            for row in rows
        ]

    async def get(self, kind, key):
        if not key:
            raise refusal()
        values = await self.list(kind, key)
        if not values:
            raise refusal(
                "booking_unavailable", "This booking or link is no longer available.", 410
            )
        return values[0]

    async def put(self, kind, value, until=None):
        key = value["id"]
        body = Seal._seal({"expires": 253402300799, "value": value}, self.purpose(kind, key))
        if len(body) > 262144:
            raise refusal("booking_too_large", "Shorten the booking details.", 422)
        await self.conn.execute(
            """INSERT INTO calendar_booking_records(user_id,kind,record_id,sealed,retire_at)
        VALUES($1,$2,$3,$4,$5) ON CONFLICT(user_id,kind,record_id)
        DO UPDATE SET sealed=EXCLUDED.sealed,retire_at=EXCLUDED.retire_at""",
            self.owner,
            kind,
            key,
            body,
            until,
        )

    async def remove(self, kind, key):
        await self.conn.execute(
            "DELETE FROM calendar_booking_records WHERE user_id=$1 AND kind=$2 AND record_id=$3",
            self.owner,
            kind,
            key,
        )


class BookingStore:
    def __init__(self, pool=None):
        self.pool = pool

    async def link_owner(self, code: str) -> str | None:
        """The one owner whose booking link has this id, or None. Ambiguity is refused, never guessed."""
        from db.connection import get_pool

        if not SHORT_CODE.fullmatch(code):
            return None
        pool = self.pool or await get_pool()
        rows = await pool.fetch(
            """SELECT user_id FROM calendar_booking_records
            WHERE kind='link' AND record_id=$1 AND (retire_at IS NULL OR retire_at>clock_timestamp())
            LIMIT 2""",
            code,
        )
        return rows[0]["user_id"] if len(rows) == 1 else None

    @asynccontextmanager
    async def session(self, owner: str, *, write=False):
        from db.connection import get_pool

        if not owner:
            raise refusal(status=403)
        pool = self.pool or await get_pool()
        async with pool.acquire() as conn, conn.transaction():
            if write:
                await conn.execute("SELECT pg_advisory_xact_lock(hashtextextended($1,492))", owner)
                await conn.execute(
                    "DELETE FROM calendar_booking_records WHERE user_id=$1 AND retire_at<=clock_timestamp()",
                    owner,
                )
            yield Records(conn, owner)


async def saved_schedule(user_id: str):
    """Legacy offline ports and private pods do not own the public booking store."""
    from hushh_mcp.runtime_settings import pod_mode
    from hushh_mcp.services.calendar_availability_rules import AvailabilitySchedule

    if pod_mode():
        return None
    async with BookingStore().session(user_id) as db:
        values = await db.list("schedule", "default")
        return AvailabilitySchedule.model_validate(values[0]) if values else None


async def internal_schedule(calendar, user_id):
    """The owner's own working hours, or None to fall back to weekday 09:00 to 17:00.

    Earlier builds stored wide every-day guest hours for owners who chose none. Those are
    never the owner's working hours, so this reader treats them as no choice at all, which
    keeps Insights focus time and suggested openings off weekends and late evenings.
    """
    schedule = await _stored_default_schedule(calendar, user_id)
    return None if schedule is not None and schedule.is_retired_booking_default() else schedule


async def _stored_default_schedule(calendar, user_id):
    from hushh_mcp.services.google_calendar_connection_view import CalendarAccountConnectionView
    from hushh_mcp.services.google_connection_service import GoogleConnectionService
    from hushh_mcp.services.pod_google_connections import PodGoogleConnections

    connections = getattr(calendar, "connections", None)
    if isinstance(connections, PodGoogleConnections) and connections._hosted_ace_brokered():
        import asyncio

        from hushh_mcp.services.calendar_availability_rules import AvailabilitySchedule
        from hushh_mcp.services.pod_hub_client import PodHubClient

        response = await asyncio.to_thread(
            PodHubClient().post,
            "/api/one/google/pod-access-token",
            json={
                "action": "calendar_review",
                "service": "calendar",
                "calendar_review": {"action": "default_hours"},
            },
        )
        if response.status_code != 200:
            raise refusal("coverage_incomplete", "Working hours could not be verified.", 503)
        value = response.json()["data"]
        return AvailabilitySchedule.model_validate(value) if value else None
    if isinstance(connections, (GoogleConnectionService, CalendarAccountConnectionView)):
        return await saved_schedule(user_id)
    return None
