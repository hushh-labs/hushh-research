"""The numbered recipient choices an email draft is waiting on, and which one the owner took.

A refusal never carries an address, and nothing One is told may stand in for the owner's
own pick. So the choices One reads out are numbered and kept here, as opaque refs with no
address, and a number or ref opens a draft only when a later message from the owner takes
that choice. Kept with One's private facts, bound to the owner and the conversation.
"""

from __future__ import annotations

import re
import time
from typing import Any

from hushh_mcp.one_adk.contacts_tool import mailbox_hint
from hushh_mcp.one_adk.email_draft_choices import RecipientPick, choice_ref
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
    return [dict(entry) for entry in held["entries"]]


def _save(context: Any, owner: str, entries: list[dict[str, Any]]) -> None:
    held = {
        "binding": _binding(context, owner),
        "expires_at": time.time() + _TTL_SECONDS,
        "entries": entries,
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


def _named(entry: dict[str, Any], text: str) -> bool:
    return f" {_group(entry)[1]} " in f" {normalize_spoken_name(text)} "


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
    # Someone who is no longer a connection is no longer a choice.
    entries = [entry for entry in _entries(context, owner) if entry["ref"] in shown]
    offered = {key: e for e in reversed(entries) for key in (str(e["number"]), e["ref"])}
    text = "\n".join(current_user_messages(context))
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
        group: [e for e in peers if _taken(e, peers, shown, text, only_list=single)]
        for group, peers in groups.items()
    }
    taken: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for group, peers in groups.items():
        mine = [e for e in peers if e in named and e["turn"] != _turn(context)]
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
        # is asked about again.
        peers = groups[_group(entry)]
        mine = [peer for peer in peers if peer in named]
        full = [normalize_spoken_name(shown[peer["ref"]]["name"]) for peer in peers]
        apart = full.count(normalize_spoken_name(shown[entry["ref"]]["name"])) == 1
        alone = len(mine) == 1 and apart and not said_by[_group(entry)]
        if entry["role"] == "to" and (alone or (everyone and len(mine) == len(peers))):
            rest.append(entry["ref"])
        else:
            fields[entry["role"]] = f"{fields[entry['role']]}, {entry['name']}".strip(", ")
    fields["recipient_choices"] = ",".join(dict.fromkeys(rest))

    passed = {normalize_spoken_name(name) for name in draft_names(fields)}
    picks = []
    for entry in entries:
        choice = shown[entry["ref"]]
        names = frozenset({_group(entry)[1], normalize_spoken_name(choice["name"])})
        if entry.get("chosen") and (entry in named or names & passed):
            picks.append(RecipientPick(entry["role"], names, entry["ref"]))
            if "email" not in choice:
                entry["chosen"] = False  # They need an address from the owner instead.
    _save(context, owner, entries)
    return fields, picks


def _hints(choices: tuple[dict[str, str], ...]) -> list[str]:
    """One hint per mailbox, a little longer when two would read the same."""
    hints = [mailbox_hint(c["email"]) if c.get("email") else "" for c in choices]
    return [
        f"{c['email'][0]}…{c['email'].rpartition('@')[0][-2:]} ({c['email'].rpartition('@')[2]})"
        if hint and hints.count(hint) > 1
        else hint
        for c, hint in zip(choices, hints, strict=True)
    ]


def without_addresses(person: PersonLookup) -> dict[str, Any]:
    """A refusal never carries an email address: One could pass it back as the owner's pick.

    The first letter and the domain are enough for the owner to tell two mailboxes apart.
    """
    facts = person.public()
    if person.choices:
        facts["choices"] = [
            {"name": choice["name"], **({"mailbox_hint": hint} if hint else {})}
            for choice, hint in zip(person.choices, _hints(person.choices), strict=True)
        ]
    return facts


def number_choices(
    context: Any,
    owner: str,
    rows: list[dict[str, Any]],
    people: list[PersonLookup],
    fields: dict[str, str],
) -> tuple[list[dict[str, Any]], set[str]]:
    """The people as shown to One with every choice numbered, and whose choices those are.

    A choice keeps its number for as long as it is offered.
    """
    roles = {
        normalize_spoken_name(name): role
        for role, keys in reversed(_ROLE_FIELDS.items())
        for name in draft_names({key: fields[key] for key in keys})
    }
    before = _entries(context, owner)
    known = {(*_group(entry), entry["ref"]): entry for entry in before}
    used = max((entry["number"] for entry in before), default=0)
    entries = [entry for entry in before if entry.get("chosen")]
    refs = [(ref, _choice(row)) for row in rows if (ref := choice_ref(owner, row))]
    views, numbered = [], set()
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
            for shown, [ref] in zip(view[key], matches, strict=False):
                group = (role, normalize_spoken_name(person.name))
                entry = known.get((*group, ref))
                if entry is None:
                    used += 1
                    entry = {
                        "number": used,
                        "ref": ref,
                        "name": person.name,
                        "role": role,
                        "turn": _turn(context),
                    }
                entries.append(entry)
                shown["number"] = entry["number"]
            numbered.add(normalize_spoken_name(person.name))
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
    "offers_choices",
    "open_offer",
    "settled_names",
    "take_choices",
    "without_addresses",
]
