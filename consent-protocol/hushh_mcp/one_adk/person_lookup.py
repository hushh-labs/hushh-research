"""One answer per named person, shared by Calendar, Email, Location and People reads.

Every requested name gets exactly one status. Nothing here chooses between two
people, invents an address, or writes the sentence One says:

- ``matched_unique``: exactly one active connection.
- ``ambiguous``: several active connections, every one returned as a choice.
- ``discoverable_unconnected``: on Hussh, not an active connection. Name and
  relationship only; the directory's contact details are never returned.
- ``address_from_history``: nobody above, but the owner's own meetings, mail or
  contacts hold an address for this name. A suggestion, never a recipient.
- ``similar_name_needs_clarification``: only a different spelling was found.
- ``not_found``: every source in ``searched`` answered and held no match.
- ``search_unavailable_or_timeout``: a source failed, so absence is unknown.

Sources are asked in one order, whatever the surface or model: people already
settled in this chat, active connections, people on Hussh (those with a mutual
connection first), then addresses in the owner's own accounts. An earlier source that
answers is never overridden by a later one.

Each source is in exactly one place. ``searched`` answered, so nothing found
there is a real absence. ``unavailable`` failed. ``unchecked`` was not asked,
because the owner limited the search or did not say the name.

The active connections are the owner's own, so their addresses may be shown to
the owner as choices. The Location review resolves people in the app with the
same status names (``hushh-webapp/lib/agent/location-people-resolution.ts``).
"""

from __future__ import annotations

import asyncio
import logging
import re
from collections.abc import Awaitable, Callable, Collection
from dataclasses import dataclass, field, replace
from typing import Any, Literal

from hushh_mcp.services.phonetic_person_matcher import is_definite_name_match, rank_candidates
from hushh_mcp.services.spoken_name_resolver import normalize_spoken_name

logger = logging.getLogger(__name__)

PersonStatus = Literal[
    "matched_unique",
    "ambiguous",
    "discoverable_unconnected",
    "address_from_history",
    "similar_name_needs_clarification",
    "not_found",
    "search_unavailable_or_timeout",
]
CONNECTIONS = "connections"
DIRECTORY = "people_on_hussh"
THIS_CHAT = "this_chat"
SearchScope = Literal["anywhere", "connections", "mutuals", "no_directory"]
PeopleScope = Literal[SearchScope, "inherit"]
# Reads the owner's own accounts for the names nobody else settled.
History = Callable[[list[str]], Awaitable[dict[str, list[dict[str, str]]]]]

MAX_CHOICES = 10
_MAX_SUGGESTIONS = 5
_MAX_DIRECTORY_NAMES = 10
_DIRECTORY_PAGE = 8
_ROSTER_TIMEOUT_SECONDS = 8
_DIRECTORY_TIMEOUT_SECONDS = 4
_RELATIONSHIPS = frozenset({"connected", "pending_incoming", "pending_outgoing", "none"})


