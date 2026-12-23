"""Email addresses the owner has already used with someone, from their own accounts.

Past Calendar events, Gmail and Google Contacts are read only for a name the owner said and
connections did not settle, each through its own connector's existing owner check. Nothing
here asks to connect an account or shows a card: a source that is not connected is simply
not used.

An address found here is a suggestion. It becomes a recipient only after the owner takes it
in a later message (``guest_review`` for Calendar, ``email_recipient_offer`` for Email), so
which model is answering cannot change who is invited or emailed.

Until then the saved chat holds only a reference to it (``sealed_rows``). The address stays in
this process for minutes, as a chosen Google contact already does. When it is gone, the
person is simply looked up and asked about again.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
from collections.abc import Iterable
from datetime import UTC, datetime, timedelta
from typing import Any

from hushh_mcp.one_adk.email_draft_recipients import _holds_address, _usable_address
from hushh_mcp.one_adk.request_secrets import resolve_request_secret, store_request_secret
from hushh_mcp.services.spoken_name_resolver import normalize_spoken_name

logger = logging.getLogger(__name__)

PAST_MEETING = "past_meeting"
PAST_EMAIL = "past_email"
CONTACTS = "google_contacts"
# An address One read earlier in this chat and tried to use before the owner took it.
EARLIER_READ = "earlier_read"
HISTORY_SOURCES = (PAST_MEETING, PAST_EMAIL, CONTACTS, EARLIER_READ)
# How an owner names the source a suggestion came from: "use the past meeting one".
_SPOKEN_SOURCES = {
    PAST_MEETING: {"meeting", "meetings", "calendar", "event", "invite"},
    CONTACTS: {"contact", "contacts"},
    PAST_EMAIL: {"mail", "email", "emails", "gmail", "thread"},
}

MAX_NAMES = 5
MAX_ADDRESSES = 4
_LOOK_BACK = timedelta(days=180)
_EVENTS = 100
_MESSAGES = 10
_TIMEOUT_SECONDS = 4
_REF = "address_ref"


def _fits(name: str, shown: str, address: str) -> bool:
    """Whole words only: "Ian" is not Brian, and a domain is never part of a name."""
    from hushh_mcp.one_adk.person_lookup import is_same_name

    if shown and not _holds_address(shown):
        return is_same_name(name, shown)
    # Many invitations carry no name, so the mailbox name is the only one there is.
    username = " ".join(re.findall(r"[^\W\d_]+", address.rpartition("@")[0]))
    words = username.casefold().split()
    return bool(words) and all(word in words for word in normalize_spoken_name(name).split())


def from_named_source(rows: list[dict[str, Any]], text: str) -> list[dict[str, Any]]:
    """The suggestions from the one source these words name. "Past meeting email" is a meeting."""
    said = set(normalize_spoken_name(text).split())
    source = next((kind for kind, spoken in _SPOKEN_SOURCES.items() if spoken & said), None)
    return [row for row in rows if row.get("source") == source] if source else []


def _row(name: str, shown: str, address: Any, source: str) -> dict[str, str] | None:
    usable = _usable_address(address)
    if usable is None or not _fits(name, shown.strip(), usable):
        return None
    label = shown.strip() if shown.strip() and not _holds_address(shown) else name
    return {"name": label, "email": usable, "source": source}


async def _meetings(context: Any, owner: str, names: list[str]) -> dict[str, list[dict[str, str]]]:
    from hushh_mcp.agents.calendar.tools import get_google_calendar_service
    from hushh_mcp.one_adk.pod_connector_tools import (
        calendar_reads_via_door,
        calendar_turn_refusal,
    )

    if calendar_reads_via_door() or await calendar_turn_refusal(context) is not None:
        return {}
    service, now = get_google_calendar_service(), datetime.now(UTC)

    async def one(name: str) -> list[dict[str, str]]:
        page = await service.list_events(
            user_id=owner,
            start_at=(now - _LOOK_BACK).isoformat(),
            end_at=now.isoformat(),
            max_results=_EVENTS,
            query=name,
        )
        people = [
            person
            for event in reversed(page["events"])  # Newest first.
            for person in [*(event.get("attendees") or ()), event.get("organizer")]
            if isinstance(person, dict) and not (person.get("self") or person.get("resource"))
        ]
        rows = (
            _row(
                name,
                str(person.get("display_name") or person.get("displayName") or ""),
                person.get("email"),
                PAST_MEETING,
            )
            for person in people
        )
        return [row for row in rows if row]

    return await _each(names, one)


async def _mail(context: Any, owner: str, names: list[str]) -> dict[str, list[dict[str, str]]]:
    from hushh_mcp.agents.email import chat_tools

    admitted = await chat_tools._admitted_owner(context)
    if admitted is None or admitted[0] != owner:
        return {}
    await chat_tools._ensure_pod_mail_credentials_loaded()

    async def one(name: str) -> list[dict[str, str]]:
        # The name goes into a Gmail query, so only its words do.
        words = normalize_spoken_name(name)
        reader = chat_tools.GmailMetadataReader(
            gmail=chat_tools.get_gmail_receipts_service(),
            user_id=owner,
            require_access=chat_tools._make_require_access(context, owner),
        )
        found = await reader.search_hybrid(
            intent="",
            queries=(f'from:"{words}"', f'in:sent to:"{words}"'),
            mailbox="anywhere",
            limit=_MESSAGES,
            read_top_bodies=0,
            max_candidates=_MESSAGES,
            pure_recency=True,
        )
        rows = []
        for item in found.get("untrusted_external_content") or ():
            rows.append(
                _row(name, str(item.get("sender") or ""), item.get("sender_email"), PAST_EMAIL)
            )
            # A sent message is labelled with its first recipient: a name, or a bare address.
            first = str(item.get("recipient") or "").split(" ")[0]
            rows.append(_row(name, "", first, PAST_EMAIL))
        return [row for row in rows if row]

    return await _each(names, one)


async def _contacts(context: Any, owner: str, names: list[str]) -> dict[str, list[dict[str, str]]]:
    from hushh_mcp.one_adk.pod_connector_tools import pod_tool_owner

    if await pod_tool_owner(context, "contacts") != owner:
        return {}
    from hushh_mcp.pod_connectors import google_people

    async def one(name: str) -> list[dict[str, str]]:
        people = await google_people.search_contacts(name, limit=5, emails_only=True)
        rows = (
            _row(name, str(person.get("name") or ""), email, CONTACTS)
            for person in people
            for email in person.get("emails") or ()
        )
        return [row for row in rows if row]

    return await _each(names, one)


async def _each(names: list[str], one: Any) -> dict[str, list[dict[str, str]]]:
    found = await asyncio.gather(*(one(name) for name in names))
    return dict(zip(names, found, strict=True))


def contacts_grant() -> tuple[str, ...]:
    """The Google Contacts grant in force now, or nothing."""
    try:
        from hushh_mcp.pod_connectors import google_people

        return tuple(google_people.contacts_grant_binding())
    except Exception:  # noqa: BLE001 - no readable grant means there is none to use
        return ()


def sealed_rows(rows: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
    """The rows as they may be saved with the chat: a reference in place of each address."""
    sealed = []
    for row in rows:
        grant = contacts_grant() if row.get("source") == CONTACTS else ()
        kept = {key: value for key, value in row.items() if key != "email"}
        kept[_REF] = store_request_secret(json.dumps([row["email"], grant]))
        sealed.append(kept)
    return sealed


def opened_rows(rows: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
    """The rows with their addresses, without any this process no longer holds.

    A Google Contacts address opens only while the grant it was read under is in force.
    """
    opened = []
    for row in rows:
        held = resolve_request_secret(row[_REF]) if row.get(_REF) else ""
        if not held:
            continue
        address, grant = json.loads(held)
        if row.get("source") == CONTACTS and (not grant or tuple(grant) != contacts_grant()):
            continue
        opened.append({**{k: v for k, v in row.items() if k != _REF}, "email": address})
    return opened


def shown_rows(rows: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
    """The rows as One may read them. A Google contact's address is only ever hinted at."""
    from hushh_mcp.one_adk.contacts_tool import mailbox_hint

    return [
        {**{k: v for k, v in row.items() if k != "email"}, "mailbox_hint": mailbox_hint(address)}
        if row.get("source") == CONTACTS and (address := row.get("email"))
        else dict(row)
        for row in rows
    ]


