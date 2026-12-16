"""Owner-bound Google adapter for public Calendar links."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
from datetime import UTC, datetime
from urllib.parse import quote

from hushh_mcp.services.calendar_account_board_service import account_schedule
from hushh_mcp.services.calendar_booking_store import refusal
from hushh_mcp.services.google_calendar_account_status import (
    MAX_CALENDAR_ACCOUNTS,
    calendar_account_capacity,
)
from hushh_mcp.services.google_calendar_booking import execute_create
from hushh_mcp.services.google_connection_service import get_google_connection_service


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
    if (
        destination not in writable
        or destination not in selected
        or not set(selected) <= accounts.keys()
    ):
        raise incomplete()
    return event.model_copy(
        update={"destination_account_id": destination, "conflict_account_ids": selected}
    )


def provider_id(link_id, start, email):
    payload = json.dumps([link_id, start.astimezone(UTC).isoformat(), email.strip().casefold()])
    return (
        base64.b32hexencode(hashlib.sha256(payload.encode()).digest()).decode().lower().rstrip("=")
    )


class GoogleLinkProvider:
    async def admit(self, owner):
        from hushh_mcp.services.owner_placement_guard import admit_hub_content

        await admit_hub_content(owner, "calendar_booking_links")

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

    async def busy(self, owner, link, start, end):
        await self.verify(owner, link)

        async def read(key):
            schedule = account_schedule(key)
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

    async def write(self, owner, link, record, operation):
        event = link["event"]
        destination = event["destination_account_id"]
        schedule = account_schedule(destination)
        calendar = schedule.calendar
        binding = await schedule._read_binding(owner)

        async def guard():
            await self.verify(owner, link)
            await calendar._check_read_binding(owner, binding)
            if operation != "cancel":
                now = datetime.now(UTC)
                if (
                    record.get("status") == "held"
                    and datetime.fromisoformat(record["until"]) <= now
                ):
                    raise refusal()
                if event.get("expires_at") and datetime.fromisoformat(event["expires_at"]) <= now:
                    raise refusal()

        await guard()
        if operation == "create":
            guest = record["guest"]
            location = event["location_config"]
            key = provider_id(
                link["id"], datetime.fromisoformat(record["start_at"]), guest["guest_email"]
            )
            plan = {
                "booking_source": "booking_link",
                "account_id": destination,
                "title": event["title"],
                "time_zone": record["time_zone"],
                "start_at": record["start_at"],
                "end_at": record["end_at"],
                "description": event["description"],
                "attendees": [guest["guest_email"]],
                "send_updates": True,
                "location": location["value"] if location["kind"] != "google_meet" else "",
                "meeting_type": location["kind"],
                "conference_request_id": key,
            }
            result = await execute_create(
                calendar,
                user_id=owner,
                proposal_id=record["id"],
                plan=plan,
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
            result = await calendar._request(
                **options,
                **change,
                method="PATCH",
                payload={
                    "start": {"dateTime": record["start_at"], "timeZone": record["time_zone"]},
                    "end": {"dateTime": record["end_at"], "timeZone": record["time_zone"]},
                },
            )
        if result.get("id") != key or result.get("status") != "confirmed":
            raise incomplete()
        return {
            "id": key,
            "etag": result.get("etag"),
            "meet": result.get("hangoutLink"),
            "html": result.get("htmlLink"),
        }
