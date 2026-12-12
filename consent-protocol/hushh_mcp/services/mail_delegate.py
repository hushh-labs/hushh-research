"""Who has to act when the owner is asked to pass a request on, settled by code from the whole thread.

A mail can ask the owner to check with someone, ask someone, or hand a job to someone ("can you check
with Jhumma who was meant to reschedule my call?"). The person who must act is then not the sender, and
a reply to the sender ("I will check with Jhumma and get back to you") only holds the matter. The
writer says who that person is; this module does the part a model must not:

* the name must be a real person the thread names, and never the owner or the person writing;
* the address comes from the thread's headers, or else from the owner's own mailbox, and only when
  exactly one address answers to that first name. Never from the model, never from a guess;
* when there is no address, or more than one, the draft says so plainly and is addressed to nobody:
  it is never quietly sent back to the sender.

Pure except `find`, which asks the caller's `search` for the mailbox lookup.
"""

from __future__ import annotations

import re
from collections.abc import Awaitable, Callable, Iterable
from dataclasses import dataclass
from email.utils import getaddresses
from typing import Any

from hushh_mcp.services import mail_roles

MAX_NAME_WORDS = 3
_WORD = re.compile(r"[^\W\d_][\w'’-]*")
_AUTOMATED = re.compile(
    r"(?:^|[._+-])(?:no-?reply|do-?not-?reply|donotreply|mailer-daemon|postmaster|notifications?|bounces?)"
    r"(?=$|[._+@-])",
    re.IGNORECASE,
)


def clean_name(value: Any) -> str | None:
    """A person's name as the writer gave it: letters only, a few words, no title and no address."""
    text = " ".join(str(value or "").split())
    if not text or "@" in text:
        return None
    words = [word for word in _WORD.findall(text) if word.casefold() not in mail_roles.HONORIFICS]
    if not words or len(words) > MAX_NAME_WORDS or len(words[0]) < 2:
        return None
    return " ".join(words)


def _capital(word: str) -> str:
    return word.title() if word.islower() or word.isupper() else word


def _is_automated(address: str) -> bool:
    return bool(_AUTOMATED.search(address.split("@", 1)[0]))


def _thread_text(rows: Iterable[dict[str, Any]]) -> str:
    parts: list[str] = []
    for row in rows:
        headers = row.get("headers_metadata") or {}
        parts.append(str(row.get("body") or ""))
        parts.append(str(row.get("subject") or ""))
        parts.extend(str(headers.get(field) or "") for field in ("from", "to", "cc"))
    return "\n".join(parts)


def named_in_thread(name: Any, rows: list[dict[str, Any]], *, exclude: Iterable[str]) -> str | None:
    """The first name the thread uses for this person, or None.

    None when the name is not a name, is the owner's or the sender's (`exclude`, first names), or is
    nowhere in the conversation: a writer that invents someone is never followed.
    """
    cleaned = clean_name(name)
    if cleaned is None:
        return None
    first = cleaned.split()[0]
    if first.casefold() in {item.casefold() for item in exclude if item}:
        return None
    if not re.search(rf"(?<![\w]){re.escape(first)}(?![\w])", _thread_text(rows), re.IGNORECASE):
        return None
    return _capital(first)


@dataclass(frozen=True)
class Found:
    """Where the address came from: the conversation, the mailbox, nowhere, or several people."""

    address: str | None
    display: str
    source: str  # "thread" | "mailbox" | "none" | "several"


def _matches(first: str, who: mail_roles.Person) -> bool:
    local = who.address.split("@", 1)[0]
    return who.first.casefold() == first.casefold() or (
        not who.name and re.split(r"[._+-]", local)[0].casefold() == first.casefold()
    )


def _people(first: str, values: Iterable[Any], *, avoid: set[str]) -> dict[str, str]:
    """address -> display name, for every person in these header values who answers to `first`."""
    found: dict[str, str] = {}
    for value in values:
        for name, address in getaddresses([str(value or "")]):
            who = mail_roles.person(f"{name} <{address}>" if name else address)
            if who is None or who.address in avoid or _is_automated(who.address):
                continue
            if _matches(first, who):
                found.setdefault(who.address, who.name)
    return found


async def find(
    first: str,
    rows: list[dict[str, Any]],
    *,
    owner_email: str,
    avoid: Iterable[str] = (),
    search: Callable[[str], Awaitable[Iterable[Any]]] | None = None,
) -> Found:
    """The one address that answers to this first name: in the thread first, then in the mailbox."""
    skip = {owner_email.strip().casefold(), *(item.strip().casefold() for item in avoid)}
    in_thread: dict[str, str] = {}
    for row in rows:
        headers = row.get("headers_metadata") or {}
        in_thread.update(
            _people(
                first,
                (headers.get(field) for field in ("from", "to", "cc", "reply_to")),
                avoid=skip,
            )
        )
    if len(in_thread) == 1:
        address, display = next(iter(in_thread.items()))
        return Found(address, display, "thread")
    if len(in_thread) > 1:
        return Found(None, "", "several")
    if search is None:
        return Found(None, "", "none")
    try:
        values = list(await search(first))
    except Exception:
        # A failed lookup is the same as nothing found: the draft says it has no address.
        return Found(None, "", "none")
    in_mailbox = _people(first, values, avoid=skip)
    if len(in_mailbox) == 1:
        address, display = next(iter(in_mailbox.items()))
        return Found(address, display, "mailbox")
    return Found(None, "", "several" if in_mailbox else "none")


def note(first: str, found: Found, *, sender_first: str | None) -> str | None:
    """What the owner is told when this draft cannot be addressed. None when it can."""
    if found.address:
        return None
    toward = f" It is not addressed to {sender_first}." if sender_first else ""
    if found.source == "several":
        text = (
            f"More than one person in your mail answers to {first}, so I did not pick one for you."
            f"{toward} Copy this message and send it to the right {first} from Gmail."
        )
    else:
        text = (
            f"I could not find {first}'s email address in this conversation or your mailbox."
            f"{toward} Copy this message and send it to {first} from Gmail."
        )
    return text[:240]


def subject_for(subject: str) -> str:
    """A message to someone else is not a reply in this thread: the same subject without 'Re:'."""
    text = " ".join(str(subject or "").split())
    return (
        re.sub(r"^(?:(?:re|fwd?)\s*:\s*)+", "", text, flags=re.IGNORECASE)[:998] or "Following up"
    )
