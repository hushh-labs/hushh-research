"""Opaque choice refs for a draft question between several connections.

"Both" or "all" can't be said with a name that several connections share, so a
question offers one ref per connection. A ref is bound to the owner and the
connection, carries no address, and is checked by recomputing it over the
owner's current connections; nothing is stored.
"""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass
from typing import Any

CHOICE_REF = re.compile(r"rc_[0-9a-f]{16}")
CHOICES_TAIL = (
    " If they mean more than one of them, call again with each chosen ref in "
    "recipient_choices; never say a ref."
)


@dataclass(frozen=True)
class RecipientPick:
    """One connection the owner took, and the names in this field that it answers."""

    role: str
    names: frozenset[str]
    ref: str


def choice_ref(owner: str, row: dict[str, Any]) -> str | None:
    """The owner-bound ref for one connection row, or None when it has no identity.

    Rows read inside a private agent carry a public person reference and no
    connection id. A row with neither gets no ref: a shared one would let a
    choice reach someone the owner did not pick.
    """
    identity = str(row.get("connectionId") or "")
    if not identity and (person := str(row.get("publicPersonRef") or "")):
        identity = f"person\x1f{person}"
    if not identity:
        return None
    key = f"{owner}\x1f{identity}".encode()
    return "rc_" + hashlib.sha256(key).hexdigest()[:16]


def parse_choice_refs(value: str) -> list[str] | None:
    """Comma-separated refs once each, or None when any is not a ref."""
    refs = list(dict.fromkeys(ref.strip() for ref in value.split(",") if ref.strip()))
    return refs if all(CHOICE_REF.fullmatch(ref) for ref in refs) else None