def _once(rows: Iterable[dict[str, str]]) -> list[dict[str, str]]:
    """One row per mailbox, from the first source that has it."""
    kept: dict[str, dict[str, str]] = {}
    for row in rows:
        kept.setdefault(row["email"].casefold(), row)
    return list(kept.values())[:MAX_ADDRESSES]


async def past_addresses(
    context: Any, owner: str, names: list[str]
) -> dict[str, list[dict[str, str]]]:
    """Every address the owner's own accounts hold for each name, newest first.

    Sources are read together and a slow or failed one is left out. That is never reported
    as "no address", because this list only ever adds suggestions.
    """
    wanted = [name for name in dict.fromkeys(names) if len(normalize_spoken_name(name)) >= 2]
    wanted = wanted[:MAX_NAMES]
    if context is None or not owner or not wanted:
        return {}

    async def read(source: str, reader: Any) -> dict[str, list[dict[str, str]]]:
        try:
            async with asyncio.timeout(_TIMEOUT_SECONDS):
                found: dict[str, list[dict[str, str]]] = await reader(context, owner, wanted)
                return found
        except Exception as exc:  # noqa: BLE001 - a suggestion source must never fail the turn
            logger.info(
                "one.person_history source=%s outcome=unavailable error=%s",
                source,
                type(exc).__name__,
            )
            return {}

    found = await asyncio.gather(
        read(PAST_MEETING, _meetings), read(PAST_EMAIL, _mail), read(CONTACTS, _contacts)
    )
    return {
        name: rows
        for name in wanted
        if (rows := _once(row for source in found for row in source.get(name, ())))
    }


__all__ = [
    "CONTACTS",
    "EARLIER_READ",
    "HISTORY_SOURCES",
    "PAST_EMAIL",
    "PAST_MEETING",
    "contacts_grant",
    "from_named_source",
    "opened_rows",
    "past_addresses",
    "sealed_rows",
    "shown_rows",
]
