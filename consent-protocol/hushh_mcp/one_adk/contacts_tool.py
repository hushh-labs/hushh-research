"""One's Contacts tool inside the owner's own agent (``google_people`` does the read).

The tool module itself loads anywhere so a roster can name it, but the reader it
calls refuses to load outside an owner-cloud agent, and the tool refuses any call
that is not the owner's own typed chat in that agent.
"""

from __future__ import annotations

import asyncio
from datetime import datetime
from email.errors import HeaderParseError
from email.headerregistry import Address
from typing import Any, NamedTuple

from google.adk.tools.tool_context import ToolContext
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from hushh_mcp.one_adk.capability_contract import (
    READ_ONLY_PRIVATE_CAPABILITY,
    attach_tool_capability,
)
from hushh_mcp.one_adk.choice_answer import Offer
from hushh_mcp.one_adk.request_secrets import (
    _PREFIX as REQUEST_SECRET_PREFIX,
)
from hushh_mcp.one_adk.request_secrets import (
    consume_request_secret,
    held_request_secret,
    resolve_request_secret,
    store_request_secret,
)

STATE_CONTACT_ATTENDEE_OFFER = "hussh:contact_attendee_offer"
STATE_CONTACT_CALENDAR_READ = "temp:one_contact_calendar_read"
_OFFER_TTL_SECONDS = 300


