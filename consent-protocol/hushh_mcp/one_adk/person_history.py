"""Email addresses the owner has already used with someone, from their own accounts.

Past Calendar events, Gmail and Google Contacts are read only for a name the owner said and
connections did not settle, each through its own connector's existing owner check. Nothing
here asks to connect an account or shows a card: a source that is not connected is simply
not used.

An address found here is a suggestion. It becomes a recipient only after the owner takes it
in a later message (``guest_review`` for Calendar, ``email_recipient_offer`` for Email), so
which model is answering cannot change who is invited or emailed.

Until then neither One nor the saved chat holds it. One reads a hint of the mailbox and an
opaque ``address_ref`` (``shown_rows``), the same as for a Google contact, and the chat keeps
only a reference (``sealed_rows``). The address stays in this process for minutes. When it is
gone, the person is simply looked up and asked about again.

Whoever wrote an old invitation or email chose the name on it. Only something shaped like a
name is shown, and once a tool result holds any, the turn is treated as having read outside
text (``after_external_read_tool``). Looking an address up inside a tool changes nothing, so the
owner's own "use that one" still books.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import logging
import re
import secrets
from collections.abc import Callable, Collection, Iterable
from datetime import UTC, datetime, timedelta
from typing import Any
from unicodedata import category

from hushh_mcp.one_adk.email_draft_recipients import _holds_address, _usable_address
from hushh_mcp.one_adk.request_secrets import held_request_secret, store_request_secret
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
_SEALED = "sealed_address"
# Lives as long as this process, like the addresses themselves, so a reference that outlives
# them matches nothing and never says which address it stood for.
_REF_KEY = secrets.token_bytes(32)
ADDRESS_REF_PREFIX = "pa_"
# An owner calls a suggestion from their mail "the email one" or "the old email". "The email" by
# itself is the draft, and picks nothing.
_THE_MAIL_ONE = re.compile(
    r"\b(?:gmail|threads?)\b|\be?mails? (?:one|wala|wali)\b|\b(?:past|old|previous|earlier) e?mails?\b"
    r"|\bfrom (?:(?:the|my|an?|our) )?(?:(?:past|old|previous|earlier) )?e?mails?\b"
)
_ADDRESS = re.compile(r"[^\s@<>,;:\"'()\[\]{}]+@[^\s@<>,;:\"'()\[\]{}]+")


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
    plain = normalize_spoken_name(text)
    said = set(plain.split())
    if said & _SPOKEN_SOURCES[PAST_EMAIL] and not _THE_MAIL_ONE.search(plain):
        said -= _SPOKEN_SOURCES[PAST_EMAIL]
    if "send" in said:
        said.discard("invite")
    source = next((kind for kind, spoken in _SPOKEN_SOURCES.items() if spoken & said), None)
    return [row for row in rows if row.get("source") == source] if source else []


def offered_words(name: str, rows: Iterable[dict[str, Any]]) -> list[str]:
    """What an owner may call these choices: a name, part of a mailbox, or where it came from."""
    words = [name]
    for row in rows:
        words += [str(row.get("name") or ""), str(row.get("email") or "")]
        words += _SPOKEN_SOURCES.get(str(row.get("source") or ""), ())
        if row.get("source") in HISTORY_SOURCES:
            words += ["past", "old", "previous", "earlier"]
    return [word for word in words if word]


def _shown_name(name: str, written: str) -> str:
    """The name someone else wrote, when it is only a name, or else the owner's word for them."""
    label = " ".join(written.split())
    words = label.split(" ")
    plain = all(char.isalpha() or char in " .'’-" or category(char)[0] == "M" for char in label)
    return label if label and plain and len(words) <= 4 and len(label) <= 60 else name


def _row(name: str, shown: str, address: Any, source: str) -> dict[str, str] | None:
    usable = _usable_address(address)
    if usable is None or not _fits(name, shown.strip(), usable):
        return None
    return {"name": _shown_name(name, shown), "email": usable, "source": source}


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


def address_ref(address: str) -> str:
    """An opaque name for one address. It cannot be turned back into the address."""
    digest = hmac.new(_REF_KEY, address.strip().casefold().encode(), hashlib.sha256)
    return ADDRESS_REF_PREFIX + digest.hexdigest()[:16]