@dataclass(frozen=True)
class PersonLookup:
    """What one spoken name resolved to. ``address`` is for the server, not the model.

    A directory match or suggestion also keeps the directory's own ``person_ref`` and the
    ``card`` a connection request is sent from (``people_offers``). ``public()`` always leaves
    both out, so they never reach the model or a log.
    """

    name: str
    status: PersonStatus
    matched_name: str = ""
    address: str | None = None
    choices: tuple[dict[str, str], ...] = ()
    omitted_choices: int = 0
    directory: tuple[dict[str, Any], ...] = ()
    suggestions: tuple[dict[str, Any], ...] = ()
    # Addresses from the owner's own accounts, each with its source. Never settled by itself,
    # and never in ``public()``: One reads a hint and an opaque reference in their place.
    history: tuple[dict[str, str], ...] = ()
    # Set when this chat had already settled the person.
    origin: str = ""
    searched: tuple[str, ...] = (CONNECTIONS,)
    unavailable: tuple[str, ...] = ()
    unchecked: tuple[str, ...] = ()
    # Suppressing a near match must never make a request eligible for automatic approval.
    needs_review: bool = False

    def public(self) -> dict[str, Any]:
        """The model-facing facts. Empty fields are left out."""
        result: dict[str, Any] = {"name": self.name, "status": self.status}
        if self.matched_name:
            result["matched_name"] = self.matched_name
            if self.address is None:
                result["email_missing"] = True
        if self.choices:
            result["choices"] = [dict(choice) for choice in self.choices]
        if self.omitted_choices:
            result["omitted_choices"] = self.omitted_choices
        if self.directory:
            result["directory_matches"] = [_without_ref(item) for item in self.directory]
        if self.suggestions:
            result["suggestions"] = [_without_ref(item) for item in self.suggestions]
        if self.history:
            from hushh_mcp.one_adk.person_history import shown_rows

            result["past_addresses"] = shown_rows(self.history)
        result["searched"] = list(self.searched)
        if self.unavailable:
            result["unavailable"] = list(self.unavailable)
        if self.unchecked:
            result["unchecked"] = list(self.unchecked)
        return result

    def private(self) -> dict[str, Any]:
        """The same facts with the suggested addresses, for the server's own checks only."""
        history = {"past_addresses": [dict(item) for item in self.history]} if self.history else {}
        return {**self.public(), **history}


@dataclass(frozen=True)
class _Directory:
    status: Literal["observed", "unavailable", "not_checked"]
    people: tuple[dict[str, Any], ...] = field(default=())


def _without_ref(item: dict[str, Any]) -> dict[str, Any]:
    return {key: value for key, value in item.items() if key not in {"person_ref", "card"}}


def _choice(row: dict[str, Any]) -> dict[str, str]:
    from hushh_mcp.one_adk.email_draft_recipients import _shown_name, _usable_address

    address = _usable_address(row.get("email"))
    return {"name": _shown_name(row), **({"email": address} if address else {})}


def _only_one_letter_apart(spoken: str, display_name: str) -> bool:
    """Whether a match rests on one extra letter: "Nali" for "Nalia", "Mari" for "Maria".

    A short form drops more than that ("Ros" for "Rosalind"). One letter is
    usually another name or a typo, so it is asked about and never assumed.
    """
    words = normalize_spoken_name(display_name).split()
    return any(
        said not in words
        and not any(word.startswith(said) and len(word) - len(said) > 1 for word in words)
        for said in normalize_spoken_name(spoken).split()
    )


def is_same_name(spoken: str, display_name: str) -> bool:
    """The one rule for treating a spoken name as this person without asking."""
    return bool(is_definite_name_match(spoken, display_name)) and not _only_one_letter_apart(
        spoken, display_name
    )


def match_connection(rows: list[dict[str, Any]], name: str) -> PersonLookup:
    """Match one name against the active roster only. Rows sharing a mailbox count once."""
    from hushh_mcp.one_adk.email_draft_recipients import _holds_address, _one_per_mailbox

    # A display name holding an address is no name: a word of it must never match.
    named = [row for row in rows if not _holds_address(str(row.get("displayName") or ""))]
    definite = _one_per_mailbox(
        [row for row in named if is_definite_name_match(name, str(row.get("displayName") or ""))],
        name,
    )
    if len(definite) == 1 and is_same_name(name, str(definite[0].get("displayName") or "")):
        choice = _choice(definite[0])
        return PersonLookup(
            name, "matched_unique", matched_name=choice["name"], address=choice.get("email")
        )
    if len(definite) > 1:
        shown = definite[:MAX_CHOICES]
        return PersonLookup(
            name,
            "ambiguous",
            choices=tuple(_choice(row) for row in shown),
            omitted_choices=len(definite) - len(shown),
        )
    near = rank_candidates(name, named, limit=_MAX_SUGGESTIONS)
    suggestions = tuple(
        {"name": item.display_name, "source": CONNECTIONS} for item in near if item.display_name
    )
    if suggestions:
        return PersonLookup(name, "similar_name_needs_clarification", suggestions=suggestions)
    return PersonLookup(name, "not_found")


