"""Where One's private task facts live in the durable chat session.

Chat state is projected to the app by ``output_privacy``, which drops private
keys by exact name. During a rolling deploy or a rollback an older backend can
read a session a newer one wrote, and it would send any key it does not know.
So new private facts are kept inside a key every deployed version already
drops, never under a name of their own.

``hussh:email_memory_pending`` is that key. Its older reader compares three
named fields and ignores the rest, so both versions can share it: an older
backend keeps working on its own fields, at worst replacing the value, which
only makes One ask again.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

PRIVATE_CONTAINER = "hussh:email_memory_pending"
_SLOT = "one_chat"


def _slot(held: Any) -> dict[str, Any]:
    slot = held.get(_SLOT) if isinstance(held, dict) else None
    return dict(slot) if isinstance(slot, dict) else {}


def read_private(get: Callable[[str], Any], name: str) -> Any:
    return _slot(get(PRIVATE_CONTAINER)).get(name)


def write_private(state: Any, name: str, value: Any) -> None:
    """Replace one private fact and leave everything else in the container alone."""
    held = state.get(PRIVATE_CONTAINER)
    slot = _slot(held)
    if value is None and name not in slot:
        return
    slot.pop(name, None)
    if value is not None:
        slot[name] = value
    kept = {k: v for k, v in held.items() if k != _SLOT} if isinstance(held, dict) else {}
    state[PRIVATE_CONTAINER] = {**kept, **({_SLOT: slot} if slot else {})} or None


def with_private(state: Any, value: dict[str, Any] | None) -> dict[str, Any] | None:
    """``value`` for the container's own email use, keeping One's private facts."""
    slot = _slot(state.get(PRIVATE_CONTAINER))
    return {**(value or {}), **({_SLOT: slot} if slot else {})} or None


__all__ = ["PRIVATE_CONTAINER", "read_private", "with_private", "write_private"]
