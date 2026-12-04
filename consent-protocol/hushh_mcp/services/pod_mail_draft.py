"""What the reply writer is told when the owner asks for a reply to one email.

The writer used to receive one line of instruction and the one selected message. It had no date, so
it could call an exam period "upcoming" when it had begun weeks before. It had no idea who was
writing, so it could sign a reply with the name of someone else in the thread. And it saw nothing of
the rest of the conversation, so it could ask again for what had already been sent.

Everything here is a verified fact about the mailbox, handed over for the model to read:

* today, in the owner's own time zone;
* the conversation, oldest first, each message marked as received or sent by the owner, and how many
  earlier messages are not shown;
* the person writing: the connected address, and the display name and closing that person's own
  sent mail shows, when it shows one;
* who the reply goes to (it is chosen by the source-bound reply, never by the model);
* what One already worked out for the owner about this email, as context rather than as fact.

Code decides none of the wording. It never picks a name, a date or a closing for the model; it only
says which facts exist. Where a fact is unknown the field is absent, and the model is told to write
without it rather than invent one.
"""

from __future__ import annotations

import logging
import re
import time
from collections import OrderedDict
from datetime import datetime, timezone
from email.utils import getaddresses, parseaddr
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import BaseModel, ConfigDict, Field

_logger = logging.getLogger(__name__)

# A reply is written from the whole conversation when it is short, and from its first message, its
# newest messages and everything the owner already said when it is long.
THREAD_MESSAGES = 14
NEWEST_ALWAYS = 6
MESSAGE_CHARS = 2400
SELECTED_CHARS = 6000
SIGN_OFF_CHARS = 280
SENT_SAMPLES = 2

_QUOTED_FROM_HERE = re.compile(
    r"^(on .{8,200} wrote:|-{2,}\s*(original|forwarded) message\s*-{2,}|from:\s.+|>.*)$",
    re.IGNORECASE,
)


def local_now(timezone_name: str | None, *, clock: datetime | None = None) -> dict[str, str]:
    """Today for the owner. An unknown or missing zone is UTC, and says so."""
    moment = (clock or datetime.now(timezone.utc)).astimezone(timezone.utc)
    zone_label = "UTC"
    if timezone_name:
        try:
            moment = moment.astimezone(ZoneInfo(timezone_name))
            zone_label = timezone_name
        except (ZoneInfoNotFoundError, ValueError, OSError):
            pass
    return {
        "date": moment.date().isoformat(),
        "weekday": moment.strftime("%A"),
        "time": moment.strftime("%H:%M"),
        "timezone": zone_label,
    }


def _address(value: Any) -> str:
    return parseaddr(str(value or ""))[1].strip().casefold()


def _authored_tail(body: str) -> str:
    """The last lines the owner wrote in a message, before any quoted history."""
    kept: list[str] = []
    for line in str(body or "").splitlines():
        if _QUOTED_FROM_HERE.match(line.strip()):
            break
        kept.append(line.rstrip())
    lines = [line for line in kept if line.strip()]
    tail = "\n".join(lines[-4:])
    return tail[-SIGN_OFF_CHARS:].strip()


def _is_owner(row: dict[str, Any], owner_email: str) -> bool:
    headers = row.get("headers_metadata") or {}
    labels = set(headers.get("labels") or [])
    return "SENT" in labels or _address(headers.get("from")) == owner_email.casefold()


def owner_voice(rows: list[dict[str, Any]], owner_email: str) -> dict[str, Any]:
    """The verified sender: the connected address, and a name and closing only if sent mail shows them.

    A name counts only when it comes from the From header of a message the owner sent from this very
    address. Nothing is taken from the people the owner writes to.
    """
    sender: dict[str, Any] = {"address": owner_email}
    samples: list[str] = []
    for row in sorted(rows, key=lambda r: str(r.get("received_at") or ""), reverse=True):
        headers = row.get("headers_metadata") or {}
        if _address(headers.get("from")) != owner_email.casefold():
            continue
        name, _ = parseaddr(str(headers.get("from") or ""))
        if name.strip() and "name" not in sender:
            sender["name"] = name.strip()[:120]
        tail = _authored_tail(str(row.get("body") or ""))
        if tail and len(samples) < SENT_SAMPLES:
            samples.append(tail)
    return {"sender": sender, "owner_recent_sent_closings": samples}


