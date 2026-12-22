"""One answer per named person, shared by Calendar, Email, Location and People reads.

Every requested name gets exactly one status. Nothing here chooses between two
people, invents an address, or writes the sentence One says:

- ``matched_unique``: exactly one active connection.
- ``ambiguous``: several active connections, every one returned as a choice.
- ``discoverable_unconnected``: on Hussh, not an active connection. Name and
  relationship only; the directory's contact details are never returned.
- ``similar_name_needs_clarification``: only a different spelling was found.
- ``not_found``: every source in ``searched`` answered and held no match.
- ``search_unavailable_or_timeout``: a source failed, so absence is unknown.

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
from collections.abc import Collection
from dataclasses import dataclass, field, replace
from typing import Any, Literal

from hushh_mcp.services.phonetic_person_matcher import is_definite_name_match, rank_candidates
from hushh_mcp.services.spoken_name_resolver import normalize_spoken_name

logger = logging.getLogger(__name__)

PersonStatus = Literal[
    "matched_unique",
    "ambiguous",
    "discoverable_unconnected",
    "similar_name_needs_clarification",
    "not_found",
    "search_unavailable_or_timeout",
]
CONNECTIONS = "connections"
DIRECTORY = "hussh_directory"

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

    A directory match or suggestion also keeps the directory's own ``person_ref`` so a
    governed action can address that exact person. ``public()`` always leaves it out, so
    it never reaches the model, the chat state or a log.
    """

    name: str
    status: PersonStatus
    matched_name: str = ""
    address: str | None = None
    choices: tuple[dict[str, str], ...] = ()
    omitted_choices: int = 0
    directory: tuple[dict[str, str], ...] = ()
    suggestions: tuple[dict[str, str], ...] = ()
    searched: tuple[str, ...] = (CONNECTIONS,)
    unavailable: tuple[str, ...] = ()
    unchecked: tuple[str, ...] = ()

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
        result["searched"] = list(self.searched)
        if self.unavailable:
            result["unavailable"] = list(self.unavailable)
        if self.unchecked:
            result["unchecked"] = list(self.unchecked)
        return result


@dataclass(frozen=True)
class _Directory:
    status: Literal["observed", "unavailable", "not_checked"]
    people: tuple[dict[str, str], ...] = field(default=())


def _without_ref(item: dict[str, Any]) -> dict[str, Any]:
    return {key: value for key, value in item.items() if key != "person_ref"}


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