def without_raw_addresses(
    value: Any, *, keep: Collection[str] = (), instead: Callable[[str], str] = address_ref
) -> Any:
    """The same data with every email address in it replaced, by its reference unless told how.

    ``keep`` are the addresses the owner typed or took, which may stay.
    """
    kept = {address.casefold() for address in keep}

    def hide(found: re.Match[str]) -> str:
        address = found.group().rstrip(".")
        rest = found.group()[len(address) :]
        return found.group() if address.casefold() in kept else instead(address) + rest

    if isinstance(value, str):
        return _ADDRESS.sub(hide, value)
    if isinstance(value, dict):
        return {
            key: without_raw_addresses(one, keep=keep, instead=instead)
            for key, one in value.items()
        }
    if isinstance(value, (list, tuple)):
        return [without_raw_addresses(one, keep=keep, instead=instead) for one in value]
    return value


def sealed_rows(rows: Iterable[dict[str, Any]], owner: str, chat: str) -> list[dict[str, Any]]:
    """The rows as they may be saved with the chat: a reference in place of each address.

    A reference opens only for the same owner in the same chat.
    """
    sealed = []
    for row in rows:
        grant = contacts_grant() if row.get("source") == CONTACTS else ()
        kept = {key: value for key, value in row.items() if key != "email"}
        kept[_SEALED] = store_request_secret(json.dumps([owner, chat, row["email"], grant]))
        sealed.append(kept)
    return sealed


def _opened(reference: Any, owner: str, chat: str) -> tuple[str, tuple[Any, ...]]:
    """The address and its Contacts grant, or an empty address for anything not sealed here."""
    try:
        held_owner, held_chat, address, grant = json.loads(held_request_secret(reference))
    except (TypeError, ValueError):
        return "", ()
    if not owner or (held_owner, held_chat) != (owner, chat) or not _usable_address(address):
        return "", ()
    return address, tuple(grant) if isinstance(grant, list) else ()


def opened_rows(rows: Iterable[dict[str, Any]], owner: str, chat: str) -> list[dict[str, Any]]:
    """The rows with their addresses, without any this process no longer holds.

    A Google Contacts address opens only while the grant it was read under is in force.
    """
    opened = []
    for row in rows:
        address, grant = _opened(row.get(_SEALED), owner, chat)
        if not address:
            continue
        if row.get("source") == CONTACTS and (not grant or grant != contacts_grant()):
            continue
        opened.append({**{k: v for k, v in row.items() if k != _SEALED}, "email": address})
    return opened


def mailbox_hints(addresses: Iterable[str]) -> list[str]:
    """One hint per mailbox, a little longer when two would read the same."""
    from hushh_mcp.one_adk.contacts_tool import mailbox_hint

    asked = list(addresses)
    hints = [mailbox_hint(address) if address else "" for address in asked]
    return [
        f"{address[0]}…{address.rpartition('@')[0][-2:]} ({address.rpartition('@')[2]})"
        if hint and hints.count(hint) > 1
        else hint
        for address, hint in zip(asked, hints, strict=True)
    ]


def shown_rows(rows: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
    """The rows as One may read them: whose, from where, and a hint, never the address."""
    asked = list(rows)
    hints = mailbox_hints(str(row.get("email") or "") for row in asked)
    return [
        {
            **{k: v for k, v in row.items() if k not in {"email", _SEALED}},
            **({"mailbox_hint": hint, "address_ref": address_ref(row["email"])} if hint else {}),
        }
        for row, hint in zip(asked, hints, strict=True)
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
    "ADDRESS_REF_PREFIX",
    "CONTACTS",
    "EARLIER_READ",
    "HISTORY_SOURCES",
    "PAST_EMAIL",
    "PAST_MEETING",
    "address_ref",
    "contacts_grant",
    "from_named_source",
    "mailbox_hints",
    "offered_words",
    "opened_rows",
    "past_addresses",
    "sealed_rows",
    "shown_rows",
    "without_raw_addresses",
]