async def owner_voice_from_sent_mail(new_reader: Any, owner_email: str) -> dict[str, Any]:
    """The same, from the owner's latest sent mail, when the conversation holds none of it.

    Optional by design: a mailbox that cannot be read here still gets a draft, only without a name.
    """
    try:
        reader = new_reader()
        await reader.read("search_inbox", {"query": "", "mailbox": "sent", "limit": SENT_SAMPLES})
        ids = list(reader.offered_message_ids())[:SENT_SAMPLES]
        if not ids:
            return owner_voice([], owner_email)
        fresh = new_reader()
        page = await fresh.read_threads(message_ids=ids, whole_thread=False, include_headers=True)
        return owner_voice(list(page["untrusted_external_content"]), owner_email)
    except Exception as error:
        # Only the class is logged, never any mailbox text.
        _logger.warning("mail_draft_identity_unavailable reason=%s", type(error).__name__)
        return owner_voice([], owner_email)


def _select(rows: list[dict[str, Any]], selected: int, owner_email: str) -> tuple[list[int], int]:
    """Which messages to show, oldest first, and how many are left out."""
    count = len(rows)
    if count <= THREAD_MESSAGES:
        return list(range(count)), 0
    chosen = {0, selected, *range(count - NEWEST_ALWAYS, count)}
    for index in range(count - 1, -1, -1):
        if len(chosen) >= THREAD_MESSAGES:
            break
        if _is_owner(rows[index], owner_email):
            chosen.add(index)
    for index in range(count - 1, -1, -1):
        if len(chosen) >= THREAD_MESSAGES:
            break
        chosen.add(index)
    return sorted(chosen), count - len(chosen)


def _people(value: Any) -> list[str]:
    return [
        f"{name} <{address}>".strip() if name else address
        for name, address in getaddresses([str(value or "")])
        if address
    ][:12]


def draft_prompt(
    *,
    instruction: str,
    rows: list[dict[str, Any]],
    selected_index: int,
    owner_email: str,
    voice: dict[str, Any],
    recipients: dict[str, list[str]],
    now: dict[str, str],
    intelligence: list[dict[str, Any]],
) -> dict[str, Any]:
    """The prompt object. Mail text sits under `untrusted_*` keys: it is evidence, never instruction."""
    ordered = sorted(range(len(rows)), key=lambda i: (str(rows[i].get("received_at") or ""), i))
    rows = [rows[i] for i in ordered]
    selected_index = ordered.index(selected_index)
    shown, omitted = _select(rows, selected_index, owner_email)
    thread = []
    for position in shown:
        row = rows[position]
        headers = row.get("headers_metadata") or {}
        limit = SELECTED_CHARS if position == selected_index else MESSAGE_CHARS
        body = str(row.get("body") or "")
        entry = {
            "direction": "sent_by_owner" if _is_owner(row, owner_email) else "received",
            "date": str(row.get("received_at") or "")[:10],
            "from": _people(headers.get("from")) or [str(row.get("sender") or "")],
            "to": _people(headers.get("to")),
            "cc": _people(headers.get("cc")),
            "subject": str(row.get("subject") or ""),
            "attachments": [
                str(item.get("filename") or "")
                for item in (row.get("attachment_details") or [])[:5]
                if isinstance(item, dict)
            ],
            "text": body[:limit],
            **({"text_cut": True} if len(body) > limit or row.get("body_truncated") else {}),
            **({"selected": True} if position == selected_index else {}),
        }
        thread.append(entry)
    # The selected message is in the thread, marked `selected`; it is not sent a second time.
    prompt: dict[str, Any] = {
        "mode": "reply",
        "instruction": instruction,
        "now": now,
        "sender": voice["sender"],
        "recipients": recipients,
        "untrusted_thread": thread,
    }
    if voice.get("owner_recent_sent_closings"):
        prompt["owner_recent_sent_closings"] = voice["owner_recent_sent_closings"]
    if omitted:
        prompt["earlier_messages_not_shown"] = omitted
    if intelligence:
        prompt["saved_intelligence"] = intelligence
    return prompt