class _ContactAttendeeOffer(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    owner_id: str = Field(min_length=1, max_length=256)
    conversation_id: str = Field(min_length=1, max_length=256)
    grant_binding: tuple[str, ...] = Field(min_length=4, max_length=64)
    emails: list[str] = Field(min_length=1, max_length=25)
    groups: list[tuple[int, int]] = Field(default_factory=list, max_length=5)
    names: list[str] = Field(default_factory=list, max_length=5)
    # Each contact's own name, lined up with ``emails``, and the turn that showed them.
    labels: list[str] = Field(max_length=25)
    turn: str = Field(max_length=256)


def _conversation_id(tool_context: ToolContext) -> str:
    return str(tool_context.state.get("hussh:conversation_id") or "").strip()


def calendar_guest_choices(people: list[dict[str, Any]]) -> list[dict[str, Any]]:
    choices: list[dict[str, Any]] = []
    seen: set[str] = set()
    for person in people:
        for email in person["emails"]:
            if (
                not email
                or len(email) > 320
                or any(ch.isspace() or not ch.isprintable() for ch in email)
            ):
                continue
            try:
                address = Address(addr_spec=email)
            except (ValueError, IndexError, HeaderParseError):
                continue
            if not address.username or not address.domain or address.addr_spec != email:
                continue
            key = f"{address.username}@{address.domain.casefold()}"
            if key in seen:
                continue
            seen.add(key)
            name = person["name"]
            choices.append(
                {
                    "ordinal": len(choices) + 1,
                    "name": name if "@" not in name else "",
                    "mailbox_hint": mailbox_hint(email),
                    "email": email,
                }
            )
            if len(choices) == 25:
                return choices
    return choices


class ContactPick(NamedTuple):
    """One numbered contact One passed, beside every choice the same search returned.

    A number from One is a request, not the owner's pick: Calendar decides from
    ``options``, ``shown_in`` and the owner's words whether this person is settled.
    """

    searched: str
    email: str
    ordinal: int
    options: tuple[dict[str, Any], ...]
    shown_in: str


class ContactSelection(NamedTuple):
    """Chosen contacts, all read from one verified offer. ``names`` lines up with ``emails``."""

    emails: list[str]
    binding: tuple[str, ...]
    names: list[str]
    picks: tuple[ContactPick, ...]


def contact_key(address: str) -> tuple[str, str]:
    return ("contact", address.casefold())


def offered_contacts(context: Any) -> list[Offer]:
    """The contacts numbered for the owner in this chat, while that offer is still held."""
    reference = context.state.get(STATE_CONTACT_ATTENDEE_OFFER)
    if not (held := held_request_secret(reference)):
        return []
    try:
        offer = _ContactAttendeeOffer.model_validate_json(held)
    except ValidationError:
        return []
    if (
        offer.owner_id != str(context.state.get("hussh:user_id") or "")
        or offer.conversation_id != _conversation_id(context)
        or len(offer.labels) != len(offer.emails)
    ):
        return []
    return [
        Offer(
            contact_key(address),
            _searched_name(offer, number),
            label,
            offer.turn,
            mailbox=mailbox_hint(address),
            source="their contacts",
            number=number,
            address=address,
        )
        for number, (address, label) in enumerate(zip(offer.emails, offer.labels, strict=True), 1)
    ]


async def resolve_calendar_contact_attendees(
    tool_context: ToolContext, ordinals: list[int]
) -> ContactSelection | None:
    """Resolve exact addresses and their searched names from the owner's bounded offer."""
    from hushh_mcp.one_adk.pod_connector_tools import pod_tool_owner

    if tool_context.state.get("temp:one_execution_surface") != "typed_chat":
        return None
    owner = await pod_tool_owner(tool_context, "contacts")
    reference = tool_context.state.get(STATE_CONTACT_ATTENDEE_OFFER)
    if (
        not owner
        or not isinstance(reference, str)
        or not reference.startswith(REQUEST_SECRET_PREFIX)
    ):
        return None
    try:
        offer = _ContactAttendeeOffer.model_validate_json(resolve_request_secret(reference))
        if (
            offer.owner_id != owner
            or offer.conversation_id != _conversation_id(tool_context)
            or len(offer.labels) != len(offer.emails)
        ):
            return None
        from hushh_mcp.pod_connectors import google_people

        try:
            if google_people.contacts_grant_binding() != offer.grant_binding:
                return None
        except google_people.ContactsUnavailable:
            return None
    except (ImportError, ValidationError):
        return None
    if not 1 <= len(ordinals) <= len(offer.emails) or any(
        type(ordinal) is not int or not 1 <= ordinal <= len(offer.emails) for ordinal in ordinals
    ):
        return None
    if offer.groups and (
        len(ordinals) != len(offer.groups)
        or any(
            sum(first <= ordinal <= last for ordinal in ordinals) != 1
            for first, last in offer.groups
        )
    ):
        return None
    chosen: dict[str, ContactPick] = {}
    for ordinal in ordinals:
        first, last = next(
            (group for group in offer.groups if group[0] <= ordinal <= group[1]),
            (1, len(offer.emails)),
        )
        options = tuple(
            {
                "name": offer.labels[number - 1],
                "mailbox_hint": mailbox_hint(offer.emails[number - 1]),
                "email": offer.emails[number - 1],
                "ordinal": number,
            }
            for number in range(first, last + 1)
        )
        email = offer.emails[ordinal - 1]
        chosen.setdefault(
            email, ContactPick(_searched_name(offer, ordinal), email, ordinal, options, offer.turn)
        )
    if offer.groups and len(chosen) != len(offer.groups):
        return None
    picks = tuple(chosen.values())
    return ContactSelection(
        list(chosen), offer.grant_binding, [pick.searched for pick in picks], picks
    )


def _searched_name(offer: _ContactAttendeeOffer, ordinal: int) -> str:
    """The name this numbered choice was searched for."""
    for name, (first, last) in zip(offer.names, offer.groups, strict=False):
        if first <= ordinal <= last:
            return name
    return offer.names[0] if offer.names else ""


class _HeldContact(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    owner_id: str = Field(min_length=1, max_length=256)
    conversation_id: str = Field(min_length=1, max_length=256)
    grant_binding: tuple[str, ...] = Field(min_length=4, max_length=64)
    email: str = Field(min_length=3, max_length=320)


def hold_contact_guest(tool_context: ToolContext, email: str, binding: tuple[str, ...]) -> str:
    """A reference to one chosen contact. The address stays in this process, for minutes."""
    held = _HeldContact(
        owner_id=str(tool_context.state.get("hussh:user_id") or ""),
        conversation_id=_conversation_id(tool_context),
        grant_binding=binding,
        email=email,
    )
    return store_request_secret(held.model_dump_json())


async def open_contact_guests(
    tool_context: ToolContext, references: list[str]
) -> tuple[dict[str, str], tuple[str, ...]]:
    """The addresses behind held references, only while the same Contacts grant is live."""
    from hushh_mcp.one_adk.pod_connector_tools import pod_tool_owner

    if not references:
        return {}, ()
    try:
        from hushh_mcp.pod_connectors import google_people

        owner = await pod_tool_owner(tool_context, "contacts")
        binding = google_people.contacts_grant_binding()
    except Exception:  # noqa: BLE001 - no current grant means nothing may be opened
        return {}, ()
    opened: dict[str, str] = {}
    for reference in references:
        if not reference.startswith(REQUEST_SECRET_PREFIX):
            continue
        try:
            held = _HeldContact.model_validate_json(resolve_request_secret(reference))
        except ValidationError:
            continue
        if (held.owner_id, held.conversation_id, held.grant_binding) == (
            owner,
            _conversation_id(tool_context),
            binding,
        ):
            opened[reference] = held.email
    return opened, binding if opened else ()


def mailbox_hint(email: str) -> str:
    """How a contact's mailbox may be shown to the model: never the address."""
    username, _, domain = email.rpartition("@")
    return f"{username[:1]}… ({domain})"


def contact_guest_is_held(reference: object) -> bool:
    """Whether this process still holds the chosen contact behind a reference."""
    return bool(
        isinstance(reference, str)
        and reference.startswith(REQUEST_SECRET_PREFIX)
        and resolve_request_secret(reference)
    )


def _near_match_prefix(name: str) -> str | None:
    """Short prefix of the first name token for bounded typo fallback against People API."""
    cleaned = name.strip()
    if not cleaned or "@" in cleaned:
        return None
    from hushh_mcp.services.spoken_name_resolver import normalize_spoken_name

    normalized = normalize_spoken_name(cleaned)
    tokens = [tok for tok in normalized.split(" ") if tok]
    if not tokens or len(tokens[0]) < 3:
        return None
    first = tokens[0]
    prefix_len = max(3, min(len(first) - 1, 4))
    prefix = first[:prefix_len]
    return prefix if prefix and prefix != normalized else None


async def _find_contact_near_matches(
    google_people: Any,
    name: str,
    *,
    limit: int,
    emails_only: bool,
    read_other: bool,
) -> list[dict[str, Any]]:
    """Bounded phonetic/spelling near-matches from the owner's own Contacts when exact search is empty."""
    prefix = _near_match_prefix(name)
    if not prefix:
        return []
    from hushh_mcp.services.phonetic_person_matcher import rank_candidates

    fetch_limit = max(limit, 15)
    pool = await google_people.search_contacts(prefix, limit=fetch_limit, emails_only=emails_only)
    if not pool and read_other:
        pool = await google_people.search_contacts(
            prefix, limit=fetch_limit, emails_only=emails_only, other=True
        )
    if not pool:
        return []
    wrapped = [
        {**person, "displayName": str(person.get("name") or "").strip()}
        for person in pool
        if isinstance(person, dict) and str(person.get("name") or "").strip()
    ]
    ranked = rank_candidates(name, wrapped, limit=5)
    return [
        {key: val for key, val in item.candidate.items() if key != "displayName"} for item in ranked
    ]


def _note_unread_accounts(unread: list[dict[str, str]], people: Any) -> None:
    """Collect the accounts one lookup could not read, each named once."""
    for entry in getattr(people, "unread_accounts", None) or ():
        if entry not in unread:
            unread.append(entry)


def _with_unread_accounts(
    payload: dict[str, Any], unread: list[dict[str, str]], *, found: bool
) -> dict[str, Any]:
    """Say which contacts accounts were not searched, so a miss never reads as "no such person"."""
    if not unread:
        return payload
    notes = []
    for entry in unread:
        name = entry["account_email"] or "one connected Google account"
        notes.append(
            f"Contacts in {name} were not searched because that account needs to be reconnected."
            if entry["code"] in {"NEEDS_REAUTH", "SCOPE_NOT_GRANTED", "NOT_CONNECTED"}
            else f"Contacts in {name} could not be read just now. Offer to try again."
        )
    if not found:
        notes.append("Do not say this person is not in their contacts.")
    message = str(payload.get("message") or "").strip()
    return {
        **payload,
        "all_accounts_checked": False,
        "accounts_not_checked": unread,
        "message": " ".join([*([message] if message else []), *notes]),
    }


async def search_my_contacts(
    tool_context: ToolContext,
    query: str = "",
    limit: int = 10,
    for_calendar: bool = False,
    queries: list[str] | None = None,
    availability_start_at: str = "",
    availability_end_at: str = "",
    availability_duration_minutes: int = 0,
    availability_limit: int = 3,
) -> dict[str, Any]:
    """Find people in the person's Google Contacts by name, email or phone (up to 25).

    Leave query empty for the most recently changed contacts. Results are the
    person's own address book: never share them onward unless the person asks.
    For an explicit request to schedule with someone, pass their name as query
    and for_calendar=true. For multiple named guests, pass their names
    separately in queries and leave query empty. It returns numbered mailbox
    hints for Calendar. Choose one candidate per requested name.
    Ask the owner to choose if the person or address is ambiguous. A prefix
    match alone is not proof of identity. Never infer an email address.
    If the same owner request includes open times, supply the exact timezone-
    qualified availability window, duration, and optional opening limit here.
    Use these exact values in calendar_free_slots after a successful lookup.
    """
    from hushh_mcp.one_adk.pod_connector_tools import pod_tool_owner

    owner = await pod_tool_owner(tool_context, "contacts")
    if owner is None or (
        for_calendar and tool_context.state.get("temp:one_execution_surface") != "typed_chat"
    ):
        return {"status": "blocked", "message": "Contacts are available only on your own agent."}
    consume_request_secret(tool_context.state.get(STATE_CONTACT_ATTENDEE_OFFER))
    tool_context.state[STATE_CONTACT_ATTENDEE_OFFER] = ""
    names = [name.strip() for name in queries] if queries is not None else [query.strip()]
    if (
        queries is not None
        and (
            not for_calendar
            or query.strip()
            or not 1 <= len(names) <= 5
            or any(not name or len(name) > 200 for name in names)
            or len({name.casefold() for name in names}) != len(names)
        )
    ) or (for_calendar and (not names[0] or not _conversation_id(tool_context))):
        return {"status": "input_required", "message": "Provide the guest's name or email."}
    availability = None
    if for_calendar and (
        availability_start_at or availability_end_at or availability_duration_minutes
    ):
        try:
            start = datetime.fromisoformat(availability_start_at)
            end = datetime.fromisoformat(availability_end_at)
            if not (
                start.tzinfo
                and end.tzinfo
                and start < end
                and 5 <= availability_duration_minutes <= 720
                and 1 <= availability_limit <= 20
            ):
                raise ValueError
        except (TypeError, ValueError):
            return {
                "status": "input_required",
                "message": "Provide the scheduling window and duration.",
            }
        availability = {
            "invocation": tool_context.invocation_id,
            "start_at": availability_start_at,
            "end_at": availability_end_at,
            "duration_minutes": availability_duration_minutes,
            "limit": availability_limit,
        }
    unread: list[dict[str, str]] = []
    try:
        from hushh_mcp.pod_connectors import google_people

        binding = google_people.contacts_grant_binding() if for_calendar else None
        if binding is None:
            people = await google_people.search_contacts(query, limit=limit)
            _note_unread_accounts(unread, people)
            if not people and query.strip():
                try:
                    near_people = await _find_contact_near_matches(
                        google_people,
                        query.strip(),
                        limit=limit,
                        emails_only=False,
                        read_other=False,
                    )
                except Exception:
                    near_people = []
                if near_people:
                    from hushh_mcp.services.spoken_name_resolver import join_names_for_speech

                    suggested_names = join_names_for_speech(
                        [str(p.get("name") or "").strip() for p in near_people]
                    )
                    return _with_unread_accounts(
                        {
                            "status": "ok",
                            "source": "google_contacts",
                            "people": [],
                            "near_matches": near_people,
                            "message": (
                                f"No exact contact matched {query.strip()}. "
                                f"Did you mean {suggested_names}? Confirm before assuming."
                            ),
                        },
                        unread,
                        found=False,
                    )
            return _with_unread_accounts(
                {"status": "ok", "source": "google_contacts", "people": list(people)},
                unread,
                found=bool(people),
            )
        try:
            google_people.contacts_grant_binding("read_other")
            read_other = True
        except google_people.ContactsUnavailable as exc:
            if exc.code != "SCOPE_NOT_GRANTED":
                raise
            read_other = False

        async def lookup(name: str) -> list[dict[str, Any]]:
            size = min(limit, 5) if queries is not None else limit
            people = await google_people.search_contacts(name, limit=size, emails_only=True)
            _note_unread_accounts(unread, people)
            choices = calendar_guest_choices(people)
            if not choices and read_other:
                people = await google_people.search_contacts(
                    name, limit=size, emails_only=True, other=True
                )
                choices = calendar_guest_choices(people)
            return choices[:5] if queries is not None else choices

        async with asyncio.timeout(15):
            tasks = [asyncio.create_task(lookup(name)) for name in names]
            try:
                grouped = await asyncio.gather(*tasks)
            finally:
                for task in tasks:
                    if not task.done():
                        task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
        if binding is not None and google_people.contacts_grant_binding() != binding:
            return {"status": "unavailable", "message": "The Google Contacts account changed."}
    except ImportError:
        return {"status": "blocked", "message": "Contacts are available only on your own agent."}
    except Exception as exc:  # noqa: BLE001 - provider detail never reaches the model
        code = str(getattr(exc, "code", "") or "")
        if code == "QUERY_REQUIRED":
            return {"status": "input_required", "message": "Provide the guest's name or email."}
        if code in {"NOT_CONNECTED", "NEEDS_REAUTH", "SCOPE_NOT_GRANTED"}:
            return {
                "status": "connection_required",
                "provider": "contacts",
                "reason": code.lower(),
                "message": {
                    "NOT_CONNECTED": "Connect Google Contacts on your agent, then try again.",
                    "NEEDS_REAUTH": "Reconnect Google Contacts on your agent, then try again.",
                }.get(code, "Allow Google Contacts on your agent, then try again."),
            }
        return {"status": "unavailable", "message": "Contacts could not be read right now."}
    if not all(grouped):
        unresolved = [name for name, choices in zip(names, grouped, strict=True) if not choices]
        near_matches: list[dict[str, Any]] = []
        prompt_parts: list[str] = []
        try:
            from hushh_mcp.pod_connectors import google_people
            from hushh_mcp.services.spoken_name_resolver import join_names_for_speech

            async with asyncio.timeout(10):
                for missing_name in unresolved:
                    near_people = await _find_contact_near_matches(
                        google_people,
                        missing_name,
                        limit=5,
                        emails_only=True,
                        read_other=read_other,
                    )
                    near_choices = calendar_guest_choices(near_people)[:5]
                    if near_choices:
                        suggestions = [
                            {
                                "name": choice["name"],
                                "mailbox_hint": choice["mailbox_hint"],
                            }
                            for choice in near_choices
                        ]
                        near_matches.append({"query": missing_name, "suggestions": suggestions})
                        labels = join_names_for_speech(
                            [s["name"] or s["mailbox_hint"] for s in suggestions]
                        )
                        prompt_parts.append(f"Did you mean {labels} instead of {missing_name}?")
            if binding is not None and google_people.contacts_grant_binding() != binding:
                near_matches = []
                prompt_parts = []
        except Exception:  # noqa: BLE001 - near-match hint is strictly best-effort
            near_matches = []
            prompt_parts = []
        payload: dict[str, Any] = {
            "status": "ok",
            "source": "google_contacts",
            "attendee_choices": [],
            "unresolved_queries": unresolved,
            "other_contacts_available": read_other,
            "message": (
                " ".join(prompt_parts)
                + " Ask the owner to confirm before choosing a guest, or ask for their exact address."
                if prompt_parts
                else "Some guests could not be resolved. Ask for their exact addresses."
            ),
        }
        if near_matches:
            payload["near_matches"] = near_matches
        return _with_unread_accounts(payload, unread, found=False)
    choices: list[dict[str, Any]] = []
    groups: list[tuple[int, int]] = []
    for name, group in zip(names, grouped, strict=True):
        first = len(choices) + 1
        for choice in group:
            choices.append(
                {
                    **choice,
                    "ordinal": len(choices) + 1,
                    **({"query": name} if queries is not None else {}),
                }
            )
        groups.append((first, len(choices)))
    offer = _ContactAttendeeOffer(
        owner_id=owner,
        conversation_id=_conversation_id(tool_context),
        grant_binding=binding,
        emails=[choice["email"] for choice in choices],
        groups=groups if queries is not None else [],
        names=names[:5],
        labels=[choice["name"] for choice in choices],
        turn=str(getattr(tool_context, "invocation_id", "") or ""),
    )
    tool_context.state[STATE_CONTACT_ATTENDEE_OFFER] = store_request_secret(
        offer.model_dump_json(), ttl_seconds=_OFFER_TTL_SECONDS
    )
    tool_context.state[STATE_CONTACT_CALENDAR_READ] = availability
    for choice in choices:
        choice.pop("email")
    return _with_unread_accounts(
        {"status": "ok", "source": "google_contacts", "attendee_choices": choices},
        unread,
        found=True,
    )


attach_tool_capability(search_my_contacts, READ_ONLY_PRIVATE_CAPABILITY)

__all__ = ["search_my_contacts"]
