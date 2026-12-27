"""Visible HUSSH profiles for an owner's verified Calendar accounts and event people."""

from __future__ import annotations

import asyncio
from collections import Counter
from collections.abc import Sequence
from typing import Any, Protocol
from urllib.parse import urlsplit

from hushh_mcp.services.directory_identity_service import verified_directory_emails
from hushh_mcp.services.one_location_agent_service import OneLocationAgentService

MAX_PORTRAIT_EMAILS = 100


class InvitationReader(Protocol):
    async def invitations(self, *, user_id: str, **window: Any) -> dict[str, Any]: ...


class InvitationWindow(Protocol):
    def model_dump(self, *, exclude: set[str], exclude_none: bool) -> dict[str, Any]: ...


def _portrait_emails(events: object, account_emails: Sequence[str] = ()) -> list[str]:
    emails: set[str] = set()

    def add(email: object) -> None:
        if not isinstance(email, str):
            return
        normalized = email.strip().lower()
        if (
            3 <= len(normalized) <= 320
            and normalized.count("@") == 1
            and not any(char.isspace() for char in normalized)
        ):
            emails.add(normalized)

    # Reserve space for verified account identities even on a busy or empty day.
    for email in account_emails[:MAX_PORTRAIT_EMAILS]:
        add(email)
    if not isinstance(events, list) or len(emails) >= MAX_PORTRAIT_EMAILS:
        return sorted(emails)
    for event in events:
        if not isinstance(event, dict):
            continue
        attendees = event.get("attendees")
        people = [event.get("organizer"), *(attendees if isinstance(attendees, list) else [])]
        for person in people:
            if not isinstance(person, dict):
                continue
            add(person.get("email"))
            if len(emails) >= MAX_PORTRAIT_EMAILS:
                return sorted(emails)
    return sorted(emails)


def _portrait_url(value: object) -> str | None:
    if not isinstance(value, str) or not value.startswith("https://"):
        return None
    try:
        url = urlsplit(value)
        if (
            url.hostname
            and url.username is None
            and url.password is None
            and not any(c.isspace() for c in value)
        ):
            return value
    except ValueError:
        pass
    return None


def _profile(row: dict[str, Any]) -> dict[str, str | None] | None:
    """The same name and photo Connect shows; either may be absent, never both."""
    name = row.get("displayName")
    display_name = name.strip() if isinstance(name, str) else ""
    photo_url = _portrait_url(row.get("photoUrl"))
    if not display_name and not photo_url:
        return None
    return {
        "userId": str(row["userId"]),
        "displayName": display_name or None,
        "photoUrl": photo_url,
    }


def _visible_portraits(owner_user_id: str, emails: list[str]) -> dict[str, dict[str, str | None]]:
    page = OneLocationAgentService().search_directory_candidates(
        owner_user_id=owner_user_id,
        verified_email_lookup=emails,
        limit=MAX_PORTRAIT_EMAILS,
    )
    if page.get("hasMore"):
        # A partial page cannot prove an address has only one visible owner.
        return {}
    rows = page.get("items") or []
    current_emails = verified_directory_emails(
        [str(row.get("userId")) for row in rows if isinstance(row, dict) and row.get("userId")]
    )
    counts = Counter(
        str(row.get("email") or "").strip().lower() for row in rows if isinstance(row, dict)
    )
    allowed = set(emails)
    return {
        email: profile
        for row in rows
        if isinstance(row, dict)
        if (email := str(row.get("email") or "").strip().lower()) in allowed
        and counts[email] == 1
        and row.get("userId")
        and current_emails.get(str(row["userId"])) == email
        and (profile := _profile(row))
    }


async def calendar_directory_portraits(
    *, owner_user_id: str, events: object, account_emails: Sequence[str] = ()
) -> dict[str, dict[str, str | None]]:
    """Enrich an owner read without letting a profile lookup block Calendar."""
    emails = _portrait_emails(events, account_emails)
    if not owner_user_id or not emails:
        return {}
    try:
        return await asyncio.wait_for(
            asyncio.to_thread(_visible_portraits, owner_user_id, emails), timeout=4.0
        )
    except Exception:
        return {}


def _connection_portraits(owner_user_id: str) -> dict[str, dict[str, str | None]]:
    """The owner's Hussh connections, keyed by the address each one signs in with today."""
    from hushh_mcp.services.connections_service import ConnectionsService

    rows = ConnectionsService().list_connections(owner_user_id)[:MAX_PORTRAIT_EMAILS]
    # The list can hold an address that has since changed, so each one is read again.
    current = verified_directory_emails([str(row["userId"]) for row in rows if row.get("userId")])
    counts = Counter(current.values())
    return {
        email: profile
        for row in rows
        if (email := current.get(str(row.get("userId") or "")))
        and counts[email] == 1
        and (profile := _profile(row))
    }


async def calendar_connection_portraits(owner_user_id: str) -> dict[str, dict[str, str | None]]:
    """For a private agent: no calendar address is sent here, the browser does the matching."""
    if not owner_user_id:
        return {}
    try:
        return await asyncio.wait_for(
            asyncio.to_thread(_connection_portraits, owner_user_id), timeout=4.0
        )
    except Exception:
        return {}


async def invitation_response_with_portraits(
    owner_user_id: str, schedule: InvitationReader, window: InvitationWindow
) -> dict[str, Any]:
    """Add owner-scoped portrait projection without changing the agent read."""
    result = await schedule.invitations(
        user_id=owner_user_id,
        **window.model_dump(
            exclude={"account_id", "review_card", "review_chat"}, exclude_none=True
        ),
    )
    if getattr(window, "review_card", None):
        from hushh_mcp.services.calendar_invitation_review import display, people, person_name

        for event in result.get("events") or []:
            host = event.get("organizer") or {}
            event["title"] = display(event.get("title")) or "Invitation"
            event["description"] = display(event.get("description"), 4000, markup=True)
            event["location"] = display(event.get("location"), 500)
            event["attendees"] = people(event)
            event["organizer"] = {"displayName": person_name(host)}
            event["conflicts"] = [
                {
                    "title": display(c.get("title")) or "Busy",
                    "start": c.get("start"),
                    "end": c.get("end"),
                }
                for c in event.get("conflicts") or []
            ]
        return {**result, "people": {}}
    return {
        **result,
        "people": await calendar_directory_portraits(
            owner_user_id=owner_user_id, events=result.get("events")
        ),
    }
