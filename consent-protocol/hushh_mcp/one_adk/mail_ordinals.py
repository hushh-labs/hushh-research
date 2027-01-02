# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2027 Hussh
"""An in-app Mail link names a position in the specialist's current answer only."""

from __future__ import annotations

import hashlib
import html
from typing import Any

from google.genai import types

from hushh_mcp.one_adk.external_read_boundary import (
    DIRECT_MAIL_READ_TOOLS,
    MAIL_TOOL,
    STATE_EXECUTION_SURFACE,
)

_STAMP = "mailOrdinalDigest"
# Set on a mail answer the app puts on screen itself when One still has something to say.
SHOWN_KEY = "already_on_screen"
SHOWN_NOTE = (
    "The app shows this mail answer in full, above your words. Do not introduce, repeat or sum it "
    "up. Say only what else you did or what is still open."
)

_ALREADY_SHOWN = "That is your whole mail brief."


def _has_link(text: str) -> bool:
    # CommonMark decodes character references in a destination before the app sees it.
    decoded = html.unescape(text).replace("\\", "").lower()
    # The app ignores whitespace and ASCII controls when resolving hrefs.
    if "#" not in decoded:
        return False
    return "#one-mail-" in "".join(
        char
        for char in decoded
        if ord(char) > 32 and char not in "\x7f\ufeff" and not char.isspace()
    )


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
    events = getattr(getattr(callback_context, "session", None), "events", None) or ()
    if not visible and (llm_response.partial or any(part.function_call for part in parts)):
        return
    result, mixed = _read(events, turn)
    if not result and (result is None or not visible):
        return
    shown = _to_show(result, events, turn)
    if not visible:
        if shown:
            llm_response.content = types.Content(
                role="model", parts=[*parts, types.Part(text=shown)]
            )
            llm_response.custom_metadata = {**(llm_response.custom_metadata or {}), **proof(shown)}
        return
    text = "".join(part.text for part in visible)
    # A label and its destination may arrive in different deltas.
    if llm_response.partial:
        for part in visible:
            part.text = ""
        return
    if not _has_link(text):
        if shown:
            visible[0].text = f"{shown}\n\n{visible[0].text.lstrip()}"
            whole = "".join(part.text for part in visible)
            llm_response.custom_metadata = {**(llm_response.custom_metadata or {}), **proof(whole)}
        return
    supplied = result.get("text")
    complete = result.get("status") == "ok" and result.get("is_complete") is True
    surface = supplied.strip() if complete and isinstance(supplied, str) else ""
    # Calls must still run. Only the specialist can pair a label with an action.
    # Another job may share the very same line as a model-supplied Mail link.
    # So may an answer that needed no tool, once One was told the mail is on screen.
    calls = any(part.function_call for part in parts)
    alone = not (mixed or result.get(SHOWN_KEY) or calls)
    # An earlier event of this turn already put the answer on screen, and it stays there.
    again = bool(result.get(SHOWN_KEY)) and not shown
    if not alone or not surface:
        other = text.replace(surface, " ") if _has_link(surface) else text
        # When the model repeats the brief with different links, stripping
        # the rows alone strands a second set of empty headings. Keep every
        # distinct line of the accompanying job, including its warnings.
        presented = {
            _inactive_line(line, keep_labels=False).strip()
            for line in surface.splitlines()
            if line.strip()
        }
        # Compare only linked echoes. A comma in place of a sentence
        # boundary must not strand a second row without its subject. Extra
        # facts, changed numbers and unlinked warnings must still survive.
        rows = {
            _row_key(_inactive_line(line, keep_labels=False))
            for line in surface.splitlines()
            if _has_link(line)
        }
        other = "\n".join(
            clean
            for line in other.splitlines()
            if (clean := _inactive_line(line, keep_labels=False)) or not line.strip()
            if not _has_link(clean) and clean.strip() not in presented
            if not _has_link(line) or _row_key(clean) not in rows
            # Told the answer is on screen, a linked list item is a row of it in other words.
            if not (result.get(SHOWN_KEY) and _has_link(line) and _row_key(clean)[0])
        ).strip()
        surface = "\n\n".join(filter(None, ("" if again else surface, other)))
    for part in visible:
        part.text = ""
    if again:
        # A turn needs a last word, or the app takes it for one that failed.
        visible[0].text = surface or ("" if calls else _ALREADY_SHOWN)
    else:
        visible[0].text = surface or "I couldn't verify those email links."
    llm_response.custom_metadata = {**(llm_response.custom_metadata or {}), **proof(surface)}


def _to_show(result: dict, events: Any, turn: str) -> str:
    """The mail answer One was told is on screen, unless this turn has shown it already."""
    surface = str(result.get("text") or "").strip() if result.get(SHOWN_KEY) else ""
    said = (
        part.text
        for event in events
        if event.invocation_id == turn and event.author == "one" and event.content
        for part in event.content.parts or ()
        if part.text and not part.thought
    )
    return "" if any(surface in text for text in said) else surface


def _row_key(text: str) -> tuple[bool, str]:
    """Match a repeated linked list item even when the model changes the list style."""
    value = text.strip().casefold()
    # Only a Markdown marker followed by whitespace is presentation. Keep
    # amounts, times, task boxes and every word of a separate instruction.
    end = 0
    if value.startswith(("-", "+", "*")):
        end = 1
    else:
        while end < min(len(value), 9) and "0" <= value[end] <= "9":
            end += 1
        if end and value.startswith((".", ")"), end):
            end += 1
        else:
            end = 0
    item = end > 0 and value.startswith((" ", "\t"), end)
    body = value[end:].lstrip() if item else value
    return item, body.replace(". ", ", ")


def _inactive_line(line: str, *, keep_labels: bool = True) -> str:
    """Strip Mail actions in place. Only old history may retain their plain labels."""
    if not _has_link(line):
        return line
    # Scan once, matching nested labels with a stack. Never search backwards
    # for a label or let an unclosed destination consume the next sentence.
    pieces: list[str] = []
    opened: list[int] = []
    pos = 0
    while pos < len(line):
        char = line[pos]
        pos += 1
        if char == "\\":
            pieces.append(line[pos - 1 : pos + 1])
            pos += 1
            continue
        if char == "[":
            opened.append(len(pieces))
        elif char == "]" and opened:
            start = opened.pop()
            if line.startswith("(", pos):
                end = pos + 1
                while end < len(line) and line[end].isspace():
                    end += 1
                boundary = None
                while end < len(line) and line[end] not in "[()":
                    if line[end].isspace() and boundary is None:
                        boundary = end
                    end += 1
                if line.startswith(")", end):
                    end += 1
                elif boundary is not None:
                    end = boundary
                if _has_link(line[pos:end]):
                    if keep_labels:
                        pieces[start] = ""
                        if line.startswith(("(", "["), end):
                            pieces.append(" ")
                    else:
                        del pieces[start:]
                        # Do not join separate words or create a new Markdown link.
                        if pieces and end < len(line):
                            if pieces[-1].isspace() and line[end] == " ":
                                end += 1
                            elif not pieces[-1].isspace() and not line[end].isspace():
                                pieces.append(" ")
                    pos = end
                    continue
                pieces.append(line[pos - 1 : end])
                pos = end
                continue
        pieces.append(char)
    text = "".join(pieces)
    # A broken label, raw anchor or reference definition can still name an old
    # position. Discard that token rather than the surrounding sentence.
    if _has_link(text):
        text = " ".join(word for word in text.split() if not _has_link(word))
    return text.rstrip()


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
