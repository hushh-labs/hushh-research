"""Pure text hygiene leaf gene: BiDi override and control-character stripping.

Zero network, database, ADK, or service imports.
"""

from __future__ import annotations

import re
from typing import Any

_WS_CONTROL_RE = re.compile(r"[\t\n\r]")
_STRIP_INVISIBLE_RE = re.compile(
    r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]"
)
BIDI_AND_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]")


def strip_bidi_and_controls(value: str) -> str:
    """Remove NUL/non-whitespace controls & BiDi overrides; map tab/CR/LF to spaces."""
    return _WS_CONTROL_RE.sub(" ", _STRIP_INVISIBLE_RE.sub("", value))


def normalize_clean_text(value: Any, *, limit: int | None = None) -> str:
    """Strip BiDi/control characters, collapse whitespace, and optionally cap length."""
    if not isinstance(value, str):
        return ""
    cleaned = " ".join(strip_bidi_and_controls(value).split())
    return cleaned[:limit] if limit is not None else cleaned


def has_bidi_or_control(value: str) -> bool:
    """Return True when ``value`` contains any ASCII control or Unicode BiDi character."""
    return bool(BIDI_AND_CONTROL_RE.search(value))


__all__ = [
    "BIDI_AND_CONTROL_RE",
    "has_bidi_or_control",
    "normalize_clean_text",
    "strip_bidi_and_controls",
]
