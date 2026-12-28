"""Owner-bound Google adapter for public Calendar links."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import time
from contextvars import ContextVar
from datetime import UTC, datetime, timedelta
from urllib.parse import quote

from hushh_mcp.services import calendar_guest_notice as guest_notice
from hushh_mcp.services.calendar_account_board_service import account_schedule
from hushh_mcp.services.calendar_booking_store import refusal
from hushh_mcp.services.google_calendar_account_status import (
    MAX_CALENDAR_ACCOUNTS,
    calendar_account_capacity,
)
from hushh_mcp.services.google_calendar_booking import _same_booking, execute_create
from hushh_mcp.services.google_calendar_service import _event_meeting
from hushh_mcp.services.google_connection_service import get_google_connection_service

# One request admits an owner once. Every later check in the same request reuses that answer for a
# moment instead of repeating the account and placement reads before each Google step.
_ADMISSION_REUSE_SECONDS = 3.0
_admitted: ContextVar[tuple[str, float] | None] = ContextVar("calendar_link_admitted", default=None)


def incomplete():
    return refusal(
        "coverage_incomplete", "Availability could not be verified. Try again later.", 503
    )


def no_eligible_account():
    return refusal(
        "calendar_no_eligible_account",
        "No eligible Calendar account is available for booking links.",
    )


def scheduling_permission_required():
    return refusal(
        "calendar_permission_required",
        "Allow scheduling on a Google Calendar account to create a booking link.",
        403,
    )


def resolve(event, accounts):
    if len(accounts) > MAX_CALENDAR_ACCOUNTS:
        raise incomplete()
    if not accounts:
        raise no_eligible_account()
    writable = [key for key, value in accounts.items() if value["access_level"] == "manage"]
    if not writable:
        raise scheduling_permission_required()
    destination = event.destination_account_id or (
        "default" if "default" in writable else writable[0]
    )
    selected = event.conflict_account_ids or list(accounts)
    if destination not in writable:
        raise refusal(
            "calendar_destination_unavailable", "The selected Calendar account is unavailable."
        )
    if destination not in selected or not set(selected) <= accounts.keys():
        raise incomplete()
    if event.is_active and any(not accounts[key].get("calendar_list_access") for key in selected):
        raise refusal(
            "calendar_booking_coverage_required",
            "Booking links need availability access to every selected conflict calendar.",
            403,
        )
    return event.model_copy(
        update={"destination_account_id": destination, "conflict_account_ids": selected}
    )


def provider_id(link_id, start, email):
    payload = json.dumps([link_id, start.astimezone(UTC).isoformat(), email.strip().casefold()])
    return (
        base64.b32hexencode(hashlib.sha256(payload.encode()).digest()).decode().lower().rstrip("=")
    )


class GoogleLinkProvider:
    def schedule(self, account_id):
        return account_schedule(account_id)

    async def admit(self, owner):
        from hushh_mcp.services.owner_placement_guard import admit_hub_content

        recent = _admitted.get()
        if (
            recent
            and recent[0] == owner
            and time.monotonic() - recent[1] < _ADMISSION_REUSE_SECONDS
        ):
            return
        await admit_hub_content(owner, "calendar_booking_links")
        _admitted.set((owner, time.monotonic()))

    async def inventory(self, owner):
        await self.admit(owner)
        service = get_google_connection_service()
        status = await service.calendar_accounts_status(user_id=owner, include_pictures=False)
        rows = status["accounts"]
        if len(rows) > calendar_account_capacity(status) or status.get("over_limit"):
            raise refusal(
                "account_cap_exceeded",
                "Disconnect extra Calendar accounts before sharing availability.",
            )
        if status.get("complete") is False or len({a["account_id"] for a in rows}) != len(rows):
            raise incomplete()
        accounts = {}
        for row in rows:
            if not row["connected"] and row["status"] != "connected":
                continue
            if (
                not row["connected"]
                or row["status"] != "connected"
                or not row.get("grant_generation")
                or row.get("access_level") not in ("read", "manage")
            ):
                raise incomplete()
            accounts[row["account_id"]] = row
        return accounts

    async def verify(self, owner, link):
        accounts = await self.inventory(owner)
        if (
            not 1 <= len(link["grants"]) <= MAX_CALENDAR_ACCOUNTS
            or set(link["grants"]) != set(link["event"]["conflict_account_ids"])
            or link["event"]["destination_account_id"] not in link["grants"]
        ):
            raise incomplete()
        if any(
            accounts.get(key, {}).get("grant_generation") != generation
            for key, generation in link["grants"].items()
        ):
            raise incomplete()
        if accounts[link["event"]["destination_account_id"]]["access_level"] != "manage":
            raise incomplete()

    async def check_booking_access(self, owner, event, grants):
        """Prove the guest read path and the write-scoped destination without creating an event."""
        destination = self.schedule(event["destination_account_id"])
        binding = await destination._read_binding(owner)
        now = datetime.now(UTC)
        # The destination's write-scoped metadata read and the guest read path are independent proofs, so they
        # run together. Both are still joined, and the first failure in the original order is the one raised.
        outcomes = await asyncio.gather(
            destination.calendar.calendar_metadata(user_id=owner, binding=binding),
            self.busy(owner, {"event": event, "grants": grants}, now, now + timedelta(minutes=1)),
            return_exceptions=True,
        )
        for outcome in outcomes:
            if isinstance(outcome, BaseException):
                raise outcome

    async def busy(self, owner, link, start, end):
        # The grants are proved after the reads, against the same link record. A change before or
        # during the reads fails that proof, so no availability is returned under a stale grant, and
        # the second inventory read that used to run first is not needed.
        async def read(key):
            schedule = self.schedule(key)
            binding = await schedule._read_binding(owner)
            calendars, _ = schedule._availability_selection(
                await schedule._included_calendars(owner, binding=binding)
            )
            return await schedule._busy_intervals(
                user_id=owner,
                start=start,
                end=end,
                calendar_ids=schedule.opening_calendar_ids(calendars),
                binding=binding,
            )

        windows = await asyncio.gather(*(read(key) for key in link["grants"]))
        await self.verify(owner, link)
        return [interval for group in windows for interval in group]

    @staticmethod
    def _event_plan(link, record, key):
        event = link["event"]
        location = event["location_config"]
        return {
            "booking_source": "booking_link",
            "account_id": event["destination_account_id"],
            "title": event["title"],
            "time_zone": record["time_zone"],
            "start_at": record["start_at"],
            "end_at": record["end_at"],
            "description": event["description"],
            "attendees": [record["guest"]["guest_email"]],
            "send_updates": True,
            "location": location["value"] if location["kind"] != "google_meet" else "",
            "meeting_type": location["kind"],
            "conference_request_id": key,
        }

    @staticmethod
    def _meet(event):
        meeting = _event_meeting(
            {"conferenceData": event.get("conferenceData"), "hangoutLink": event.get("hangoutLink")}
        )
        return meeting[0] if meeting and meeting[1] == "Google Meet" else None

    async def find_created(self, owner, record, key):
        link = record["snapshot"]
        await self.verify(owner, link)
        destination = link["event"]["destination_account_id"]
        schedule = self.schedule(destination)
        binding = await schedule._read_binding(owner)
        event = await schedule.calendar._request(
            user_id=owner,
            path="/calendars/primary/events/" + quote(key, safe=""),
            method="GET",
            access="manage",
            expected_binding=binding,
        )
        await self.verify(owner, link)
        if event.get("id") != key or not _same_booking(event, self._event_plan(link, record, key)):
            return None
        return self._event_result(event)

    async def recover_create(self, owner, record):
        result = await self.find_created(
            owner, record, self._create_key(record["snapshot"], record)
        )
        if result is None:
            raise incomplete()
        return result

    async def recover_move(self, owner, record, provider_event_id: str):
        return await self.find_created(owner, record, provider_event_id)

    async def meet(self, owner, record):
        result = await self.find_created(owner, record, record["provider"]["id"])
        return result["meet"] if result else None

    @staticmethod
    def _create_key(link, record):
        return provider_id(
            link["id"], datetime.fromisoformat(record["start_at"]), record["guest"]["guest_email"]
        )

    def _event_result(self, event):
        return {
            "id": event["id"],
            "etag": event.get("etag"),
            "meet": self._meet(event),
            "html": event.get("htmlLink"),
        }

    async def write(self, owner, link, record, operation, *, before_write=None):
        event = link["event"]
        destination = event["destination_account_id"]
        schedule = self.schedule(destination)
        calendar = schedule.calendar
        binding = await schedule._read_binding(owner)

        async def guard():
            await self.verify(owner, link)
            await calendar._check_read_binding(owner, binding)
            if operation != "cancel":
                now = datetime.now(UTC)
                if (
                    record.get("status") in {"held", "creating"}
                    and not event["requires_owner_confirmation"]
                    and datetime.fromisoformat(record["until"]) <= now
                ):
                    raise refusal()
                if event.get("expires_at") and datetime.fromisoformat(event["expires_at"]) <= now:
                    raise refusal()
            if before_write:
                await before_write()

        if operation != "create":
            await guard()
        if operation == "create":
            # The create call runs this same guard immediately before it is sent, with a fresher
            # answer than one taken before the token and conference setup.
            key = provider_id(
                link["id"],
                datetime.fromisoformat(record["start_at"]),
                record["guest"]["guest_email"],
            )
            result = await execute_create(
                calendar,
                user_id=owner,
                proposal_id=record["id"],
                plan=self._event_plan(link, record, key),
                binding=binding,
                before_write=guard,
                link_booking_id=key,
            )
        else:
            key = record["provider"]["id"]
            options = {
                "user_id": owner,
                "path": "/calendars/primary/events/" + quote(key, safe=""),
                "access": "manage",
                "expected_binding": binding,
            }
            current = await calendar._request(**options, method="GET")
            if (
                not record["provider"].get("etag")
                or current.get("etag") != record["provider"]["etag"]
                or current.get("status") != "confirmed"
            ):
                raise refusal()
            change = {
                "headers": {"If-Match": current["etag"]},
                "params": {"sendUpdates": "all"},
                "before_write": guard,
            }
            if operation == "cancel":
                await calendar._request(**options, **change, method="DELETE")
                return {}
            moved = guest_notice.only_changes(
                {
                    "start": {"dateTime": record["start_at"], "timeZone": record["time_zone"]},
                    "end": {"dateTime": record["end_at"], "timeZone": record["time_zone"]},
                },
                current,
            )
            # A move to the time it already has would only email the guest about nothing.
            result = (
                await calendar._request(**options, **change, method="PATCH", payload=moved)
                if moved
                else current
            )
        if result.get("id") != key or result.get("status") != "confirmed":
            raise incomplete()
        return self._event_result(result)
