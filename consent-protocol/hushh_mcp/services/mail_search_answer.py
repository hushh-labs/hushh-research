"""What One adds to an answer about emails it found: links to open them, and a card of facts.

Code writes all of it. A fact the model picks for a card is dropped
unless the email itself says it.
"""

from __future__ import annotations

import re
from datetime import datetime
from typing import Any, Literal
from zoneinfo import ZoneInfo

from pydantic import BaseModel, ConfigDict, Field

from hushh_mcp.services.email_mail_brief import _display_name, _mail_text

# How many found emails an answer lists. The rest are counted, never dropped in silence.
MAX_LINKED = 10
_GMAIL = re.compile(
    r"https://mail\.google\.com/mail/(?:u/[\w%.+~-]+/|\?authuser=[\w%.+~-]+)#all/[\w-]+", re.ASCII
)
# A number keeps its separators, so "$1" is never read out of "$1,200".
_TOKEN = re.compile(r"\d+(?:[.,:]\d+)*|\w+|[$€£₹¥]")
_REF = re.compile(
    r"[ \t]*[(\[](?:sources?:?\s*)?mail:\d+(?:(?:,|;| and)\s*mail:\d+)*[)\]]", re.IGNORECASE
)
_LABELLED = re.compile(r"!?\[([^\[\]]*)\]\(([^()\s]*)[^()]*\)")
_BRACKETS = str.maketrans({"[": "(", "]": ")", "\\": ""})
# Stops where Markdown around an address starts, so bold text and tables survive.
_URL = re.compile(r"<?((?:[a-z][a-z0-9+.-]*://|www\.)[^\s()<>*`|]*)>?", re.IGNORECASE)
_FACTS = (
    ("date", "Date"),
    ("time", "Time"),
    ("place", "Place"),
    ("amount", "Total"),
    ("reference", "Reference"),
    ("status", "Status"),
)


class MailFactCard(BaseModel):
    """The facts one email holds. Flat strings only, for the reason ``MailItemGist`` gives."""

    model_config = ConfigDict(extra="forbid", strict=True)
    source_ref: str
    kind: Literal["appointment", "booking", "order", "delivery"]
    title: str
    date: str = Field(default="", description="copied exactly from the email")
    time: str = Field(default="", description="copied exactly from the email")
    place: str = Field(default="", description="copied exactly from the email")
    amount: str = Field(default="", description="copied exactly from the email")
    reference: str = Field(default="", description="copied exactly from the email")
    status: str = Field(default="", description="copied exactly from the email")


def answer_text(text: str) -> str:
    """The interpreter's words. Its links stay, always in full view, so a label cannot name one
    place and open another. An email cannot get One's own "#one-mail" buttons written here."""

    def labelled(match: re.Match[str]) -> str:
        label, url = match.groups()
        return label if url.startswith("#") or url == label else f"{label} {url}".strip()

    # The interpreter's own labels, "(mail:1)", mean nothing to the person.
    text = _LABELLED.sub(labelled, _REF.sub("", text)).translate(_BRACKETS)
    # "<https:x>" is a link too. With a space after it, "<" is only a sign.
    return re.sub(r"<(?!\s)", "< ", _URL.sub(r"\1", text))


def _day(row: dict[str, Any], zone: ZoneInfo) -> str:
    try:
        day = datetime.fromisoformat(str(row.get("received_at"))).astimezone(zone)
    except ValueError:
        return ""
    clock = f"{day.hour % 12 or 12}:{day:%M %p}"
    return f", {day.strftime('%b')} {day.day}, {day.year}, {clock}"


def email_line(
    row: dict[str, Any], number: int, zone: ZoneInfo, *, read: bool = False, here: bool = False
) -> str:
    """One email with its links. ``read`` when its text is already on screen, ``here`` when the
    app opens the email itself, so nobody is sent to Gmail for it."""
    sender = _display_name(row.get("sender"))
    subject = _mail_text(row.get("subject"), 160) or "Open email"
    gmail = str(row.get("gmail_web_link") or "")
    outside = f"[Open in Gmail]({gmail})" if _GMAIL.fullmatch(gmail) else ""
    if here:
        read, outside = False, ""
    if read:
        return outside
    line = (f"**{sender}** · " if sender else "") + f"[{subject}](#one-mail-read-{number})"
    return line + _day(row, zone) + (f" · {outside}" if outside else "")


def _words(text: str) -> str:
    return f" {' '.join(_TOKEN.findall(text.casefold()))} "


def fact_cards(
    rows: list[dict[str, Any]], cards: list[MailFactCard], cited: list[int]
) -> list[dict[str, Any]]:
    """Cards for the cited emails, holding only what each email says word for word."""
    numbers = {rows[number - 1]["source_ref"]: number for number in cited}
    built: list[dict[str, Any]] = []
    for card in cards:
        number = numbers.get(card.source_ref)
        if number is None:
            continue
        row = rows[number - 1]
        said = _words(f"{row.get('subject') or ''}\n{row.get('body') or ''}")
        facts = []
        for name, label in _FACTS:
            value = _mail_text(getattr(card, name), 200)
            if value and _words(value).strip() and _words(value) in said:
                if name == "date" and card.kind in {"order", "delivery"}:
                    label = "Arriving"
                facts.append([label, value])
        # One lone fact is a sentence, not a card.
        if len(facts) < 2:
            continue
        built.append(
            {
                "source_ref": card.source_ref,
                "number": number,
                "kind": card.kind,
                "title": _mail_text(card.title, 80) or card.kind.capitalize(),
                "sender": _display_name(row.get("sender")),
                "facts": facts,
            }
        )
    return built
