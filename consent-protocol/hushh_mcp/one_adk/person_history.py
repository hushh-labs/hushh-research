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
# Google lists events oldest first, so the recent weeks are read on their own, with the
# invitations already sent for the next two. Older months are read only when those hold nobody.
_ACTIVE = timedelta(days=45)
_AHEAD = timedelta(days=14)
_LOOK_BACK = timedelta(days=180)
_EVENTS = 250
_MESSAGES = 10
# Reads one source may have open at a time, over every name and mailbox.
_AT_ONCE = 4
_ANSWERED = frozenset({"accepted", "declined", "tentative"})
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


def _row(
    name: str,
    shown: str,
    address: Any,
    source: str,
    *,
    on: datetime | None = None,
    reply: str = "",
    active: bool = False,
) -> dict[str, Any] | None:
    """One address, when it was last used, and whether its owner took part or was only listed."""
    usable = _usable_address(address)
    if usable is None or not _fits(name, shown.strip(), usable):
        return None
    return {
        "name": _shown_name(name, shown),
        "email": usable,
        "source": source,
        **({"last_used": min(on, datetime.now(UTC)).date().isoformat()} if on else {}),
        **({"last_reply": reply} if reply else {}),
        **({"took_part": True} if active or reply in _ANSWERED else {}),
    }


def _moment(value: Any) -> datetime | None:
    """The start of an event or the time of an email. An all-day event starts at midnight."""
    raw = (value.get("dateTime") or value.get("date")) if isinstance(value, dict) else value
    try:
        parsed = datetime.fromisoformat(str(raw or "").replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)


async def _meetings(context: Any, owner: str, names: list[str]) -> dict[str, list[dict[str, str]]]:
    from hushh_mcp.agents.calendar.tools import get_google_calendar_service
    from hushh_mcp.one_adk.pod_connector_tools import (
        calendar_reads_via_door,
        calendar_turn_refusal,
    )

    if calendar_reads_via_door() or await calendar_turn_refusal(context) is not None:
        return {}
    service, now = get_google_calendar_service(), datetime.now(UTC)
    turn = asyncio.Semaphore(_AT_ONCE)

    async def between(name: str, start: datetime, end: datetime) -> list[dict[str, Any]]:
        async with turn:
            page = await service.list_events(
                user_id=owner,
                start_at=start.isoformat(),
                end_at=end.isoformat(),
                max_results=_EVENTS,
                query=name,
            )
        rows = (
            _row(
                name,
                str(person.get("display_name") or person.get("displayName") or ""),
                person.get("email"),
                PAST_MEETING,
                on=_moment(event.get("start")),
                reply=str(person.get("response_status") or ""),
                active=organizes,
            )
            for event in reversed(page["events"])  # Newest first.
            if event.get("status") != "cancelled"
            for person, organizes in [
                *((guest, False) for guest in event.get("attendees") or ()),
                (event.get("organizer"), True),
            ]
            if isinstance(person, dict) and not (person.get("self") or person.get("resource"))
        )
        return [row for row in rows if row]

    async def one(name: str) -> list[dict[str, Any]]:
        return await between(name, now - _ACTIVE, now + _AHEAD) or await between(
            name, now - _LOOK_BACK, now - _ACTIVE
        )

    return await _each(names, one)


async def _mail(context: Any, owner: str, names: list[str]) -> dict[str, list[dict[str, str]]]:
    from hushh_mcp.agents.email import chat_tools

    admitted = await chat_tools._admitted_owner(context)
    if admitted is None or admitted[0] != owner:
        return {}
    await chat_tools._ensure_pod_mail_credentials_loaded()
    mailboxes = [
        chat_tools.get_gmail_receipts_service(),
        *(
            chat_tools._make_additional_gmail_service(owner, account)
            for account in await chat_tools._additional_gmail_accounts(owner)
        ),
    ]
    turn = asyncio.Semaphore(_AT_ONCE)

    async def one(name: str) -> list[dict[str, Any]]:
        async def mailbox(gmail: Any) -> list[dict[str, Any]]:
            async with turn:
                return await within(name, gmail)

        found = await asyncio.gather(*map(mailbox, mailboxes), return_exceptions=True)
        if all(isinstance(rows, BaseException) for rows in found):
            raise next(rows for rows in found if isinstance(rows, BaseException))
        # One mailbox that needs a new sign-in must not hide what the others hold.
        return [row for rows in found if not isinstance(rows, BaseException) for row in rows]

    async def within(name: str, gmail: Any) -> list[dict[str, Any]]:
        # The name goes into a Gmail query, so only its words do.
        words = normalize_spoken_name(name)
        reader = chat_tools.GmailMetadataReader(
            gmail=gmail,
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
            on = _moment(item.get("received_at"))
            sender = str(item.get("sender") or ""), item.get("sender_email")
            rows.append(_row(name, *sender, PAST_EMAIL, on=on, active=True))
            # A sent message is labelled with its first recipient: a name, or a bare address.
            first = str(item.get("recipient") or "").split(" ")[0]
            rows.append(_row(name, "", first, PAST_EMAIL, on=on))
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


def _once(rows: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
    """One row per mailbox, the one its owner uses now first.

    Someone who answers from an address uses it. One that is only ever invited may be old, so
    it comes after, however recent the invitation.
    """
    kept: dict[str, dict[str, Any]] = {}
    for row in rows:
        one = kept.setdefault(row["email"].casefold(), dict(row))
        if row.get("last_used", "") > one.get("last_used", ""):
            one.update({key: row[key] for key in ("last_used", "last_reply") if key in row})
        if row.get("took_part"):
            one["took_part"] = True
    ranked = sorted(
        kept.values(),
        key=lambda one: (_in_use(one), bool(one.get("took_part")), one.get("last_used", "")),
        reverse=True,
    )
    return ranked[:MAX_ADDRESSES]


def _in_use(row: dict[str, Any]) -> bool:
    return str(row.get("last_used", "")) >= (datetime.now(UTC) - _ACTIVE).date().isoformat()


def _who(row: dict[str, Any]) -> set[str]:
    """The words that name this person, from the mailbox when only a first name was written."""
    words = set(normalize_spoken_name(str(row["name"])).split())
    if len(words) < 2:
        mailbox = str(row["email"]).rpartition("@")[0].casefold()
        words |= {word for word in re.findall(r"[^\W\d_]+", mailbox) if len(word) > 1}
    return words


def likely_address(rows: Iterable[dict[str, Any]]) -> dict[str, Any] | None:
    """The address this person uses now, or None when these could be two different people.

    It is good for looking, such as reading free and busy times. It is still a suggestion:
    the owner confirms it before anything is sent to it.
    """
    in_use = [row for row in rows if _in_use(row)]
    if not in_use:
        return None
    best = _who(in_use[0])
    if any(not (best <= _who(other) or _who(other) <= best) for other in in_use[1:]):
        return None
    return in_use[0]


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
    "likely_address",
    "mailbox_hints",
    "offered_words",
    "opened_rows",
    "past_addresses",
    "sealed_rows",
    "shown_rows",
    "without_raw_addresses",
]
