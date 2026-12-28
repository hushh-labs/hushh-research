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

import asyncio
import copy
import hashlib
import json
import logging
import re
import time
from collections import OrderedDict
from contextvars import ContextVar
from dataclasses import dataclass
from datetime import datetime, timezone
from email.utils import getaddresses, parseaddr
from typing import Any, Awaitable, Callable
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from hushh_mcp.services import mail_roles
from hushh_mcp.services.mail_card_copy import has_next_step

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


def _owner_part(row: dict[str, Any], owner_email: str) -> str:
    """The owner's part in one message, from its headers: sender, to, cc, or not on it."""
    if _is_owner(row, owner_email):
        return "sender"
    headers = row.get("headers_metadata") or {}
    owner = owner_email.casefold()
    for field, part in (("to", "to"), ("cc", "cc")):
        if any(item.address == owner for item in mail_roles.people(headers.get(field))):
            return part
    return "not_on_it"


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
    hand_over: "mail_roles.HandOver | None" = None,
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
            "owner_is": _owner_part(row, owner_email),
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
    if hand_over is not None:
        # Roles settled by code from the headers; the writer is told them as facts.
        prompt["roles"] = hand_over.facts()
    return prompt


# -- the answer ----------------------------------------------------------------------------------

_PLACEHOLDER = re.compile(r"\[[^\]\n]{1,60}\]|\b(?:TBD|TBC|XXX+)\b|_{3,}")
_NUMBER = re.compile(r"\d[\d,.:/]*\d|\d")
_ADDRESS = re.compile(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+")
_LINK = re.compile(r"https?://[^\s)>\]]+", re.IGNORECASE)
_SENTENCE = re.compile(r"(?<=[.!?])\s+")
_PHRASE = re.compile(r"[^\W\d_]+(?: [^\W\d_]+){0,2}")
_NAME = re.compile(r"[^\W\d_]+(?:[ .'\-][^\W\d_]+)*\.?")

# A default reply is a few short sentences. Longer than this is sent back to be shortened.
MAX_REPLY_CHARS = 600
MAX_NAME_CHARS = 60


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
    # Set only when the email asks the owner to pass the matter to someone else: that person's name.
    delegate: str = Field(default="", max_length=80)


def clean_person_name(value: Any) -> str | None:
    """A name fit to sign with: letters, spaces and . ' - only, never an address, id or number.

    A name typed in lower or upper case is shown in ordinary capitals. Anything else is refused, so
    the sign-off is either the person's real name or nothing.
    """
    text = " ".join(str(value or "").split())
    if not text or len(text) > MAX_NAME_CHARS or not _NAME.fullmatch(text):
        return None
    return text.title() if text == text.lower() or text == text.upper() else text


# Whole phrases only, so "Thanks Priya" to one person never becomes how every email ends.
_CLOSING = re.compile(
    r"(?:many |with )?thanks(?: again| so much)?|thank you(?: again| so much)?|cheers|take care"
    r"|(?:all the )?best(?: wishes)?|(?:with )?(?:\w+ )?(?:regards|wishes)"
    r"|(?:yours )?(?:sincerely|faithfully|truly)|warmly",
    re.IGNORECASE,
)
_FORMAL_CLOSING = re.compile(
    r"(?:\w+ ){0,2}regards|(?:yours )?(?:sincerely|faithfully|truly)", re.IGNORECASE
)


def usual_closing(samples: list[str] | None) -> str:
    """How the owner ends their own emails, from the newest one that shows it, or nothing."""
    for sample in samples or []:
        for line in reversed(sample.splitlines()):
            phrase = line.strip().rstrip(",.! ")
            if _CLOSING.fullmatch(phrase):
                return phrase
    return ""


def sign_off(closing: str, name: str | None, usual: str = "") -> str:
    """The sign-off phrase, then the verified name, or nothing when no name is known.

    The owner's own usual phrase comes first. Without one the model's phrase stands, except that a
    formal one the owner never used becomes a plain "Thanks".

    The model supplies only the phrase. It never writes the name, so it cannot sign as someone else
    or guess one; and a sign-off with no name under it is left out rather than left hanging.
    """
    if not name:
        return ""
    phrase = next(
        (line.strip() for line in str(closing or "").splitlines() if line.strip()), ""
    ).rstrip(",.! ")
    if usual:
        phrase = usual
    elif (
        not _PHRASE.fullmatch(phrase)
        or _FORMAL_CLOSING.fullmatch(phrase)
        or phrase.casefold() in name.casefold().split()
        or phrase.casefold().startswith(name.casefold())
    ):
        phrase = "Thanks"
    return f"{phrase},\n{name}"


def assemble(greeting: str, body: str, closing: str) -> str:
    """Greeting, body and sign-off as paragraphs. Spacing is code's, never left to the model."""
    parts = [
        "\n".join(line.rstrip() for line in part.strip().splitlines())
        for part in (greeting, body, closing)
        if part and part.strip()
    ]
    return "\n\n".join(parts)[:12000]


def has_placeholder(text: str) -> bool:
    return bool(_PLACEHOLDER.search(text))


def _fact_tokens(text: str) -> set[str]:
    found = {m.group(0).rstrip(".,:/") for m in _NUMBER.finditer(text)}
    found |= {m.group(0).casefold() for m in _ADDRESS.finditer(text)}
    found |= {m.group(0).rstrip(".,").casefold() for m in _LINK.finditer(text)}
    return {token for token in found if token}


def _parts(token: str) -> set[str]:
    return {token, *(piece for piece in re.split(r"[,.:/]", token) if piece)}


def ungrounded(text: str, known: str) -> list[str]:
    """Numbers, addresses and links in `text` that nothing the model was shown contains.

    A number counts as shown when the conversation holds it whole or as a part of a longer figure
    (10 in 10:00), so ordinary rewording is never flagged but a made-up figure is.
    """
    shown: set[str] = set()
    for token in _fact_tokens(known):
        shown |= _parts(token)
    lowered = known.casefold()
    loose = []
    for token in _fact_tokens(text):
        if "@" in token or token.startswith("http"):
            if token not in lowered:
                loose.append(token)
        elif not _parts(token) <= shown:
            loose.append(token)
    return sorted(loose)


def _drop_sentences_with(text: str, tokens: list[str]) -> str:
    kept = [
        part
        for part in _SENTENCE.split(text)
        if not any(token.casefold() in part.casefold() for token in tokens)
    ]
    return " ".join(kept).strip()


def reply_parts(
    answer: dict[str, Any],
    *,
    name: str | None = None,
    known: str = "",
    answers_a_request: bool = False,
    usual: str = "",
) -> dict[str, Any]:
    """The default reply and its suggestions, each a whole reply the owner can edit.

    `problems` lists what must be repaired before the owner sees it: a placeholder, a reply that is
    longer than a few short sentences, or a number, address or link that the conversation does not
    contain. A suggestion that repeats the default, repeats another, carries a placeholder or states
    a fact the conversation does not hold is left out. The name under the sign-off is the verified
    one, or no sign-off at all.
    """
    parsed = ReplyDraft.model_validate(answer)
    closing = sign_off(parsed.closing, name, usual)
    body = assemble(parsed.greeting, parsed.body, closing)
    problems: list[str] = []
    if has_placeholder(body):
        problems.append("placeholder")
    if len(parsed.body) > MAX_REPLY_CHARS:
        problems.append("too_long")
    loose = ungrounded(parsed.body, known) if known else []
    if loose:
        problems.append("ungrounded:" + ",".join(loose[:6]))
    # Only a reply to an open request has to say something: a thank-you to an approval is complete.
    if answers_a_request and not has_next_step(parsed.body):
        problems.append("no_next_step")
    seen = {body}
    suggestions: list[dict[str, str]] = []
    for item in parsed.suggestions:
        text = assemble(parsed.greeting, item.body, closing)
        if text in seen or has_placeholder(text) or (known and ungrounded(item.body, known)):
            continue
        seen.add(text)
        suggestions.append({"label": item.label.strip()[:40], "body": text})
    missing = [text.strip()[:240] for text in parsed.missing_details if text.strip()][:3]
    return {
        "body": body,
        "suggestions": suggestions,
        "missing": missing,
        "delegate": parsed.delegate.strip(),
        "problems": problems,
        "_loose": loose,
    }


Writer = Callable[[dict[str, Any]], Awaitable[dict[str, Any]]]


class WritingChoice(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, str_strip_whitespace=True)
    text: str = Field(min_length=5, max_length=140)
    evidence: str = Field(min_length=4, max_length=100)


class WritingChoices(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    directions: list[WritingChoice] = Field(min_length=2, max_length=2)


def _normalized(text: str) -> str:
    return " ".join(text.casefold().split()).strip(" .!?,:;")


async def write_directions(prompt: dict[str, Any], write: Writer) -> list[str]:
    """Validate the writer's two choices against email text. Never invent missing suggestions."""
    sources = [
        _normalized(row.get(field) or "")
        for row in prompt["untrusted_thread"]
        for field in ("subject", "text")
    ]
    known = "\n".join(sources)
    for attempt in range(2):
        answer = await write(
            prompt
            if not attempt
            else {
                **prompt,
                "revision": {
                    "fix": "Return two distinct choices, each containing its own exact topic phrase from this thread."
                },
            }
        )
        try:
            choices = WritingChoices.model_validate(answer).directions
        except ValueError:
            continue
        texts = [_normalized(choice.text) for choice in choices]
        if texts[0] == texts[1]:
            continue
        for choice, text in zip(choices, texts, strict=True):
            phrase = _normalized(choice.evidence)
            if (
                len(phrase) < 4
                or phrase not in text
                or not any(phrase in row for row in sources)
                or has_placeholder(text)
                or _ADDRESS.search(text)
                or _LINK.search(text)
                or ungrounded(text, known)
                or "\n" in choice.text
            ):
                break
        else:
            return [choice.text for choice in choices]
    raise ValueError("directions")


def _complete_reply(answer: dict[str, Any], prompt: dict[str, Any]) -> tuple[str, bool]:
    """Keep writing instructions out of the two recipient-facing paragraphs."""

    def paragraph(key: str) -> str:
        value = answer.get(key)
        return " ".join(value.split()) if isinstance(value, str) else ""

    opening, step = paragraph("body"), paragraph("next_step")
    paragraphs = {_normalized(opening), _normalized(step)}
    note = _normalized(prompt.get("owner_note") or "")
    body = assemble("", opening, step)
    echoed = any(
        value and (value in paragraphs or (len(value.split()) >= 4 and value in _normalized(body)))
        for value in (note, _normalized(prompt["instruction"]))
    )
    return body, len(paragraphs) == 2 and "" not in paragraphs and not echoed


_NO_NEXT_STEP_NOTE = "The reply only thanks: add the answer, a question or a time before sending."
_SCHEDULING = re.compile(
    r"\b(?:demo|meeting|call|appointment|slot|schedule|reschedul\w*|availab\w*|session|interview)\b",
    re.IGNORECASE,
)


def _echoes_request(body: str, thread: list[dict[str, Any]]) -> bool:
    """Compare contiguous phrasing within a single received message, never across turns."""
    width = 7

    def phrases(text: str):
        words = re.findall(r"[\w']+", text.casefold().replace("’", "'"))
        for start in range(len(words) - width + 1):
            yield tuple(words[start : start + width])

    reply = set(phrases(body))
    return bool(reply) and any(
        not reply.isdisjoint(phrases(str(message.get("text") or "")))
        for message in thread
        if message.get("direction") == "received"
    )


_FIXES = {
    "incomplete_email": (
        "Write the context in body and the next step in next_step. Each needs its own sentence. "
        "Address the recipient directly. Never restate the writing instruction."
    ),
    "echoed_request": (
        "Answer in your own words. Do not copy seven consecutive words from the incoming mail. "
        "Keep names, dates, amounts and required scheduling proposals exact. Change the surrounding phrasing."
    ),
    "missed_meeting": "Apologise with Sorry and offer every supplied proposal verbatim. Ask to confirm one.",
    "no_next_step": (
        "The reply only thanks or acknowledges. Rewrite it so it carries the concrete next step the "
        "conversation calls for: the answer, the question to ask, a proposal, or a decision, using only "
        "facts in the thread. If a date or time in the thread has already passed (compare it with `now`), "
        "do not confirm it as upcoming: propose a new time from proposals when supplied."
    ),
}


def _fix_for(problems: list[str]) -> str:
    base = "Rewrite the whole reply and fix exactly these problems; change nothing else."
    notes = [text for code, text in _FIXES.items() if code in problems]
    return " ".join([base, *notes])


Perspective = Callable[[str], list[str]]


@dataclass(frozen=True)
class Delegation:
    """How a message written for someone other than the sender is judged, when the writer names one.

    `named` turns the name the writer gave into the first name the conversation uses for that person
    (None when it is not a person to follow); `faults` judges the finished message for that person.
    """

    named: Callable[[str], str | None]
    faults: Callable[[str, str], list[str]]


# --- watching a draft being written ---------------------------------------------------------------
# A caller that wants the owner to see the wait (the stream route) binds a callback for the length of
# one draft. It hears real events only: a stage when the work moves to it, and the words the writer
# has produced so far. Nothing here changes what is written, checked or returned.
_PROGRESS: ContextVar[Callable[[str, dict[str, Any]], None] | None] = ContextVar(
    "mail_draft_progress", default=None
)


def bind_progress(callback: Callable[[str, dict[str, Any]], None]):
    return _PROGRESS.set(callback)


def release_progress(token) -> None:
    _PROGRESS.reset(token)


def watching() -> bool:
    return _PROGRESS.get() is not None


def report(kind: str, **data: Any) -> None:
    callback = _PROGRESS.get()
    if callback is None:
        return
    try:
        callback(kind, data)
    except Exception:  # noqa: BLE001 - watching a draft never breaks it
        _logger.debug("mail_draft_progress_failed")


_ESCAPES = {"n": "\n", "t": "\t", "r": "", "b": "", "f": "", "/": "/", "\\": "\\", '"': '"'}


def _string_after(raw: str, key: str) -> str | None:
    """The JSON string value of `key` as far as it has been written, or None before it starts."""
    start = re.search(r'"' + re.escape(key) + r'"\s*:\s*"', raw)
    if start is None:
        return None
    out: list[str] = []
    i, n = start.end(), len(raw)
    while i < n:
        char = raw[i]
        if char == '"':
            break
        if char != "\\":
            out.append(char)
            i += 1
            continue
        if i + 1 >= n:
            break
        escape = raw[i + 1]
        if escape == "u":
            digits = raw[i + 2 : i + 6]
            if len(digits) < 4:
                break
            try:
                out.append(chr(int(digits, 16)))
            except ValueError:
                pass
            i += 6
            continue
        out.append(_ESCAPES.get(escape, escape))
        i += 2
    return "".join(out)


def partial_reply_text(raw: str) -> str:
    """The greeting and body the writer has produced so far, from its JSON answer as it grows.

    This is what the owner watches appear. The sign-off, the checks and any repair come after it, so
    the finished draft can differ; it replaces this text when it is ready.
    """
    body = _string_after(raw, "body")
    if body is None:
        return ""
    greeting = (_string_after(raw, "greeting") or "").strip()
    return f"{greeting}\n\n{body}" if greeting else body


async def write_reply(
    prompt: dict[str, Any],
    write: Writer,
    *,
    name: str | None,
    perspective: Perspective | None = None,
    fallback: Callable[[], dict[str, str]] | None = None,
    greet: str | None = None,
    delegation: Delegation | None = None,
) -> dict[str, Any]:
    """Ask the writer once, check the answer in code, and ask again once if it broke a rule.

    The check is deterministic, so the reply the owner sees never depends on the model having
    followed the instruction. The second ask names what to fix and shows the first attempt. A reply
    that still holds a placeholder is refused; one that only states unsupported facts has those
    sentences removed; one that is merely long is kept.

    `perspective` judges the finished reply against the roles code settled (who it goes to, whether it
    asks for news the owner owes, whom it greets). A reply that still fails it after the second ask is
    never shown: `fallback` is a reply code writes from the roles alone, or the draft is refused.
    """
    known = json.dumps(prompt, ensure_ascii=False)
    usual = usual_closing(prompt.get("owner_recent_sent_closings"))
    # The guided writer returns an explicit next_step paragraph. A question-mark or
    # commitment heuristic would reject a truthful acknowledgement and invite a promise.
    asks = not prompt.get("tone") and bool(prompt.get("saved_intelligence"))

    def faults(parts: dict[str, Any]) -> list[str]:
        if parts.get("delegate"):
            first = delegation.named(parts["delegate"]) if delegation else None
            if delegation is None or first is None:
                return ["delegate_unknown"]
            return delegation.faults(parts["body"], first)
        return perspective(parts["body"]) if perspective else []

    async def ask(asked: dict[str, Any]) -> dict[str, Any]:
        report("stage", stage="writing", again="revision" in asked)
        result = await write(asked)
        report("stage", stage="reviewing")
        # The message is for someone the conversation names: that person, by first name, is greeted.
        named = (
            delegation.named(str(result.get("delegate") or ""))
            if delegation and isinstance(result, dict) and result.get("delegate")
            else None
        )
        if named:
            return {**result, "greeting": f"Hi {named},"}
        # The greeting is the first name of the person the reply goes to. Code sets it when the writer
        # greeted anyone else, so a reply is never addressed to the wrong person by name.
        if (greet or prompt.get("tone")) and isinstance(result, dict):
            # A transport display name can differ from the writer's signature.
            # Accept the model's greeting only with an exact signed tail on the
            # selected incoming message. The envelope and role checks still apply.
            signed = str(result.get("signed_by") or "").strip()
            selected: dict[str, Any] = next(
                (
                    row
                    for row in prompt.get("untrusted_thread", [])
                    if row.get("selected") and row.get("direction") == "received"
                ),
                {},
            )
            if (
                signed.isalpha()
                and len(signed) <= 40
                and not selected.get("text_cut")
                and not prompt.get("roles")
                and not result.get("delegate")
                and mail_roles.greeting_name(str(result.get("greeting") or "")) == signed
                and re.search(
                    r"(?<!\w)" + re.escape(signed) + r"[.!\s]*$",
                    _authored_tail(str(selected.get("text") or "")),
                )
            ):
                return {**result, "greeting": f"Hi {signed},"}
            if not greet:
                return {**result, "greeting": "Hello,"}
            if prompt.get("tone"):
                # A matching first word does not verify an extra surname or a second greeting line.
                return {**result, "greeting": f"Hi {greet},"}
            named = mail_roles.greeting_name(str(result.get("greeting") or ""))
            if named is None or named.split()[0].casefold() != greet.casefold():
                result = {**result, "greeting": f"Hi {greet},"}
            else:
                # The right person, written without the comma a greeting line ends in: code adds it.
                line = str(result.get("greeting") or "").strip()
                if line and not line.endswith(","):
                    result = {**result, "greeting": f"{line.rstrip('.!:;')},"}
        return result

    answer = await ask(prompt)

    def checked(answer: dict[str, Any]) -> dict[str, Any]:
        complete = True
        if prompt.get("tone"):
            body, complete = _complete_reply(answer, prompt)
            answer = {**answer, "body": body, "suggestions": []}
        try:
            parts = reply_parts(answer, name=name, known=known, answers_a_request=asks, usual=usual)
        except ValidationError:
            if not prompt.get("tone"):
                raise
            # Missing paragraphs or malformed fields get the same single repair as an echo.
            # Never use raw invalid output as either a recipient address or a draft.
            return {"body": "", "problems": ["incomplete_email"]}
        if not complete:
            parts["problems"].append("incomplete_email")
        if prompt.get("tone") and not name:
            parts["body"] = assemble("", parts["body"], "Thank you.")
        if _echoes_request(parts["body"], prompt.get("untrusted_thread") or []):
            parts["problems"].append("echoed_request")
        if "proposals" in prompt:
            from hushh_mcp.services.mail_proposals import valid

            if not valid(parts["body"], prompt["proposals"]):
                parts["problems"].append("missed_meeting")
        return parts

    parts = checked(answer)
    wrong = faults(parts)
    if parts["problems"] or wrong:
        again = {
            **prompt,
            "revision": {
                "problems": [*parts["problems"], *wrong],
                "previous_body": parts["body"][: MAX_REPLY_CHARS * 2],
                "fix": " ".join(
                    part
                    for part in (_fix_for(parts["problems"]), mail_roles.fix_for(wrong))
                    if part
                ),
            },
        }
        answer = await ask(again)
        parts = checked(answer)
        wrong = faults(parts)
    if prompt.get("tone") and (wrong or parts["problems"]):
        # A guessed role, echoed instruction or unsupported fact requires another owner review.
        raise ValueError("guided_reply")
    if wrong:
        # A backwards reply is never shown. Code writes the plain one the roles call for, or there is none.
        if fallback is None:
            raise ValueError("perspective")
        answer = fallback()
        parts = reply_parts(answer, name=name, known="", answers_a_request=False, usual=usual)
        parts["suggestions"] = []
    if parts.get("delegate") and delegation is not None:
        # Kept only as the first name the conversation uses, so what the caller addresses is verified.
        parts["delegate"] = delegation.named(parts["delegate"]) or ""
    if "placeholder" in parts["problems"]:
        raise ValueError("placeholder")
    if parts["_loose"]:
        cut = _drop_sentences_with(str(answer.get("body") or ""), parts["_loose"])
        if not cut:
            raise ValueError("ungrounded")
        parts = reply_parts(
            {**answer, "body": cut}, name=name, known=known, answers_a_request=asks, usual=usual
        )
    if "no_next_step" in parts["problems"]:
        # Asked twice and it still only thanks. The reply is not hidden, but it is not passed off as an
        # answer either: the owner is told what it lacks, and where the thread is about a time, offered
        # the one question that always applies.
        parts["missing"] = [*parts["missing"], _NO_NEXT_STEP_NOTE][:3]
        if _SCHEDULING.search(known):
            availability = assemble(
                str(answer.get("greeting") or ""),
                "Could you let me know a time that works for you?",
                sign_off(str(answer.get("closing") or ""), name, usual),
            )
            if all(item["body"] != availability for item in parts["suggestions"]):
                parts["suggestions"] = [
                    {"label": "Ask for availability", "body": availability},
                    *parts["suggestions"],
                ][:3]
    if "proposals" in prompt:
        from hushh_mcp.services.mail_proposals import valid

        if not valid(parts["body"], prompt["proposals"]):
            raise ValueError("missed_meeting")
        parts["suggestions"] = [
            s for s in parts["suggestions"] if valid(s["body"], prompt["proposals"])
        ]
    parts.pop("_loose", None)
    parts.pop("problems", None)
    return parts


# -- a draft written for this exact conversation and ask is the draft the owner keeps getting --------

# Opening the same card twice is the same draft, word for word: a model answers a little differently
# each time, and a prompt that carries the clock changes every minute, so what was written is kept.
# Held in the pod's memory only, keyed by the whole conversation and the whole ask: a new message in
# the conversation, another instruction, other items on the card, or another day writes a new one.
_DRAFT_TTL_SECONDS = 12 * 3600.0
_DRAFT_MAX = 64
_drafts: OrderedDict[str, tuple[float, dict[str, Any]]] = OrderedDict()


def draft_key(
    *, owner: str, connection: str, source: str, rows: list[dict[str, Any]], ask: Any
) -> str:
    """One digest of everything the draft depends on, and nothing it does not (not the clock's time)."""
    shown = [
        {
            "at": str(row.get("received_at") or ""),
            "subject": str(row.get("subject") or ""),
            "body": str(row.get("body") or ""),
            "headers": {
                field: str((row.get("headers_metadata") or {}).get(field) or "")
                for field in ("from", "to", "cc", "reply_to")
            },
            "files": [
                str(item.get("filename") or "")
                for item in (row.get("attachment_details") or [])
                if isinstance(item, dict)
            ],
        }
        for row in rows
    ]
    text = json.dumps(
        [owner, connection, source, shown, ask], ensure_ascii=False, sort_keys=True, default=str
    )
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def remembered_draft(key: str, *, now: float | None = None) -> dict[str, Any] | None:
    now = time.monotonic() if now is None else now
    held = _drafts.get(key)
    if held is None:
        return None
    if now - held[0] > _DRAFT_TTL_SECONDS:
        _drafts.pop(key, None)
        return None
    _drafts.move_to_end(key)
    return copy.deepcopy(held[1])


def remember_draft(key: str, draft: dict[str, Any], *, now: float | None = None) -> None:
    now = time.monotonic() if now is None else now
    _drafts[key] = (now, copy.deepcopy(draft))
    _drafts.move_to_end(key)
    while len(_drafts) > _DRAFT_MAX:
        _drafts.popitem(last=False)


def forget_drafts() -> None:
    _drafts.clear()


# -- the name Gmail itself holds for the mailbox ---------------------------------------------------

_IDENTITY_TTL_SECONDS = 12 * 3600.0
_IDENTITY_MISS_SECONDS = (
    600.0  # Gmail has no name set: look again in a few minutes, not every draft
)
_IDENTITY_ERROR_SECONDS = 60.0  # the lookup failed: a drafting burst does not hammer it
_IDENTITY_MAX = 64
_identities: OrderedDict[tuple[str, str], tuple[float, str | None]] = OrderedDict()


def remembered_identity(
    owner_email: str, mailbox: str, *, now: float | None = None
) -> tuple[bool, str | None]:
    """(known, name): what Gmail said for this mailbox lately, including that it said nothing."""
    key = (owner_email.casefold(), mailbox)
    entry = _identities.get(key)
    moment = time.monotonic() if now is None else now
    if entry is None or moment >= entry[0]:
        _identities.pop(key, None)
        return False, None
    _identities.move_to_end(key)
    return True, entry[1]


def remember_identity(
    owner_email: str, mailbox: str, name: str | None, *, lasts: float, now: float | None = None
) -> None:
    key = (owner_email.casefold(), mailbox)
    _identities[key] = ((time.monotonic() if now is None else now) + lasts, name)
    _identities.move_to_end(key)
    while len(_identities) > _IDENTITY_MAX:
        _identities.popitem(last=False)


def forget_identities() -> None:
    _identities.clear()


async def gmail_display_name(new_reader: Any, owner_email: str, mailbox: str) -> str | None:
    """The mailbox's own display name from Gmail's `sendAs` settings, remembered per mailbox.

    The name is Gmail's, never guessed: it is used only if it is a real name (letters, no digits or
    addresses), and where Gmail has none, or the lookup cannot be made, the answer is simply None.
    A failed lookup never fails a draft, and logs only what kind of failure it was.
    """
    known, name = remembered_identity(owner_email, mailbox)
    if known:
        return name
    try:
        raw = await asyncio.wait_for(new_reader().get_send_as_display_name(owner_email), 10.0)
    except Exception as error:
        _logger.warning("mail_draft_gmail_name_unavailable reason=%s", type(error).__name__)
        remember_identity(owner_email, mailbox, None, lasts=_IDENTITY_ERROR_SECONDS)
        return None
    name = clean_person_name(raw)
    remember_identity(
        owner_email, mailbox, name, lasts=_IDENTITY_TTL_SECONDS if name else _IDENTITY_MISS_SECONDS
    )
    return name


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