def _read_directory(owner: str, name: str, chat: str = "") -> _Directory:
    """One owner-signed, name-only directory page. No address is kept, and nothing public names the account.

    With ``chat`` the hub also returns what a profile card needs for that chat.
    """
    from hushh_mcp.services.connect_person_ref import card_read
    from hushh_mcp.services.pod_command_reads import MetadataCommandReadOptions
    from hushh_mcp.services.pod_information_discovery import private_information_discovery

    discovery = private_information_discovery(owner)
    if discovery is None:
        return _Directory("not_checked")
    options = MetadataCommandReadOptions(
        kind="directory", query=name, reference=card_read(chat), limit=_DIRECTORY_PAGE
    )
    result = discovery.client.read("command", owner, command=options.model_dump(mode="json"))
    page = result["projection"]
    if page["status"] != "observed":
        return _Directory("unavailable")
    accounts = {
        seen.get("reference"): str(seen.get("id") or "")
        for seen in result.get("observations") or ()
        if seen.get("kind") == "person"
    }
    people = []
    for item in page["items"][:_DIRECTORY_PAGE]:
        shown = str(item.get("name") or "").strip()
        if not shown or "@" in shown or not shown.isprintable() or len(shown) > 256:
            continue
        relationship = item.get("relationship")
        people.append(
            {
                "name": shown,
                "relationship": relationship if relationship in _RELATIONSHIPS else "unknown",
                **_mutuals(item.get("mutualConnections")),
                **({"person_ref": ref} if (ref := accounts.get(item.get("reference"))) else {}),
                **({"card": card} if isinstance(card := item.get("connect"), dict) else {}),
            }
        )
    return _Directory("observed", tuple(people))


def _mutuals(count: Any) -> dict[str, int]:
    known = isinstance(count, int) and not isinstance(count, bool) and count >= 0
    return {"mutual_connections": count} if known else {}


def _only_mutuals(found: _Directory) -> _Directory:
    """The people the owner shares a connection with, for an owner who asked for only those."""
    if found.people and not any("mutual_connections" in p for p in found.people):
        return _Directory("unavailable")  # Not told who is a mutual, so nobody can be ruled out.
    return replace(found, people=tuple(p for p in found.people if p.get("mutual_connections")))


def _with_directory(roster: PersonLookup, found: _Directory) -> PersonLookup:
    if found.status == "not_checked":
        return replace(roster, unchecked=(DIRECTORY,))
    if found.status == "unavailable":
        # A near spelling is still worth asking about; "not found" would be a claim.
        status: PersonStatus = (
            "search_unavailable_or_timeout" if roster.status == "not_found" else roster.status
        )
        return PersonLookup(
            roster.name, status, suggestions=roster.suggestions, unavailable=(DIRECTORY,)
        )
    searched = (CONNECTIONS, DIRECTORY)
    exact = tuple(
        sorted(
            (p for p in found.people if is_same_name(roster.name, p["name"])),
            key=lambda p: not p.get("mutual_connections"),
        )
    )
    if exact:
        return PersonLookup(
            roster.name,
            "discoverable_unconnected",
            directory=exact[:_MAX_SUGGESTIONS],
            needs_review=bool(roster.suggestions),
            searched=searched,
        )
    known = {normalize_spoken_name(item["name"]) for item in roster.suggestions}
    near = tuple(
        {**p, "source": DIRECTORY}
        for p in found.people
        if normalize_spoken_name(p["name"]) not in known
    )
    suggestions = (*roster.suggestions, *near)[:_MAX_SUGGESTIONS]
    return PersonLookup(
        roster.name,
        "similar_name_needs_clarification" if suggestions else "not_found",
        suggestions=suggestions,
        searched=searched,
    )


