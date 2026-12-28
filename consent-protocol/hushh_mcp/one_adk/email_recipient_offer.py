"""The numbered recipient choices an email draft is waiting on, and which one the owner took.

A refusal never carries an address, and nothing One is told may stand in for the owner's
own pick. So the choices One reads out are numbered and kept here, as opaque refs with no
address, and a number or ref opens a draft only when a later message from the owner takes
that choice. Kept with One's private facts, bound to the owner and the conversation.

An address from the owner's own past meetings, mail or contacts is offered the same way. It
is no connection to look up again, so its entry keeps the address, still never shown to One.
"""

from __future__ import annotations

import re
import time
from typing import Any

from hushh_mcp.one_adk.email_draft_choices import RecipientPick, choice_ref
from hushh_mcp.one_adk.event_guests import on_own_event
from hushh_mcp.one_adk.people_context import remember_person
from hushh_mcp.one_adk.person_history import (
    ADDRESS_REF_PREFIX,
    CONTACTS,
    EARLIER_READ,
    address_ref,
    from_named_source,
    mailbox_hints,
    offered_words,
    opened_rows,
    sealed_rows,
)
from hushh_mcp.one_adk.person_lookup import CONNECTIONS, PersonLookup, _choice
from hushh_mcp.one_adk.private_chat_state import read_private, write_private
from hushh_mcp.services.spoken_name_resolver import normalize_spoken_name, split_spoken_names

_OFFER = "email_recipient_offer"
_TTL_SECONDS = 24 * 60 * 60
_ROLE_FIELDS = {"to": ("to", "recipient_names"), "cc": ("cc", "cc_names"), "bcc": ("bcc",)}


def _binding(context: Any, owner: str) -> list[str]:
    return [owner, str(context.state.get("hussh:conversation_id") or "")]


def _turn(context: Any) -> str:
    return str(getattr(context, "invocation_id", "") or "")


def offers_choices(context: Any) -> bool:
    """Only a typed chat keeps the owner's later words to check a pick against."""
    return (
        context is not None
        and context.state.get("temp:one_execution_surface") == "typed_chat"
        and bool(_turn(context))
    )


def _entries(context: Any, owner: str) -> list[dict[str, Any]]:
    held = read_private(context.state.get, _OFFER)
    if (
        not isinstance(held, dict)
        or held.get("binding") != _binding(context, owner)
        or float(held.get("expires_at") or 0) <= time.time()
    ):
        return []
    entries: list[dict[str, Any]] = []
    for entry in held["entries"]:
        source = entry.get("source")
        entries += opened_rows([entry], *_binding(context, owner)) if source else [dict(entry)]
    return entries


def _save(context: Any, owner: str, entries: list[dict[str, Any]]) -> None:
    held = {
        "binding": _binding(context, owner),
        "expires_at": time.time() + _TTL_SECONDS,
        "entries": [
            saved
            for entry in entries
            for saved in (
                sealed_rows([entry], *_binding(context, owner)) if entry.get("source") else [entry]
            )
        ],
    }
    write_private(context.state, _OFFER, held if entries else None)


def open_offer(context: Any, owner: str) -> bool:
    return bool(_entries(context, owner))


def close_offer(context: Any) -> None:
    write_private(context.state, _OFFER, None)


def _group(entry: dict[str, Any]) -> tuple[str, str]:
    return entry["role"], normalize_spoken_name(entry["name"])


def settled_names(context: Any, owner: str) -> set[str]:
    """The names whose recipient the owner has already taken."""
    return {_group(entry)[1] for entry in _entries(context, owner) if entry.get("chosen")}


def _taken(
    entry: dict[str, Any],
    peers: list[dict[str, Any]],
    shown: dict[str, dict[str, str]],
    text: str,
    *,
    only_list: bool,
) -> bool:
    """Whether the owner's current words take this offered choice."""
    from hushh_mcp.agents.calendar import owner_answer
    from hushh_mcp.agents.calendar.guest_review import _picked

    place = peers.index(entry) + 1 if only_list or _named(entry, text) else 0
    if owner_answer.picks(text, entry["number"], position=place, last=entry is peers[-1]):
        return True
    choices = [shown[peer["ref"]] for peer in peers if peer["ref"] in shown]
    address = shown.get(entry["ref"], {}).get("email", "")
    return bool(address) and _picked(address, entry["name"], choices, text)


