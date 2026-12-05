"""Recognise a Gmail emoji reaction inside one message payload.

Gmail delivers a reaction as an ordinary message in the conversation. Its MIME tree carries one
part of type ``text/vnd.google.email-reaction+json`` whose body is ``{"emoji": "👍", "version": 1}``;
the reaction's author is the message's ``From`` and the message it reacts to is named by
``In-Reply-To``.

This module reads only that one structured part. It never reads a message's text to guess at a
reaction, so a message that merely contains an emoji is never mistaken for one, and it accepts an
emoji only when the value is a short run of symbol characters, so nothing a sender writes can reach
the model through this field. A provider that sends no such part (or a mailbox that is not Gmail)
simply has no reactions: the caller sees `None` and the message is an ordinary one.

Pure and import-safe: no I/O.
"""

from __future__ import annotations

import base64
import binascii
import json
import unicodedata
from typing import Any

REACTION_MIME = "text/vnd.google.email-reaction+json"
_MAX_PARTS = 200
_MAX_DEPTH = 12
_MAX_BODY_BYTES = 2048
_MAX_EMOJI_CHARS = 16
# Characters that make an emoji sequence: pictographs, joiners, selectors, skin tones, keycaps,
# flags. Letters, digits, punctuation and whitespace are never part of one.
_JOINERS = {"‍", "️", "︎", "⃣"}


def _is_emoji(value: Any) -> bool:
    if not isinstance(value, str) or not 1 <= len(value) <= _MAX_EMOJI_CHARS:
        return False
    for char in value:
        if char in _JOINERS:
            continue
        category = unicodedata.category(char)
        # So (symbols), Sk (modifier symbols: skin tones), Cs/Co excluded, regional indicators are So.
        if category not in {"So", "Sk"} and not (
            category == "Mn" and ord(char) in range(0xFE00, 0xFE10)
        ):
            # Keycap bases (# * 0-9) are only valid before U+20E3.
            if not (char in "#*0123456789" and value.endswith("⃣")):
                return False
    return True


def _decoded(part: dict[str, Any]) -> dict[str, Any] | None:
    body = part.get("body")
    data = body.get("data") if isinstance(body, dict) else None
    if not isinstance(data, str) or not data or len(data) > _MAX_BODY_BYTES * 2:
        return None
    try:
        raw = base64.urlsafe_b64decode(data + "=" * (-len(data) % 4))
    except (binascii.Error, ValueError):
        return None
    if len(raw) > _MAX_BODY_BYTES:
        return None
    try:
        parsed = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        return None
    return parsed if isinstance(parsed, dict) else None


def reaction_in(payload: Any) -> dict[str, Any] | None:
    """`{"emoji": str | None}` when this message is a Gmail reaction, else None.

    A reaction whose emoji cannot be read safely is still a reaction (`emoji` is None): it must
    never be handled as an ordinary message.
    """
    if not isinstance(payload, dict):
        return None
    stack: list[tuple[Any, int]] = [(payload, 0)]
    visited = 0
    while stack:
        part, depth = stack.pop()
        visited += 1
        if not isinstance(part, dict) or visited > _MAX_PARTS or depth > _MAX_DEPTH:
            return None
        mime = str(part.get("mimeType") or "").split(";", 1)[0].strip().lower()
        if mime == REACTION_MIME:
            parsed = _decoded(part)
            emoji = parsed.get("emoji") if parsed else None
            return {"emoji": emoji if _is_emoji(emoji) else None}
        children = part.get("parts")
        if isinstance(children, list):
            stack.extend((child, depth + 1) for child in reversed(children))
    return None