async def _directory(owner: str, name: str, chat: str = "") -> _Directory:
    try:
        async with asyncio.timeout(_DIRECTORY_TIMEOUT_SECONDS):
            return await asyncio.to_thread(_read_directory, owner, name, chat)
    except Exception as exc:  # noqa: BLE001 - an outage is reported, never read as absence
        logger.info("one.person_lookup.directory outcome=unavailable error=%s", type(exc).__name__)
        return _Directory("unavailable")


async def search_directory_for(
    results: list[PersonLookup],
    *,
    owner: str,
    directory_names: Collection[str],
    mutuals_only: bool = False,
    chat: str = "",
) -> list[PersonLookup]:
    """Check the directory for the permitted names the roster did not settle."""
    allowed = {normalize_spoken_name(name) for name in directory_names}
    unsettled = [
        index
        for index, item in enumerate(results)
        if item.status in {"not_found", "similar_name_needs_clarification"}
    ]
    pending = [
        index
        for index in unsettled
        if normalize_spoken_name((item := results[index]).name) in allowed
        and 3 <= len(item.name) <= 160
        and item.name.isprintable()
        and any(char.isalpha() for char in item.name)
    ][:_MAX_DIRECTORY_NAMES]
    found = await asyncio.gather(
        *(_directory(owner, results[index].name, chat) for index in pending)
    )
    merged = list(results)
    for index in set(unsettled) - set(pending):
        merged[index] = replace(merged[index], unchecked=(DIRECTORY,))
    for index, directory in zip(pending, found, strict=True):
        if mutuals_only:
            directory = _only_mutuals(directory)
        merged[index] = _with_directory(merged[index], directory)
    return merged


def _with_history(
    results: list[PersonLookup], found: dict[str, list[dict[str, str]]]
) -> list[PersonLookup]:
    """Add the owner's own past addresses to everyone who still has none."""
    merged = []
    for item in results:
        rows = tuple(found.get(item.name) or ())
        if not rows or item.address is not None or item.status == "ambiguous":
            merged.append(item)
        elif item.status == "similar_name_needs_clarification" and (
            same := tuple(
                row for row in rows if is_same_name(item.name, str(row.get("name") or ""))
            )
        ):
            # A mailbox remains a question, even when its spelling is exact.
            merged.append(
                replace(item, status="address_from_history", history=same, suggestions=())
            )
        elif item.status in {"not_found", "search_unavailable_or_timeout"}:
            merged.append(replace(item, status="address_from_history", history=rows))
        else:
            merged.append(replace(item, history=rows))
    return merged


async def active_connections(owner: str, *, fresh: bool = False) -> list[dict[str, Any]] | None:
    """The owner's active roster, or None when it could not be read."""
    from hushh_mcp.one_adk import email_draft_recipients

    try:
        async with asyncio.timeout(_ROSTER_TIMEOUT_SECONDS):
            if fresh:
                from hushh_mcp.services.pod_information_discovery import (
                    private_information_discovery,
                )

                if discovery := private_information_discovery(owner):
                    return await asyncio.to_thread(
                        discovery.list_connections, user_id=owner, fresh=True
                    )
            return await asyncio.to_thread(email_draft_recipients._active_connections, owner)
    except Exception as exc:  # noqa: BLE001 - an outage is reported, never read as absence
        logger.warning("one.person_lookup outcome=unavailable error=%s", type(exc).__name__)
        return None


_UNREAD: Any = object()