def _took_suggestion(
    context: Any, entry: dict[str, Any], peers: list[dict[str, Any]], text: str, *, only_list: bool
) -> bool:
    """Whether the owner took a past address: its source by name, or a yes to the only one.

    ``text`` is only the part of their message about recipients (``recipient_answer``).
    """
    from hushh_mcp.agents.calendar import owner_answer
    from hushh_mcp.agents.calendar.guest_review import _Words, typed_addresses

    if not entry.get("email") or owner_answer.declines(text) or typed_addresses(text):
        return False
    if (only_list or _named(entry, text)) and from_named_source(peers, text) == [entry]:
        return True
    about = offered_words(entry["name"], _as_offered(peers))
    agreed = len(peers) == 1 and owner_answer.approves(text, about)
    asked = [entry.get("asked") or entry["turn"]]
    names = [entry["name"], entry["shown"]]
    return agreed and _Words(context).answers_offer(asked, names, entry["email"], about)


def _as_offered(peers: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The past addresses among these entries, as they were read to the owner."""
    return [{**peer, "name": peer["shown"]} for peer in peers if peer.get("email")]


def _named(entry: dict[str, Any], text: str) -> bool:
    return f" {_group(entry)[1]} " in f" {normalize_spoken_name(text)} "


def taken_addresses(context: Any, owner: str) -> set[str]:
    """The suggested addresses the owner has taken for this draft, whichever source they are."""
    return {
        entry["email"].casefold()
        for entry in _entries(context, owner)
        if entry.get("chosen") and entry.get("email")
    }


def offered_source(context: Any, owner: str, address: str) -> str:
    """Where this address was first offered from, so asking again never changes its source."""
    ref = address_ref(address)
    offered = (e["source"] for e in _entries(context, owner) if e["ref"] == ref and e.get("source"))
    return str(next(offered, EARLIER_READ))


def take_choices(
    context: Any, owner: str, rows: list[dict[str, Any]], fields: dict[str, str]
) -> tuple[dict[str, str], list[RecipientPick]]:
    """The call's fields with every offered number resolved, and the picks the owner made.

    One says which choice the owner means, and the owner's own words must bear it out. A
    choice they do not bear out is asked about again, never used.
    """
    from hushh_mcp.agents.calendar import owner_answer
    from hushh_mcp.agents.calendar.request_scope import current_user_messages

    shown = {ref: _choice(row) for row in rows if (ref := choice_ref(owner, row))}
    for entry in _entries(context, owner):
        if entry.get("email"):
            shown[entry["ref"]] = {"name": entry["shown"], "email": entry["email"]}
    # Someone who is no longer a connection is no longer a choice.
    entries = [entry for entry in _entries(context, owner) if entry["ref"] in shown]
    offered = {key: e for e in reversed(entries) for key in (str(e["number"]), e["ref"])}
    said_now = "\n".join(current_user_messages(context))
    # An edit never takes a recipient: "ok make it shorter" says nothing about whose address.
    text = owner_answer.recipient_answer(
        said_now,
        [
            word
            for entry in entries
            for word in offered_words(
                entry["name"], [{**shown[entry["ref"]], "source": entry.get("source")}]
            )
        ],
    )
    fields = _refs_as_choices(fields)
    tokens = [t.strip("#.") for t in re.split(r"[,;\s]+", fields["recipient_choices"]) if t]
    if said := offered.get(text.strip()):
        # The whole reply is the number, so it wins over whatever One passed for that person.
        tokens = [t for t in tokens if t not in offered or _group(offered[t]) != _group(said)]
        tokens.append(text.strip())
    named = [offered[token] for token in dict.fromkeys(tokens) if token in offered]
    rest = [token for token in tokens if token not in offered]

    open_groups = {_group(entry) for entry in entries if not entry.get("chosen")}
    everyone = owner_answer.takes_all(text)
    groups: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for entry in entries:
        groups.setdefault(_group(entry), []).append(entry)
    single = len(open_groups) == 1
    said_by = {
        group: [
            e
            for e in peers
            if _taken(e, peers, shown, text, only_list=single)
            or _took_suggestion(context, e, peers, text, only_list=single)
        ]
        for group, peers in groups.items()
    }
    taken: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for group, peers in groups.items():
        # A past address the owner took needs nothing more from One.
        mine = [e for e in peers if (e in named or e.get("email")) and e["turn"] != _turn(context)]
        picked = [entry for entry in mine if entry in said_by[group]]
        # One choice from the owner is one person, however many One passed.
        if len(picked) > 1 and not owner_answer.takes_several(
            text, {entry["number"] for entry in picked}
        ):
            picked = []
        if not picked and everyone and not said_by[group] and len(mine) == len(peers):
            picked = mine
        if picked:
            taken[group] = picked
    for entry in entries:
        if _group(entry) in taken:  # The newest pick wins over an earlier one.
            entry["chosen"] = entry in taken[_group(entry)]
    chosen = {_group(entry) for entry in entries if entry.get("chosen")}

    fields = dict(fields)
    for entry in named:
        if _group(entry) in chosen:
            continue
        # Not the owner's pick yet. A To ref keeps its older rule: the one person their name
        # alone tells apart, or everyone when the owner asked for everyone. Otherwise the name
        # is asked about again, and always when this message says nothing about a recipient.
        peers = groups[_group(entry)]
        mine = [peer for peer in peers if peer in named]
        full = [normalize_spoken_name(shown[peer["ref"]]["name"]) for peer in peers]
        apart = full.count(normalize_spoken_name(shown[entry["ref"]]["name"])) == 1
        alone = len(mine) == 1 and apart and not said_by[_group(entry)] and bool(text)
        if entry.get("email"):
            fields[entry["role"]] = f"{fields[entry['role']]}, {entry['name']}".strip(", ")
        elif entry["role"] == "to" and (alone or (everyone and len(mine) == len(peers))):
            rest.append(entry["ref"])
        else:
            fields[entry["role"]] = f"{fields[entry['role']]}, {entry['name']}".strip(", ")
    fields["recipient_choices"] = ",".join(dict.fromkeys(rest))
    if not text:
        guests = on_own_event(context, owner, [one.get("email") or "" for one in shown.values()])
        fields = _as_asked(fields, entries, chosen, shown, said_now, guests)

    passed = {normalize_spoken_name(name) for name in draft_names(fields)}
    picks = []
    for entry in entries:
        choice = shown[entry["ref"]]
        names = frozenset({_group(entry)[1], normalize_spoken_name(choice["name"])})
        if entry.get("email"):
            if entry.get("chosen"):
                if entry["source"] != CONTACTS:  # A contact's address is never saved.
                    remember_person(context, owner, entry["name"], entry["email"], choice["name"])
                fields = _addressed(fields, entry["role"], names, entry["email"])
            continue
        if entry.get("chosen") and (entry in named or names & passed):
            picks.append(RecipientPick(entry["role"], names, entry["ref"]))
            if "email" not in choice:
                entry["chosen"] = False  # They need an address from the owner instead.
    _save(context, owner, entries)
    return fields, picks


def _as_asked(
    fields: dict[str, str],
    entries: list[dict[str, Any]],
    chosen: set[tuple[str, str]],
    shown: dict[str, dict[str, str]],
    said: str,
    guests: set[str],
) -> dict[str, str]:
    """The call with an open choice under the name the owner used, not the one One settled on.

    "Robin" was asked about and the owner answered "ok make it shorter". One passing
    "Robin Chen" or that address would settle it for them, so it stays "Robin" and is asked
    about again. ``guests`` are on the owner's own event, which settles their address.
    """
    from hushh_mcp.agents.calendar.guest_review import typed_addresses

    fields = dict(fields)
    typed = typed_addresses(said) | guests
    said = f" {normalize_spoken_name(said)} "
    for entry in entries:
        full = normalize_spoken_name(shown[entry["ref"]]["name"])
        address = shown[entry["ref"]].get("email", "").casefold()
        if _group(entry) in chosen or f" {full} " in said or address in typed:
            continue
        for key in _ROLE_FIELDS[entry["role"]]:
            fields[key] = ", ".join(
                entry["name"]
                if normalize_spoken_name(token) == full or (address and address in token.casefold())
                else token
                for part in re.split(r"[,;]", fields[key])
                for token in ([part.strip()] if "@" in part else split_spoken_names(part))
                if token
            )
    return fields


def _refs_as_choices(fields: dict[str, str]) -> dict[str, str]:
    """The call with every ``address_ref`` One put in an address field moved to the choices."""
    fields = dict(fields)
    for key in {key for keys in _ROLE_FIELDS.values() for key in keys}:
        parts = [part.strip() for part in re.split(r"[,;]", fields[key]) if part.strip()]
        refs = [part for part in parts if part.startswith(ADDRESS_REF_PREFIX)]
        if refs:
            fields[key] = ", ".join(part for part in parts if part not in refs)
            fields["recipient_choices"] = ",".join([fields["recipient_choices"], *refs]).strip(",")
    return fields


def _addressed(
    fields: dict[str, str], role: str, names: frozenset[str], address: str
) -> dict[str, str]:
    """The fields with this person's address in place of their name."""
    fields = dict(fields)
    for key in _ROLE_FIELDS[role]:
        left = [
            token
            for part in re.split(r"[,;]", fields[key])
            for token in ([part.strip()] if "@" in part else split_spoken_names(part))
            if token and normalize_spoken_name(token) not in names
        ]
        fields[key] = ", ".join(left)
    if address.casefold() not in fields[role].casefold():
        fields[role] = f"{fields[role]}, {address}".strip(", ")
    return fields


def use_settled(
    fields: dict[str, str], people: dict[str, dict[str, Any]], connected: set[str]
) -> dict[str, str]:
    """The call with everyone this chat already settled addressed, so nobody is asked twice."""
    for role, keys in _ROLE_FIELDS.items():
        for name in draft_names({key: fields[key] for key in keys}):
            one = people.get(normalize_spoken_name(name))
            if one and (not one["connection"] or one["email"].casefold() in connected):
                key = frozenset({normalize_spoken_name(name)})
                fields = _addressed(fields, role, key, one["email"])
    return fields


def without_addresses(person: PersonLookup) -> dict[str, Any]:
    """A refusal never carries an email address: One could pass it back as the owner's pick.

    The first letter and the domain are enough for the owner to tell two mailboxes apart.
    """
    facts = person.public()
    if person.choices:
        hints = mailbox_hints(choice.get("email", "") for choice in person.choices)
        facts["choices"] = [
            {"name": choice["name"], **({"mailbox_hint": hint} if hint else {})}
            for choice, hint in zip(person.choices, hints, strict=True)
        ]
    return facts


def number_choices(
    context: Any,
    owner: str,
    rows: list[dict[str, Any]],
    people: list[PersonLookup],
    fields: dict[str, str],
    roles: dict[str, str] | None = None,
) -> tuple[list[dict[str, Any]], set[str]]:
    """The people as shown to One with every choice numbered, and whose choices those are.

    A choice keeps its number for as long as it is offered. ``roles`` places people the call
    gave only an address for.
    """
    roles = {
        **(roles or {}),
        **{
            normalize_spoken_name(name): role
            for role, keys in reversed(_ROLE_FIELDS.items())
            for name in draft_names({key: fields[key] for key in keys})
        },
    }
    before = _entries(context, owner)
    known = {(*_group(entry), entry["ref"]): entry for entry in before}
    used = max((entry["number"] for entry in before), default=0)
    entries = [entry for entry in before if entry.get("chosen")]
    refs = [(ref, _choice(row)) for row in rows if (ref := choice_ref(owner, row))]
    views, numbered = [], set()

    def offer(group: tuple[str, str], name: str, ref: str, **kept: str) -> int:
        nonlocal used
        entry = known.get((*group, ref))
        if entry is None:
            used += 1
            entry = {"number": used, "ref": ref, "name": name, "role": group[0]}
            entry |= {"turn": _turn(context), **kept}
        # First offered in ``turn``, and put to the owner again now. A yes answers the last time.
        entry = {**entry, "asked": _turn(context)}
        entries.append(entry)
        return int(entry["number"])

    for person in people:
        view, key = without_addresses(person), "choices"
        found = list(person.choices)
        if not found:
            key = "suggestions"
            found = [one for one in person.suggestions if one.get("source") == CONNECTIONS]
        matches = [
            [ref for ref, row in refs if all(row.get(k) == one.get(k) for k in fields_of)]
            for one in found
            for fields_of in [("name", "email") if key == "choices" else ("name",)]
        ]
        role = roles.get(normalize_spoken_name(person.name), "to")
        # Each number must mean exactly one connection, or none are numbered.
        if len(found) > 1 and all(len(match) == 1 for match in matches):
            group = (role, normalize_spoken_name(person.name))
            for shown, [ref] in zip(view[key], matches, strict=False):
                shown["number"] = offer(group, person.name, ref)
            numbered.add(normalize_spoken_name(person.name))
        for shown, row in zip(view.get("past_addresses", ()), person.history, strict=True):
            group = (role, normalize_spoken_name(person.name))
            kept = {"email": row["email"], "shown": row["name"], "source": row["source"]}
            shown["number"] = offer(group, person.name, address_ref(row["email"]), **kept)
        views.append(view)
    _save(context, owner, entries)
    return views, numbered


def draft_names(fields: dict[str, str]) -> list[str]:
    """The people named in the call; addresses and choice refs are not names."""
    tokens = [
        name
        for keys in _ROLE_FIELDS.values()
        for key in keys
        for part in fields.get(key, "").split(";")
        for name in split_spoken_names(part)
    ]
    return [token for token in tokens if "@" not in token]


__all__ = [
    "close_offer",
    "draft_names",
    "number_choices",
    "offered_source",
    "offers_choices",
    "open_offer",
    "settled_names",
    "take_choices",
    "taken_addresses",
    "use_settled",
    "without_addresses",
]
