"""Times this chat has already put to someone, so the next meeting does not take them.

A time offered for one meeting is kept out of the choices for another. Once the owner
picks one it is held firmly and the rest are released. The record lives in the owner's
encrypted session with names only, bound to one owner and conversation, and is never a
booking: the calendar is still read every time.
"""

from __future__ import annotations

import time
from collections.abc import Iterable
from datetime import UTC, datetime, timedelta
from typing import Any, NamedTuple

from hushh_mcp.one_adk.private_chat_state import read_private, write_private
from hushh_mcp.services.calendar_opening_selection import Interval, instant
from hushh_mcp.services.spoken_name_resolver import normalize_spoken_name

_KEY = "calendar_offered_times"
_LIST_KEY = "calendar_open_list_for"
_TTL_SECONDS = 24 * 60 * 60
_MAX_MEETINGS = 6
_MAX_TIMES = 5


class Held(NamedTuple):
    """One meeting's times. ``chosen`` means the owner picked it."""

    people: tuple[str, ...]
    times: tuple[Interval, ...]
    chosen: bool


def _binding(context: Any) -> list[str]:
    return [
        str(context.state.get("hussh:user_id") or ""),
        str(context.state.get("hussh:conversation_id") or ""),
    ]


def _entries(context: Any) -> list[dict[str, Any]]:
    held = read_private(context.state.get, _KEY)
    if not isinstance(held, dict) or held.get("binding") != _binding(context):
        return []
    now = time.time()
    return [one for one in held["meetings"] if float(one.get("expires_at") or 0) > now]


def _write(context: Any, meetings: list[dict[str, Any]]) -> None:
    kept = meetings[-_MAX_MEETINGS:]
    value = {"binding": _binding(context), "meetings": kept} if kept else None
    write_private(context.state, _KEY, value)


def _names(people: Iterable[str]) -> set[str]:
    return {normalize_spoken_name(name) for name in people} - {""}


def _same_meeting(one: dict[str, Any], people: Iterable[str]) -> bool:
    """One guest list inside the other is the same meeting, with someone added or dropped.

    Two lists that only share a person are two meetings, and that person cannot be in both.
    """
    held, asked = _names(one["people"]), _names(people)
    return bool(held and asked) and (held <= asked or asked <= held)


def _keep(context: Any, people: list[str], slots: list[dict[str, Any]], proposal_id: str) -> None:
    named = [name for name in dict.fromkeys(people) if name and "@" not in name]
    others = [one for one in _entries(context) if not _same_meeting(one, named)]
    if named and slots:
        others.append(
            {
                "people": named,
                "times": [[slot["start_at"], slot["end_at"]] for slot in slots[:_MAX_TIMES]],
                "proposal_id": proposal_id,
                "expires_at": time.time() + _TTL_SECONDS,
            }
        )
    _write(context, others)


def note_offered(context: Any, people: list[str], slots: list[dict[str, Any]]) -> None:
    """Keep the times just offered for these people. A newer offer for them replaces it."""
    if any(one["proposal_id"] and _same_meeting(one, people) for one in _entries(context)):
        return  # Their time is already picked. Looking again does not give it up.
    if people:
        _keep(context, people, slots, "")


def note_list(context: Any, names: Iterable[str]) -> None:
    """Remember who the newest numbered list of times is for, settled or not."""
    named = [name for name in dict.fromkeys(names) if name and "@" not in name]
    value = {"binding": _binding(context), "names": named} if named else None
    write_private(context.state, _LIST_KEY, value)


def list_was_for_others(context: Any, guests: Iterable[str]) -> list[str]:
    """Who the newest list was for, when it was for nobody in this meeting.

    "The first one" can mean an earlier list once a newer one is on screen. A position in
    the newer list would then book the wrong time.
    """
    held = read_private(context.state.get, _LIST_KEY)
    if not isinstance(held, dict) or held.get("binding") != _binding(context):
        return []
    words = {word for name in _names(guests) for word in name.split()}
    listed = {word for name in _names(held["names"]) for word in name.split()}
    return list(held["names"]) if words and listed and not words & listed else []


def note_chosen(context: Any, people: list[str], slot: dict[str, Any], proposal_id: str) -> None:
    """Hold the one time the owner picked for these people and release the others."""
    if people and slot.get("start_at") and slot.get("end_at"):
        _keep(context, people, [slot], proposal_id)


def release(context: Any, proposal_id: str) -> None:
    """Give up the time of a review that was cancelled, replaced or booked."""
    held = _entries(context)
    if proposal_id and any(one["proposal_id"] == proposal_id for one in held):
        _write(context, [one for one in held if one["proposal_id"] != proposal_id])


def held_for_others(context: Any, people: Iterable[str], start: str, end: str) -> list[Held]:
    """Times put to other people that fall in this window and are still ahead."""
    people = list(people)
    opens, closes = instant(start), instant(end)
    now = datetime.now(UTC) - timedelta(minutes=1)
    found = []
    for one in _entries(context):
        if _same_meeting(one, people):
            continue
        times = tuple(
            (left, right)
            for left, right in ((instant(a), instant(b)) for a, b in one["times"])
            if left < closes and right > opens and right > now
        )
        if times:
            found.append(Held(tuple(one["people"]), times, bool(one["proposal_id"])))
    return found


__all__ = [
    "Held",
    "held_for_others",
    "list_was_for_others",
    "note_chosen",
    "note_list",
    "note_offered",
    "release",
]