async def lookup_people(
    owner: str,
    names: list[str],
    *,
    directory_names: Collection[str] = (),
    rows: list[dict[str, Any]] | None = _UNREAD,
    mutuals_only: bool = False,
    history: History | None = None,
    settled: dict[str, dict[str, Any]] | None = None,
    chat: str = "",
) -> list[PersonLookup]:
    """One result per distinct name, in the order said, from one roster read.

    ``directory_names`` are the names that may be searched outside the owner's
    connections; callers pass only names the owner said (``owner_said``). Pass
    ``rows`` when the roster was already read (None means it could not be).
    ``settled`` are the people this chat already settled and ``history`` reads the owner's
    own accounts. ``chat`` is the chat a profile card would be shown in.
    ``people_context.reach`` gives every surface the same of each.
    """
    distinct = {normalize_spoken_name(name): name.strip() for name in reversed(names)}
    distinct.pop("", None)
    wanted = list(reversed(distinct.values()))
    if not wanted:
        return []
    held = {name: (settled or {}).get(normalize_spoken_name(name)) for name in wanted}
    if rows is _UNREAD:
        # Owner-supplied task recipients need no roster. A previously connected
        # person, on the other hand, must still be an active connection.
        needs_roster = any(not one or one["connection"] for one in held.values())
        rows = await active_connections(owner) if needs_roster else []
    connected = {str(row.get("email") or "").casefold() for row in rows or () if row}
    kept = {
        name: PersonLookup(
            name,
            "matched_unique",
            matched_name=one["name"],
            address=one["email"],
            origin="" if one["connection"] else THIS_CHAT,
            searched=(CONNECTIONS,) if one["connection"] else (THIS_CHAT,),
        )
        for name, one in held.items()
        if one and (not one["connection"] or one["email"].casefold() in connected)
    }
    fresh = [name for name in wanted if name not in kept]

    async def past(names: list[str]) -> dict[str, list[dict[str, str]]]:
        return await history(names) if history is not None and names else {}

    if not fresh:
        results = []
    elif rows is None:
        results = [
            PersonLookup(
                name,
                "search_unavailable_or_timeout",
                searched=(),
                unavailable=(CONNECTIONS,),
                unchecked=(DIRECTORY,),
            )
            for name in fresh
        ]
    else:
        known = rows
        results = await asyncio.to_thread(lambda: [match_connection(known, n) for n in fresh])
        open_names = [r.name for r in results if r.address is None and r.status != "ambiguous"]
        from hushh_mcp.one_adk.agui_turn_timing import turn_stage

        with turn_stage("people_lookup"):
            results, found = await asyncio.gather(
                search_directory_for(
                    results,
                    owner=owner,
                    directory_names=directory_names,
                    mutuals_only=mutuals_only,
                    chat=chat,
                ),
                past(open_names),
            )
        results = _with_history(results, found)
    by_name = kept | {item.name: item for item in results}
    results = [by_name[name] for name in wanted]
    counts: dict[str, int] = {}
    for item in results:
        counts[item.status] = counts.get(item.status, 0) + 1
    # Counts and fixed codes only. Names, addresses and queries are never logged.
    logger.info(
        "one.person_lookup outcome=checked %s",
        " ".join(f"{status}={count}" for status, count in sorted(counts.items())),
    )
    return results


# One reads the owner's request in context; the typed decision and a fail-closed
# narrowing floor from the owner's own words both feed ``search_scope``. The word
# floor can only narrow a search and can never lift an active restriction.
_SCOPE = "people_search_scope"
_SCOPE_LIFT = "people_search_scope_lift"
_OWN_PEOPLE = r"(?:connections?|connected|mutuals?|my network)"
_CLAUSE = re.compile(r"[.,;!?\n]+|\bbut\b", re.IGNORECASE)
_PAST_THEM = rf"(?:outside|beyond|other than)\b.{{0,12}}\b{_OWN_PEOPLE}\b"
_ELSEWHERE = re.compile(
    rf"\b(?:directory|{_PAST_THEM}|(?:all of|everyone on|(?:on|in|across) all) hussh\b)",
    re.IGNORECASE,
)
_NEGATED = re.compile(
    r"\b(?:no|not|none|nobody|never|neither|nor|without|skip\w*|avoid\w*|exclud\w+|ignor\w+|leave"
    r"|except|stop|cannot|dont|\w+n['’]t|mat|nahi|bina)\b",
    re.IGNORECASE,
)
_LOOK_THERE = re.compile(
    rf"\b(?:search|check|look|try|use|find|include|ask|see|in|from|through|via|also)\b"
    rf".{{0,40}}\b(?:directory|hussh)\b|\bdirectory (?:too|also|as well|please|is fine|is ok)\b"
    rf"|\b{_PAST_THEM}",
    re.IGNORECASE,
)
_NOT_ONLY = re.compile(rf"\bnot (?:just|only)\b.{{0,24}}\b{_OWN_PEOPLE}\b", re.IGNORECASE)
_ONLY_THERE = re.compile(
    rf"\b(?:only|just|sirf|bas)\b.{{0,40}}\b{_OWN_PEOPLE}\b"
    rf"|\b{_OWN_PEOPLE}\b.{{0,12}}\b(?:only|alone|hi)\b",
    re.IGNORECASE,
)
_MUTUAL = re.compile(r"\bmutuals?\b", re.IGNORECASE)
_NARROW_SCOPES: tuple[SearchScope, ...] = ("connections", "mutuals", "no_directory")
_MAX_LIFTED_IDS = 32


