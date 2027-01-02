# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2027 Hussh
"""An in-app Mail link names a position in the specialist's current answer only."""

from __future__ import annotations

import hashlib
import html
from typing import Any

from hushh_mcp.one_adk.external_read_boundary import (
    DIRECT_MAIL_READ_TOOLS,
    MAIL_TOOL,
    STATE_EXECUTION_SURFACE,
)

_STAMP = "mailOrdinalDigest"


def _has_link(text: str) -> bool:
    # CommonMark decodes character references in a destination before the app sees it.
    return "#one-mail-" in html.unescape(text).replace("\\", "").lower()


def proof(text: str) -> dict[str, str]:
    """Keep no extra copy of the specialist result, source ids or row handles."""
    return {_STAMP: hashlib.sha256(text.encode()).hexdigest()} if _has_link(text) else {}


def _read(events: Any, turn: str, *, through: Any = None) -> tuple[dict | None, bool]:
    latest = None
    mixed = False
    seen = through is None
    for event in reversed(events):
        if event.invocation_id != turn:
            break
        if event.author != "one":
            continue
        seen = seen or event is through
        for result in reversed(event.get_function_responses() or ()):
            if not seen and (result.name == MAIL_TOOL or result.name in DIRECT_MAIL_READ_TOOLS):
                # Another read in this very turn replaced this answer's positions.
                return {}, False
            if result.name == MAIL_TOOL:
                if latest is None:
                    latest = result.response or {}
            elif result.name in DIRECT_MAIL_READ_TOOLS:
                # A later direct read owns its own list and supersedes the specialist.
                if latest is None:
                    return None, False
            else:
                mixed = True
    return latest, mixed


def mail_ordinals_after_model(callback_context: Any, llm_response: Any) -> None:
    """Never let root prose reassign the specialist's Open, Reply or Task actions."""
    turn = getattr(callback_context, "invocation_id", None)
    if not turn or callback_context.state.get(STATE_EXECUTION_SURFACE) != "typed_chat":
        return
    parts = getattr(llm_response.content, "parts", None) or ()
    visible = [part for part in parts if part.text and not part.thought]
    if not visible:
        return
    events = getattr(getattr(callback_context, "session", None), "events", None) or ()
    result, mixed = _read(events, turn)
    if result is None:
        return
    text = "".join(part.text for part in visible)
    # A label and its destination may arrive in different deltas.
    if llm_response.partial:
        for part in visible:
            part.text = ""
        return
    if not _has_link(text):
        return
    supplied = result.get("text")
    complete = result.get("status") == "ok" and result.get("is_complete") is True
    surface = supplied.strip() if complete and isinstance(supplied, str) else ""
    # Calls must still run. Keep other results, dropping only lines that try to
    # supply Mail actions. Even an existing ordinal with a new label is unsafe.
    if mixed or any(part.function_call for part in parts) or not surface:
        other = text.replace(surface, "") if surface else text
        # When the model repeats the brief with different links, stripping
        # the rows alone strands a second set of empty headings. Keep every
        # distinct line of the accompanying job, including its warnings.
        presented = {line.strip() for line in surface.splitlines() if line.strip()}
        other = "\n".join(
            line
            for line in other.splitlines()
            if not _has_link(line) and line.strip() not in presented
        ).strip()
        surface = "\n\n".join(filter(None, (surface, other)))
    for part in visible:
        part.text = ""
    visible[0].text = surface or "I couldn't verify those email links."
    llm_response.custom_metadata = {**(llm_response.custom_metadata or {}), **proof(surface)}


def _inactive_line(line: str) -> str:
    """Keep labels and unrelated links, without reusing an old Mail target."""
    pieces = line.split("](")
    for index in range(1, len(pieces)):
        prefix, opened, label = pieces[index - 1].rpartition("[")
        target, closed, rest = pieces[index].partition(")")
        if opened and closed and target.lstrip().lower().startswith("#one-mail-"):
            pieces[index - 1] = prefix + label
            pieces[index] = rest
        else:
            pieces[index - 1] += "]("
    return "".join(pieces)


def restored_mail_text(event: Any, text: str, events: list[Any], *, latest: bool) -> str:
    """Older or unverified delegated answers stay readable without retargetable actions."""
    if not _has_link(text):
        return text
    result, _ = _read(events, event.invocation_id, through=event)
    if result is None:
        return text
    metadata = event.custom_metadata or {}
    if (
        latest
        and result
        and (
            metadata.get(_STAMP) == proof(text)[_STAMP]
            or metadata.get("kind") == "one_delegated_email_answer_v1"
        )
    ):
        return text
    plain = map(_inactive_line, text.splitlines())
    return "\n".join(line for line in plain if not _has_link(line))
