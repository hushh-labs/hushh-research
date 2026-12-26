"""A short-lived, sealed stand-in for one person the owner found but is not connected with.

Chat shows a small card for that person and lets the owner send a connection request. The
card and the owner's agent hold only this reference, never an account id. Only the hub can
open it, only for the owner it was made for, in the chat it was made in, for a few minutes.

It names a person and gives no permission. ``ConnectionsService.request_from_ref`` checks
who can be found, the current relationship and earlier requests again before anything is sent.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
import os
import re
import time
from dataclasses import dataclass

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.hashes import SHA256
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

_PURPOSE = b"one-chat-connect-person-v1"
_PREFIX = "cp1."
_SHAPE = re.compile(r"^cp1\.[A-Za-z0-9_-]{40,900}$")
# An agent asks for card details with this mark. One built before the details could travel in a
# signed answer sends no mark and gets the answer it knows, because it refuses any other.
_CARD_READ = re.compile(r"^cards1:([0-9a-f]{64})?$")
TTL_SECONDS = 15 * 60
SOURCE = "people_on_hussh"


class ConnectRefError(ValueError):
    """The reference is altered, expired, or was made for another owner or chat."""


@dataclass(frozen=True)
class ConnectPerson:
    target: str
    relationship: str
    issued_at_ms: int


def chat_digest(conversation_id: str) -> str:
    """How a chat is named to the hub, which never needs the chat id itself for a search."""
    if not isinstance(conversation_id, str) or not conversation_id.strip():
        raise ConnectRefError("missing chat")
    return hashlib.sha256(f"one-chat\x1f{conversation_id}".encode()).hexdigest()


def card_read(chat: str = "") -> str:
    """The reference that asks a people search for card details, for one chat when it has one."""
    return f"cards1:{chat}"


def card_read_chat(reference: str) -> str | None:
    """The chat a people search asked card details for, or None when it asked for none."""
    asked = _CARD_READ.fullmatch(reference) if isinstance(reference, str) else None
    return None if asked is None else asked.group(1) or ""


def is_connect_ref(value: object) -> bool:
    """Whether this is shaped like a reference the hub made. Only the hub can open one."""
    return isinstance(value, str) and bool(_SHAPE.fullmatch(value))


def _key() -> bytes:
    from hushh_mcp.config import APP_SIGNING_KEY

    return HKDF(algorithm=SHA256(), length=32, salt=None, info=_PURPOSE).derive(
        APP_SIGNING_KEY.encode()
    )


def _aad(owner: str, chat: str) -> bytes:
    return b"\x1f".join([_PURPOSE, owner.encode(), chat.encode()])


def seal_connect_person(
    *, owner: str, chat: str, target: str, query: str, relationship: str, now: float | None = None
) -> str:
    if not all(value.strip() for value in (owner, chat, target)):
        raise ConnectRefError("missing owner, chat or person")
    issued = time.time() if now is None else now
    facts = {
        "target": target,
        "query": hashlib.sha256(query.casefold().encode()).hexdigest()[:16],
        "relationship": relationship,
        "source": SOURCE,
        "issued_at_ms": int(issued * 1000),
        "expires_at": issued + TTL_SECONDS,
    }
    nonce = os.urandom(12)
    sealed = AESGCM(_key()).encrypt(
        nonce, json.dumps(facts, separators=(",", ":")).encode(), _aad(owner, chat)
    )
    return _PREFIX + base64.urlsafe_b64encode(nonce + sealed).decode().rstrip("=")


def open_connect_person(
    reference: str, *, owner: str, chat: str, now: float | None = None
) -> ConnectPerson:
    if not is_connect_ref(reference) or not owner.strip() or not chat.strip():
        raise ConnectRefError("invalid")
    body = reference[len(_PREFIX) :]
    try:
        packed = base64.b64decode(body + "=" * (-len(body) % 4), altchars=b"-_", validate=True)
        facts = json.loads(AESGCM(_key()).decrypt(packed[:12], packed[12:], _aad(owner, chat)))
    except (ValueError, binascii.Error, InvalidTag):
        raise ConnectRefError("invalid") from None
    if facts["source"] != SOURCE or facts["expires_at"] <= (time.time() if now is None else now):
        raise ConnectRefError("expired")
    return ConnectPerson(facts["target"], facts["relationship"], facts["issued_at_ms"])


__all__ = [
    "ConnectPerson",
    "ConnectRefError",
    "SOURCE",
    "TTL_SECONDS",
    "card_read",
    "card_read_chat",
    "chat_digest",
    "is_connect_ref",
    "open_connect_person",
    "seal_connect_person",
]