def _scope_binding(context: Any) -> list[str]:
    from hushh_mcp.one_adk.state_keys import STATE_USER_ID

    return [str(context.state.get(key) or "") for key in (STATE_USER_ID, "hussh:conversation_id")]


def _held_record(context: Any, key: str) -> dict[str, Any]:
    from hushh_mcp.one_adk.private_chat_state import read_private

    if context is None:
        return {}
    held = read_private(context.state.get, key)
    return held if isinstance(held, dict) and held.get("binding") == _scope_binding(context) else {}


def _held_scope(context: Any) -> dict[str, Any]:
    return _held_record(context, _SCOPE)


def _held_lift(context: Any) -> dict[str, Any]:
    return _held_record(context, _SCOPE_LIFT)


def _stored_scope(held: dict[str, Any]) -> SearchScope:
    if not held:
        return "anywhere"
    scope = held.get("scope")
    if scope == "mutuals":
        return "mutuals"
    if scope == "no_directory":
        return "no_directory"
    # An unknown stored limit must never expand the owner's search.
    return "connections"


def _intersect_scopes(first: SearchScope, second: SearchScope) -> SearchScope:
    """Combine two search limits fail-closed. Distinct limits intersect to active connections."""
    if first == "anywhere":
        return second
    if second == "anywhere" or first == second:
        return first
    # Mutuals need the directory, while no_directory allows private history.
    # The safe intersection of distinct restrictions is the active roster.
    return "connections"


def _clause_narrowing(clause: str) -> SearchScope | None:
    """Fail-closed narrowing floor for one owner clause. Only narrows; never lifts."""
    rest = _NOT_ONLY.sub(" ", clause)
    if elsewhere := _ELSEWHERE.search(rest):
        ruled_out = _NEGATED.search(rest[: elsewhere.start()])
        if _LOOK_THERE.search(rest) and not ruled_out:
            return None
        # "No directory" rules out other people on Hussh, not the owner's own past meetings.
        directory_only = elsewhere.group().casefold() == "directory"
        return "no_directory" if directory_only and not _ONLY_THERE.search(rest) else "connections"
    if _ONLY_THERE.search(rest):
        return "mutuals" if _MUTUAL.search(rest) else "connections"
    return None


def _text_narrowing(text: str) -> SearchScope | None:
    scope: SearchScope = "anywhere"
    for clause in _CLAUSE.split(text):
        clause_scope = _clause_narrowing(clause)
        if clause_scope is not None:
            scope = _intersect_scopes(scope, clause_scope)
    return None if scope == "anywhere" else scope


def _messages_narrowing(messages: Collection[str]) -> SearchScope | None:
    scope: SearchScope = "anywhere"
    for text in messages:
        narrowed = _text_narrowing(text)
        if narrowed is not None:
            scope = _intersect_scopes(scope, narrowed)
    return None if scope == "anywhere" else scope