def _read_directory(owner: str, name: str) -> _Directory:
    """One owner-signed, name-only directory page. No address is kept, and nothing public names the account."""
    from hushh_mcp.services.pod_command_reads import MetadataCommandReadOptions
    from hushh_mcp.services.pod_information_discovery import private_information_discovery

    discovery = private_information_discovery(owner)
    if discovery is None:
        return _Directory("not_checked")
    options = MetadataCommandReadOptions(kind="directory", query=name, limit=_DIRECTORY_PAGE)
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
                **({"person_ref": ref} if (ref := accounts.get(item.get("reference"))) else {}),
            }
        )
    return _Directory("observed", tuple(people))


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
    exact = tuple(p for p in found.people if is_same_name(roster.name, p["name"]))
    if exact:
        return PersonLookup(
            roster.name,
            "discoverable_unconnected",
            directory=exact[:_MAX_SUGGESTIONS],
            suggestions=roster.suggestions,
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


async def _directory(owner: str, name: str) -> _Directory:
    try:
        async with asyncio.timeout(_DIRECTORY_TIMEOUT_SECONDS):
            return await asyncio.to_thread(_read_directory, owner, name)
    except Exception as exc:  # noqa: BLE001 - an outage is reported, never read as absence
        logger.info("one.person_lookup.directory outcome=unavailable error=%s", type(exc).__name__)
        return _Directory("unavailable")


async def search_directory_for(
    results: list[PersonLookup], *, owner: str, directory_names: Collection[str]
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
    found = await asyncio.gather(*(_directory(owner, results[index].name) for index in pending))
    merged = list(results)
    for index in set(unsettled) - set(pending):
        merged[index] = replace(merged[index], unchecked=(DIRECTORY,))
    for index, directory in zip(pending, found, strict=True):
        merged[index] = _with_directory(merged[index], directory)
    return merged


async def active_connections(owner: str) -> list[dict[str, Any]] | None:
    """The owner's active roster, or None when it could not be read."""
    from hushh_mcp.one_adk import email_draft_recipients

    try:
        async with asyncio.timeout(_ROSTER_TIMEOUT_SECONDS):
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
) -> list[PersonLookup]:
    """One result per distinct name, in the order said, from one roster read.

    ``directory_names`` are the names that may be searched outside the owner's
    connections; callers pass only names the owner said (``owner_said``). Pass
    ``rows`` when the roster was already read (None means it could not be).
    """
    distinct = {normalize_spoken_name(name): name.strip() for name in reversed(names)}
    distinct.pop("", None)
    wanted = list(reversed(distinct.values()))
    if not wanted:
        return []
    if rows is _UNREAD:
        rows = await active_connections(owner)
    if rows is None:
        return [
            PersonLookup(
                name,
                "search_unavailable_or_timeout",
                searched=(),
                unavailable=(CONNECTIONS,),
                unchecked=(DIRECTORY,),
            )
            for name in wanted
        ]
    known = rows
    results = await asyncio.to_thread(lambda: [match_connection(known, n) for n in wanted])
    results = await search_directory_for(results, owner=owner, directory_names=directory_names)
    counts: dict[str, int] = {}
    for item in results:
        counts[item.status] = counts.get(item.status, 0) + 1
    # Counts and fixed codes only. Names, addresses and queries are never logged.
    logger.info(
        "one.person_lookup outcome=checked %s",
        " ".join(f"{status}={count}" for status, count in sorted(counts.items())),
    )
    return results


# An owner's limit is honoured in code, like an explicit "do not book", and every surface
# asks ``connections_only`` for it. Each clause that mentions anywhere past the owner's own
# people counts as a limit unless it plainly asks to look there with no negation before it.
_OWN_PEOPLE = r"(?:connections?|connected|mutuals?|my network)"
_CLAUSE = re.compile(r"[.,;!?\n]+|\bbut\b", re.IGNORECASE)
_PAST_THEM = rf"(?:outside|beyond|other than)\b.{{0,12}}\b{_OWN_PEOPLE}\b"
_ELSEWHERE = re.compile(
    rf"\b(?:directory|{_PAST_THEM}|outside|beyond|(?:all of|everyone on|(?:on|in|across) all) hussh\b)",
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
_ON_HUSSH = re.compile(
    r"\b(?:search|check|look|try|find|include)\b.{0,40}\b(?:on|in|all of|across) hussh\b",
    re.IGNORECASE,
)


def _clause_scope(clause: str) -> Literal["narrow", "wide"] | None:
    """What one clause says about looking past the owner's connections, if anything."""
    rest = _NOT_ONLY.sub(" ", clause)
    if elsewhere := _ELSEWHERE.search(rest):
        ruled_out = _NEGATED.search(rest[: elsewhere.start()])
        return "wide" if _LOOK_THERE.search(rest) and not ruled_out else "narrow"
    if _ONLY_THERE.search(rest):
        return "narrow"
    asked = rest != clause or _ON_HUSSH.search(rest)
    return "wide" if asked and not _NEGATED.search(rest) else None


def _owner_messages(context: Any) -> list[str]:
    from hushh_mcp.agents.calendar.request_scope import (
        _extract_user_content_text,
        current_user_messages,
    )

    invocation = getattr(context, "invocation_id", None)
    earlier = [
        _extract_user_content_text(getattr(event, "content", None))
        for event in getattr(getattr(context, "session", None), "events", None) or []
        if getattr(event, "author", None) == "user"
        and getattr(event, "invocation_id", None) != invocation
    ]
    return [*(text for text in earlier if text), *current_user_messages(context)]


def connections_only(context: Any) -> bool:
    """Whether the owner's latest word on where to look is their connections alone."""
    for text in reversed(_owner_messages(context)):
        scopes = {_clause_scope(clause) for clause in _CLAUSE.split(text)}
        if scopes & {"narrow", "wide"}:
            return "narrow" in scopes
    return False


def owner_said(context: Any, names: list[str]) -> list[str]:
    """The names that may be searched outside the owner's connections.

    Only names the owner used in recent typed chat, and none at all while the
    owner has limited the search to their connections.
    """
    from hushh_mcp.agents.calendar.request_scope import owner_scope_messages
    from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE

    if context.state.get(STATE_EXECUTION_SURFACE) != "typed_chat" or connections_only(context):
        return []
    messages = [f" {normalize_spoken_name(text)} " for text in owner_scope_messages(context)]
    return [
        name
        for name in names
        if (said := normalize_spoken_name(name)) and any(f" {said} " in text for text in messages)
    ]


# How every people question reads, whatever the surface. Facts stay in the tool result.
PLAIN_REPLY = (
    "Write one short reply in everyday words, easy to scan. End with exactly what to type or tap "
    "next. Take a short answer such as a number, 'the second one' or 'skip them and book' as "
    "final and act on it at once. Never ask again about anything already settled. Never show "
    "a status, a code or tool words such as directory, lookup, roster or grant."
)

__all__ = [
    "PLAIN_REPLY",
    "CONNECTIONS",
    "DIRECTORY",
    "PersonLookup",
    "PersonStatus",
    "active_connections",
    "connections_only",
    "is_same_name",
    "lookup_people",
    "match_connection",
    "owner_said",
    "search_directory_for",
]
