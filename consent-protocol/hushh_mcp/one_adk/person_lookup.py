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

The active connections are the owner's own, so their addresses may be shown to
the owner as choices. The Location review resolves people in the app with the
same status names (``hushh-webapp/lib/agent/location-people-resolution.ts``).
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Collection
from dataclasses import dataclass, field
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
    """What one spoken name resolved to. ``address`` is for the server, not the model."""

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
            result["directory_matches"] = [dict(item) for item in self.directory]
        if self.suggestions:
            result["suggestions"] = [dict(item) for item in self.suggestions]
        result["searched"] = list(self.searched)
        if self.unavailable:
            result["unavailable"] = list(self.unavailable)
        return result


@dataclass(frozen=True)
class _Directory:
    status: Literal["observed", "unavailable", "not_checked"]
    people: tuple[dict[str, str], ...] = field(default=())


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


def match_connection(rows: list[dict[str, Any]], name: str) -> PersonLookup:
    """Match one name against the active roster only. Rows sharing a mailbox count once."""
    from hushh_mcp.one_adk.email_draft_recipients import _holds_address, _one_per_mailbox

    # A display name holding an address is no name: a word of it must never match.
    named = [row for row in rows if not _holds_address(str(row.get("displayName") or ""))]
    definite = _one_per_mailbox(
        [row for row in named if is_definite_name_match(name, str(row.get("displayName") or ""))],
        name,
    )
    if len(definite) == 1 and not _only_one_letter_apart(
        name, str(definite[0].get("displayName") or "")
    ):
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
    """One owner-signed, name-only directory page. No address or person id is kept."""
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
            }
        )
    return _Directory("observed", tuple(people))


def _with_directory(roster: PersonLookup, found: _Directory) -> PersonLookup:
    if found.status == "not_checked":
        return roster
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
        p
        for p in found.people
        if is_definite_name_match(roster.name, p["name"])
        and not _only_one_letter_apart(roster.name, p["name"])
    )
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
        {"name": p["name"], "source": DIRECTORY, "relationship": p["relationship"]}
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
    pending = [
        index
        for index, item in enumerate(results)
        if item.status in {"not_found", "similar_name_needs_clarification"}
        and normalize_spoken_name(item.name) in allowed
        and 3 <= len(item.name) <= 160
        and item.name.isprintable()
        and any(char.isalpha() for char in item.name)
    ][:_MAX_DIRECTORY_NAMES]
    found = await asyncio.gather(*(_directory(owner, results[index].name) for index in pending))
    merged = list(results)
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
                name, "search_unavailable_or_timeout", searched=(), unavailable=(CONNECTIONS,)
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


def owner_said(context: Any, names: list[str]) -> list[str]:
    """The names the owner used in recent typed chat. Only these may leave the roster."""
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


__all__ = [
    "CONNECTIONS",
    "DIRECTORY",
    "PersonLookup",
    "PersonStatus",
    "active_connections",
    "lookup_people",
    "match_connection",
    "owner_said",
    "search_directory_for",
]
