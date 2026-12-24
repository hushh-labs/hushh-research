"""What One's last reply actually asked, so a short answer is read as the answer to that.

A tool result telling One to ask about an address does not mean One asked it. When the reply
was "30 minutes?", the owner's "yes" is about the length. This reads the reply the owner saw.
Wording it does not recognise is not a question about the person, so One asks once more.
"""

from __future__ import annotations

import re
from collections.abc import Collection
from typing import Literal

from hushh_mcp.services.spoken_name_resolver import normalize_spoken_name

Purpose = Literal["take", "leave_out"]

_SENTENCE = re.compile(r"(?<=[.?!।؟])\s+|\n+")
_THEN_DOMAIN = r"(?:\s*[(@]\s*|\s+at\s+)"  # "j… (mail.example)" or "j… at mail.example"
_MASK = re.compile(rf"(?<=\w)(?:\.{{3}}|\*{{2,}})(?=\w*{_THEN_DOMAIN})")
_MARKUP = re.compile(r"[*_`\"“”]+")
_WHEN = re.compile(
    r"\b\d{1,3}(?::\d\d)?[\s-]*(?:m|mins?|minutes?|h|hrs?|hours?|am|pm|baje)\b|\b\d{1,2}:\d\d\b"
)
_LEAVE = re.compile(
    r"\b(?:leav(?:e|ing)|left|skip(?:ping)?|remov(?:e|ing)|drop(?:ping)?|without|exclud(?:e|ing)"
    r"|tak(?:e|ing) .{1,40} off|hata)\b"
)
# A question that points back at the person or address just shown, without repeating it.
_POINTS_BACK = re.compile(
    r"\bus(?:e|ing) (?:it|this|that|them|him|her)\b"
    r"|\b(?:this|that|right|correct) (?:[\w-]+ ){0,2}"
    r"(?:address|e-?mail|mailbox|person|contact)\b"
    r"|\b(?:invit(?:e|ing)|add(?:ing)?|includ(?:e|ing)|go with|send it to|do you mean|did you mean)"
    r" (?:it|this|that|them|him|her)\b"
    r"|\bwho you mean[t]?\b|\buse kar|\b(?:yeh?|ye wala|wahi) use\b"
)
_INVITES = re.compile(r"\b(?:invit(?:e|ing)|includ(?:e|ing))\b")
# These could point at a time just as well: "Is that right for 30 minutes?"
_POINTS_LOOSELY = re.compile(
    r"\b(?:this|that|right|correct) one\b"
    r"|\b(?:is|was) (?:it|this|that) (?:the )?(?:right|correct|ok|okay|him|her|them|his|hers)\b"
)
_LISTED = re.compile(r"^\s*(\d)[.)]\s+(.+)$", re.M)
# "Use 1?" or "draft the email to 1?", but never "move it to 1?" or "use 1 hour?".
_BY_NUMBER = re.compile(
    r"\b(?:us(?:e|ing)|option|number|pick|choose|go with|(?:draft|send|write)\b[^.?]{0,30}? to)"
    r" (\d)\b(?![:.]\d|\s*(?:m|mins?|minutes?|h|hrs?|hours?|am|pm|baje)\b)"
)
_USES_ADDRESS = re.compile(r"\buse\b.{1,60}\b(?:address|e-?mail)\b")
_ANY_HINT = re.compile(rf"\w…\w*{_THEN_DOMAIN}")


def _shows_address(text: str, address: str) -> bool:
    """The address itself, or the masked hint One was given for it."""
    username, _, domain = address.casefold().rpartition("@")
    if not username:
        return False
    whole = rf"(?<![\w.+-]){re.escape(address.casefold())}"
    hint = rf"(?<!\w){re.escape(username[0])}…\w*{_THEN_DOMAIN}{re.escape(domain)}"
    # "past.example.net" is another mailbox. A full stop after the address is not.
    return bool(re.search(rf"(?:{whole}|{hint})(?![\w-]|\.\w)", text))


def _shows_name(text: str, names: Collection[str]) -> bool:
    said = set(normalize_spoken_name(text).split())
    return any(
        len(word) >= 2 and word in said
        for name in names
        if "@" not in name
        for word in normalize_spoken_name(name).split()
    )


def asked_about(
    reply: str, names: Collection[str], address: str = "", *, purpose: Purpose = "take"
) -> bool:
    """Whether the last thing this reply asked is about this person, for this purpose.

    With an ``address``, that address has to be shown: a name alone never says which mailbox.
    """
    text = _MARKUP.sub("", _MASK.sub("…", reply.casefold()))

    def shows(part: str) -> bool:
        return _shows_address(part, address) if address else _shows_name(part, names)

    if not shows(text):
        return False
    parts = [part.strip() for part in _SENTENCE.split(text) if part.strip()]
    numbers = {number for number, line in _LISTED.findall(text) if shows(line)}
    questions = [part for part in parts if part.rstrip(")]'’ ").endswith(("?", "؟"))]

    def about(part: str) -> bool:
        if purpose == "leave_out":
            return bool(_LEAVE.search(part))
        if _LEAVE.search(part) and not re.search(r"\bor\b", part):
            return False  # "Should I skip Jhumma?" A yes to that is the opposite.
        if _INVITES.search(part) and _shows_name(part, names):
            return True
        if any(number in numbers for number in _BY_NUMBER.findall(part)):
            return True
        if _USES_ADDRESS.search(part) and _shows_name(part, names):
            return True
        loosely = _POINTS_LOOSELY.search(part) and not _WHEN.search(part)
        return shows(part) or bool(_POINTS_BACK.search(part) or loosely)

    if not questions:  # "Reply 1 to use that address. Nothing is booked yet."
        offers = [
            place
            for place, part in enumerate(parts)
            if about(part) and (_POINTS_BACK.search(part) or re.search(r"\buse\b", part))
        ]
        later = parts[offers[-1] + 1 :] if offers else parts
        return about(parts[-1]) or bool(offers and not any(map(_WHEN.search, later)))
    # "Shall I book it? Reply yes to use that address." says what the yes is for.
    after = parts[parts.index(questions[-1]) + 1 :]
    if any(_POINTS_BACK.search(part) and about(part) for part in after):
        return True
    for part in reversed(questions):
        if about(part):
            return True
        if not _ANY_HINT.search(part):  # The same question about someone else may come after.
            return False
    return False


__all__ = ["Purpose", "asked_about"]
