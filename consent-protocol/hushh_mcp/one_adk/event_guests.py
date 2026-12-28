"""Who is on the owner's own events that this chat just read, so a draft can address them.

An address One finds by itself is asked about before a draft opens. The guests of the owner's
own event are different: the owner named the event, and Google says who is on it. This keeps
one fingerprint for each of those guests, never an address, for one owner and conversation.

It only lets an editable draft open with them in it. Sending still needs the owner's tap.
"""

from __future__ import annotations

import hashlib
import time
from collections.abc import Collection
from typing import Any

from hushh_mcp.one_adk.private_chat_state import read_private, write_private

_GUESTS = "own_event_guests"
_TTL_SECONDS = 24 * 60 * 60
_MAX_GUESTS = 400


def _fingerprint(context: Any, owner: str, address: str) -> str:
    chat = str(context.state.get("hussh:conversation_id") or "")
    return hashlib.sha256(
        "\x1f".join(("event-guest", owner, chat, address.strip().casefold())).encode()
    ).hexdigest()[:24]


def _held(context: Any) -> dict[str, float]:
    held, now = read_private(context.state.get, _GUESTS), time.time()
    return {key: until for key, until in held.items() if until > now} if held else {}


def _is_own(event: dict[str, Any]) -> bool:
    """The owner organises it or is on it, and neither it nor their reply says no."""
    reply = event.get("self_response_status")
    return (
        event.get("status") != "cancelled"
        and reply != "declined"
        and (event.get("is_organizer") is True or bool(reply))
    )


def note_event_guests(context: Any, owner: str, result: dict[str, Any]) -> None:
    """Remember the guests of the owner's own events in this Calendar result."""
    listed = result.get("events")
    events = [*(listed if isinstance(listed, list) else ()), result.get("event")]
    found = {
        _fingerprint(context, owner, guest["email"]): time.time() + _TTL_SECONDS
        for event in events
        if isinstance(event, dict) and _is_own(event)
        for guest in event.get("attendees") or ()
        if isinstance(guest, dict)
        and isinstance(guest.get("email"), str)
        and not (guest.get("self") or guest.get("resource"))
    }
    if found:
        kept = {key: until for key, until in _held(context).items() if key not in found}
        write_private(context.state, _GUESTS, dict([*kept.items(), *found.items()][-_MAX_GUESTS:]))


def on_own_event(context: Any, owner: str, addresses: Collection[str]) -> set[str]:
    """Which of these addresses belong to a guest of an event this chat read."""
    held = _held(context)
    return {a.casefold() for a in addresses if _fingerprint(context, owner, a) in held}


__all__ = ["note_event_guests", "on_own_event"]