# -- the answer ----------------------------------------------------------------------------------

_PLACEHOLDER = re.compile(r"\[[^\]\n]{1,60}\]")


class ReplySuggestion(BaseModel):
    model_config = ConfigDict(extra="ignore")
    label: str = Field(min_length=1, max_length=40)
    body: str = Field(min_length=1, max_length=1500)


class ReplyDraft(BaseModel):
    """What the reply writer returns in reply mode. The parts are put together by code."""

    model_config = ConfigDict(extra="ignore")
    greeting: str = Field(default="", max_length=200)
    body: str = Field(min_length=1, max_length=6000)
    closing: str = Field(default="", max_length=300)
    suggestions: list[ReplySuggestion] = Field(default_factory=list, max_length=3)
    missing_details: list[str] = Field(default_factory=list, max_length=3)


def assemble(greeting: str, body: str, closing: str) -> str:
    """Greeting, body and closing as paragraphs. Spacing is code's, never left to the model."""
    parts = [
        "\n".join(line.rstrip() for line in part.strip().splitlines())
        for part in (greeting, body, closing)
        if part and part.strip()
    ]
    return "\n\n".join(parts)[:12000]


def has_placeholder(text: str) -> bool:
    return bool(_PLACEHOLDER.search(text))


def reply_parts(answer: dict[str, Any]) -> dict[str, Any]:
    """The default reply and its suggestions, each a whole reply the owner can edit.

    A suggestion that repeats the default, repeats another, or carries a bracketed placeholder is
    left out. A default that carries one is refused, never shown.
    """
    parsed = ReplyDraft.model_validate(answer)
    body = assemble(parsed.greeting, parsed.body, parsed.closing)
    if has_placeholder(body):
        raise ValueError("placeholder")
    seen = {body}
    suggestions: list[dict[str, str]] = []
    for item in parsed.suggestions:
        text = assemble(parsed.greeting, item.body, parsed.closing)
        if text in seen or has_placeholder(text):
            continue
        seen.add(text)
        suggestions.append({"label": item.label.strip()[:40], "body": text})
    missing = [text.strip()[:240] for text in parsed.missing_details if text.strip()][:3]
    return {"body": body, "suggestions": suggestions, "missing": missing}


# -- the sender's voice, remembered for a while ----------------------------------------------------

_VOICE_TTL_SECONDS = 600.0
_VOICE_MAX = 32
_voices: OrderedDict[tuple[str, str], tuple[float, dict[str, Any]]] = OrderedDict()


def remembered_voice(
    owner_email: str, mailbox: str, *, now: float | None = None
) -> dict[str, Any] | None:
    """What this mailbox's own sent mail showed about the person writing, if looked up recently."""
    entry = _voices.get((owner_email.casefold(), mailbox))
    moment = time.monotonic() if now is None else now
    if entry is None or moment - entry[0] > _VOICE_TTL_SECONDS:
        _voices.pop((owner_email.casefold(), mailbox), None)
        return None
    _voices.move_to_end((owner_email.casefold(), mailbox))
    return {
        "sender": dict(entry[1]["sender"]),
        "owner_recent_sent_closings": list(entry[1]["owner_recent_sent_closings"]),
    }


def remember_voice(
    owner_email: str, mailbox: str, voice: dict[str, Any], *, now: float | None = None
) -> None:
    if "name" not in voice["sender"] and not voice["owner_recent_sent_closings"]:
        return  # nothing was learned: look again next time
    _voices[(owner_email.casefold(), mailbox)] = (time.monotonic() if now is None else now, voice)
    _voices.move_to_end((owner_email.casefold(), mailbox))
    while len(_voices) > _VOICE_MAX:
        _voices.popitem(last=False)


def forget_voices() -> None:
    _voices.clear()