def _owner_turns(context: Any) -> list[tuple[str | None, str]]:
    from hushh_mcp.agents.calendar.request_scope import (
        _extract_user_content_text,
        current_user_messages,
    )

    if context is None:
        return []
    invocation = getattr(context, "invocation_id", None)
    current = current_user_messages(context)
    turns: list[tuple[str | None, str]] = []
    for event in getattr(getattr(context, "session", None), "events", None) or []:
        if getattr(event, "author", None) != "user":
            continue
        event_turn = getattr(event, "invocation_id", None)
        if current and invocation is not None and event_turn == invocation:
            continue
        text = _extract_user_content_text(getattr(event, "content", None))
        if text:
            turns.append((event_turn, text))
    for text in current:
        turns.append((invocation, text))
    return turns


def _prior_turn_ids(context: Any, lift: dict[str, Any]) -> list[str]:
    turn = getattr(context, "invocation_id", None)
    seen: list[str] = [
        tid for tid in lift.get("lifted_ids") or () if isinstance(tid, str) and tid and tid != turn
    ]
    for event in getattr(getattr(context, "session", None), "events", None) or []:
        if getattr(event, "author", None) != "user":
            continue
        event_turn = getattr(event, "invocation_id", None)
        if (
            isinstance(event_turn, str)
            and event_turn
            and event_turn != turn
            and event_turn not in seen
        ):
            seen.append(event_turn)
    return seen[-_MAX_LIFTED_IDS:]


def _word_floor(context: Any) -> tuple[SearchScope, str | None]:
    turns = _owner_turns(context)
    if not turns:
        return "anywhere", None
    lift = _held_lift(context)
    lifted_turn = lift.get("turn")
    if isinstance(lifted_turn, str) and lifted_turn:
        for index, (turn_id, _text) in enumerate(turns):
            if turn_id == lifted_turn:
                turns = turns[index:]
                break
        else:
            lifted_ids = {
                tid for tid in lift.get("lifted_ids") or () if isinstance(tid, str) and tid
            }
            turns = [(tid, txt) for tid, txt in turns if tid is None or tid not in lifted_ids]
    scope: SearchScope = "anywhere"
    narrow_turn: str | None = None
    for turn_id, text in turns:
        narrowed = _text_narrowing(text)
        if narrowed is not None:
            scope = _intersect_scopes(scope, narrowed)
            narrow_turn = turn_id
    return scope, narrow_turn


def _store_narrow_scope(context: Any, scope: SearchScope, turn: Any) -> None:
    from hushh_mcp.one_adk.private_chat_state import write_private

    if scope in ("connections", "mutuals"):
        # Retire earlier review links before they can trigger another history read.
        from hushh_mcp.one_adk.address_review import retire

        retire(context)
    if scope != _stored_scope(_held_scope(context)):
        # A later explicit expansion cannot revive a selection from before this limit.
        from hushh_mcp.one_adk.people_offers import retire_choices

        retire_choices(context)
    write_private(
        context.state,
        _SCOPE,
        {"binding": _scope_binding(context), "scope": scope, "turn": turn},
    )


def search_scope(context: Any) -> SearchScope:
    """The owner's search limit for this conversation, independent of the active tool."""
    stored = _stored_scope(_held_scope(context))
    floor, _ = _word_floor(context)
    return _intersect_scopes(stored, floor)


