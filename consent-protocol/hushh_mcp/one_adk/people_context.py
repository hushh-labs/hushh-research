"""Where a people lookup may look in this chat, and who this chat has already settled.

Calendar, Email, Information requests and people questions all build their lookup from
``reach``, so the owner's limits, the order of the sources and the answer do not depend on
which tool or model is used.

A person counts as settled only after the owner gave or took their address for a real task.
The record lives in the owner's encrypted session, bound to one owner and conversation.
"""

from __future__ import annotations

import time
from typing import Any

from hushh_mcp.one_adk.email_draft_recipients import _usable_address
from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.person_history import past_addresses
from hushh_mcp.one_adk.person_lookup import owner_named, owner_said, search_scope
from hushh_mcp.one_adk.private_chat_state import read_private, write_private
from hushh_mcp.services.connect_person_ref import chat_digest
from hushh_mcp.services.spoken_name_resolver import normalize_spoken_name

_SETTLED = "people_settled"
_TTL_SECONDS = 24 * 60 * 60
_MAX_PEOPLE = 20


def _binding(context: Any, owner: str) -> list[str]:
    return [owner, str(context.state.get("hussh:conversation_id") or "")]


def _entries(context: Any, owner: str) -> list[dict[str, Any]]:
    held = read_private(context.state.get, _SETTLED)
    if not isinstance(held, dict) or held.get("binding") != _binding(context, owner):
        return []
    now = time.time()
    return [one for one in held["people"] if float(one.get("expires_at") or 0) > now]


def remember_person(
    context: Any,
    owner: str,
    said: str,
    address: str,
    name: str = "",
    *,
    connection: bool = False,
    person_ref: str = "",
) -> None:
    """Keep the address the owner gave or took for this name. The newest answer wins.

    ``connection`` marks an address that is good only while that connection is active.
    """
    key = normalize_spoken_name(said)
    if not key or "@" in said or not _usable_address(address):
        return
    kept = [one for one in _entries(context, owner) if one["key"] != key]
    entry = {
        "key": key,
        "name": name or said,
        "email": address,
        "connection": connection,
        **({"person_ref": person_ref} if connection and person_ref else {}),
        "expires_at": time.time() + _TTL_SECONDS,
    }
    held = {"binding": _binding(context, owner), "people": [*kept, entry][-_MAX_PEOPLE:]}
    write_private(context.state, _SETTLED, held)


async def message_target(context: Any, owner: str, said: str) -> tuple[str, str] | None:
    """Bind a known guest to a current connection. A mismatch forbids fuzzy fallback."""
    from hushh_mcp.one_adk.person_lookup import active_connections

    key = normalize_spoken_name(said)
    if not key or context.state.get(STATE_EXECUTION_SURFACE) != "typed_chat":
        return None
    people = _entries(context, owner)
    held = [p for p in people if key == p["key"]] or [
        p for p in people if key == normalize_spoken_name(p["name"])
    ]
    if not held:
        return None
    if len({p["email"].casefold() for p in held}) != 1:
        return ("", "")
    person = held[-1]
    if not person["connection"] and search_scope(context) in {"connections", "mutuals"}:
        return ("", "")
    rows = await active_connections(owner, fresh=True)
    if rows is None:
        raise ValueError("connections unavailable")
    matches = [
        row for row in rows if str(row.get("email") or "").casefold() == person["email"].casefold()
    ]
    if len(matches) != 1:
        return ("", "")
    row = matches[0]
    ref = str(row.get("publicPersonRef") or "").strip()
    label = str(row.get("displayName") or "").strip()
    if not ref or not label or (person.get("person_ref") and ref != person["person_ref"]):
        return ("", "")
    if normalize_spoken_name(label) != normalize_spoken_name(person["name"]):
        return ("", "")
    return ref, label


def settled_people(context: Any, owner: str) -> dict[str, dict[str, Any]]:
    """The people settled in this chat, by the name the owner used for them."""
    scope = search_scope(context)
    return {
        one["key"]: {key: one[key] for key in ("name", "email", "connection")}
        for one in _entries(context, owner)
        if one["connection"] or scope not in {"connections", "mutuals"}
    }


def reach(
    context: Any, owner: str, names: list[str], *, relationship: bool = False
) -> dict[str, Any]:
    """The owner's limits and own sources, as the arguments ``lookup_people`` takes."""
    scope = search_scope(context)
    settled = settled_people(context, owner)
    if relationship:
        # An address used for a meeting or draft establishes a recipient only.
        # Connection choices are checked against the current roster in lookup_people.
        settled = {key: one for key, one in settled.items() if one["connection"]}
    named = set(owner_named(context, names))
    typed = context.state.get(STATE_EXECUTION_SURFACE) == "typed_chat"
    conversation = str(context.state.get("hussh:conversation_id") or "").strip()

    async def history(wanted: list[str]) -> dict[str, list[dict[str, str]]]:
        return await past_addresses(context, owner, [name for name in wanted if name in named])

    return {
        "directory_names": owner_said(context, names),
        "mutuals_only": scope == "mutuals",
        # Someone who asked to keep to their connections did not ask for old meetings either.
        "history": history if named and scope in {"anywhere", "no_directory"} else None,
        "settled": settled,
        "chat": chat_digest(conversation) if typed and conversation else "",
    }


__all__ = ["reach", "remember_person", "settled_people"]