def apply_people_scope(context: Any, people_scope: PeopleScope) -> None:
    """Narrow on any surface before lookup. Only a later untainted typed owner turn may lift."""
    if context is None:
        return
    held = _held_scope(context)
    stored = _stored_scope(held)
    floor, floor_turn = _word_floor(context)
    turn = getattr(context, "invocation_id", None)
    effective = _intersect_scopes(stored, floor)
    if people_scope == "inherit":
        if effective != stored:
            _store_narrow_scope(context, effective, floor_turn or turn)
        return
    if people_scope == "anywhere":
        from hushh_mcp.agents.calendar.request_scope import current_user_messages
        from hushh_mcp.one_adk.connector_continuation import STATE_CONNECTOR_CONTINUATION
        from hushh_mcp.one_adk.external_read_boundary import (
            STATE_EXECUTION_SURFACE,
            owner_typed_turn_untainted,
        )
        from hushh_mcp.one_adk.private_chat_state import write_private

        if effective == "anywhere":
            return
        current = current_user_messages(context)
        if (
            context.state.get(STATE_EXECUTION_SURFACE) != "typed_chat"
            or not owner_typed_turn_untainted(context)
            or context.state.get(STATE_CONNECTOR_CONTINUATION)
            or not current
            or _messages_narrowing(current) is not None
            or (stored != "anywhere" and held.get("turn") == turn)
            or (floor != "anywhere" and floor_turn == turn)
        ):
            if effective != stored:
                _store_narrow_scope(context, effective, floor_turn or turn)
            return
        lifted_ids = _prior_turn_ids(context, _held_lift(context))
        write_private(context.state, _SCOPE, None)
        write_private(
            context.state,
            _SCOPE_LIFT,
            {
                "binding": _scope_binding(context),
                "turn": turn,
                **({"lifted_ids": lifted_ids} if lifted_ids else {}),
            },
        )
        return
    narrowed: SearchScope = people_scope if people_scope in _NARROW_SCOPES else "connections"
    _store_narrow_scope(context, _intersect_scopes(effective, narrowed), turn)


def connections_only(context: Any) -> bool:
    """Whether the owner has ruled out searching other people on Hussh."""
    return search_scope(context) in {"connections", "no_directory"}


def owner_said(context: Any, names: list[str]) -> list[str]:
    """The names that may be searched among other people on Hussh.

    Only names the owner used in recent typed chat, and none at all while the owner has
    limited the search. Callers pass ``mutuals_only`` on for an owner who asked for that.
    """
    return [] if connections_only(context) else owner_named(context, names)


def owner_named(context: Any, names: list[str]) -> list[str]:
    """The names the owner used themselves in recent typed chat."""
    from hushh_mcp.agents.calendar.request_scope import owner_scope_messages
    from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE

    if context.state.get(STATE_EXECUTION_SURFACE) != "typed_chat":
        return []
    messages = [f" {normalize_spoken_name(text)} " for text in owner_scope_messages(context)]
    return [
        name
        for name in names
        if (said := normalize_spoken_name(name)) and any(f" {said} " in text for text in messages)
    ]


# How every people question reads, whatever the surface. Facts stay in the tool result.
PLAIN_REPLY = (
    "Write one short, warm reply in everyday words, easy to scan. End with exactly what to "
    "answer next. Give an option the number it carries and no other, in that order, and call it by "
    "that number everywhere. Take a short answer such as a number, 'the second one' or 'skip them and book' "
    "as final and act on it at once. Never ask again about anything already settled, also not "
    "after a new time. Never say someone is not on Hussh: people choose who can find them, so say "
    "you couldn't find them in the places in searched, by name ('your connections', 'people I can "
    "search'). With a source in unavailable, say you couldn't check it just now and offer to try "
    "again. With one in unchecked, say you only looked in the others. An address in "
    "past_addresses is only a suggestion: say where it came from (a past meeting, a past email, "
    "their contacts) with its mailbox_hint, and ask whether to use it. Never write its address_ref "
    "or guess the full address. Nothing is held, reserved or booked until it is "
    "confirmed. Never show a status, a code or tool words such as directory, lookup, roster, "
    "settle, ambiguous or grant."
)

__all__ = [
    "PLAIN_REPLY",
    "CONNECTIONS",
    "DIRECTORY",
    "THIS_CHAT",
    "PeopleScope",
    "SearchScope",
    "apply_people_scope",
    "PersonLookup",
    "PersonStatus",
    "active_connections",
    "connections_only",
    "is_same_name",
    "lookup_people",
    "match_connection",
    "owner_named",
    "owner_said",
    "search_directory_for",
    "search_scope",
]
