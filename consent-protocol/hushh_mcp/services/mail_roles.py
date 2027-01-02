"""Who is who in a conversation, worked out by code from the headers, before any reply is written.

A reply writer that only sees the latest mail can get every role backwards. The real failure this
module exists for: a designer on emergency leave wrote to a client, "I'll get you in touch with
another team member to schedule a new call", and copied her manager. The manager's mailbox was asked
for a reply and wrote to the designer, asking her for "an update on the rescheduled call" and for news
from "another team member": the manager had taken herself for the client, and the person on leave for
the person to chase.

Code settles the roles here and hands the writer verified facts:

* every person on every message, as the sender, a recipient or a copied person;
* whether a message hands the conversation over: someone says another colleague will follow up, the
  mailbox owner is on the message but is not the person waiting, and the owner has not yet written to
  the person waiting;
* whom the hand-over is addressed to, who handed it over, and whether the sender said they are away.

It also checks a finished reply against those roles (`check_reply`), so a backwards reply is never
shown whatever the writer did: it is sent back once with the fix, then replaced by a plain reply that
code writes from the roles (`handover_reply`), or refused. Roles that cannot be settled are said so
and both readings are offered; nothing is guessed.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from email.utils import getaddresses, parseaddr
from typing import Any

# What a colleague is called when someone hands the conversation to them.
_COLLEAGUE = (
    r"(?:another|an?\s+other|a|one\s+of\s+(?:my|our)|someone\s+(?:else\s+)?(?:from|on|in)\s+(?:my|our|the))"
    r"\s+(?:(?:senior|junior|other)\s+)?(?:team\s*members?|colleagues?|teammates?|members?\s+of\s+(?:my|our)\s+team)"
    r"|(?:my|our)\s+(?:manager|lead|team\s*lead|supervisor|colleagues?|teammates?|senior|boss)"
    r"|someone\s+(?:else\s+)?(?:from|on|in)\s+(?:my|our|the)\s+team"
)
# What that colleague is going to do.
_ACTION = (
    r"follow(?:ing)?[\s-]?up|reach(?:ing)?\s+out|get(?:ting)?\s+in\s+touch|be\s+in\s+touch|"
    r"contact(?:ing)?\s+you|take(?:s|n)?\s+over|pick(?:ing)?\s+(?:this|it|that)\s+up|"
    r"re-?schedul\w*|schedul\w*|connect(?:ing)?\s+you|assist(?:ing)?\s+you|help(?:ing)?\s+you|"
    r"get(?:ting)?\s+back\s+to\s+you|reply(?:ing)?\s+to\s+you|write(?:ing)?\s+to\s+you"
)
_HAND_OVER = re.compile(
    rf"(?=.*\b(?:{_COLLEAGUE}))(?=.*\b(?:{_ACTION}))", re.IGNORECASE | re.DOTALL
)
_AWAY = re.compile(
    r"\b(?:on|taking|going\s+on|am\s+on|i'?m\s+on)\s+(?:an?\s+)?(?:emergency|medical|sick|annual|maternity|"
    r"paternity|personal|family|unplanned)?\s*(?:leave|vacation|holiday)\b|\bout\s+of\s+(?:the\s+)?office\b|"
    r"\bunavailable\b|\bnot\s+available\b|\bemergency\b|\bunwell\b|\bsick\b|\bunable\s+to\s+(?:attend|join|make)\b",
    re.IGNORECASE,
)
# A colleague named in the sentence: "my colleague Priya", or "Priya will take over". Case matters here:
# a capitalised word right after the role word, or before "will" and a follow-up verb.
_NAMED_AFTER_ROLE = re.compile(
    r"\b(?:colleague|teammate|team\s*member|manager|lead|team\s*lead|supervisor|boss|senior)\s+"
    r"([A-Z][\w'’-]+)"
)
_NAMED_BEFORE_WILL = re.compile(
    rf"\b([A-Z][\w'’-]+)\s+(?:will|shall|is\s+going\s+to|'ll)\b[^.]*?\b(?:{_ACTION})"
)
_NOT_A_NAME = frozenset(
    "i we she he they it this that someone another one there who you the our my please thanks".split()
)
_SENTENCE = re.compile(r"(?<=[.!?])\s+|\n+")
_SCHEDULING = re.compile(
    r"\b(?:call|meeting|appointment|slot|schedul\w*|re-?schedul\w*|availab\w*|session|interview|demo)\b",
    re.IGNORECASE,
)

# A reply that asks the person it writes to for news of something the mailbox owner owes.
_ASKS_FOR_NEWS = re.compile(
    r"(?:(?:share|send|give|provide|post|let\s+me\s+have|let\s+me\s+know)\s+(?:me\s+)?(?:with\s+me\s+)?"
    r"(?:an?\s+|the\s+|any\s+|some\s+)?(?:quick\s+|brief\s+|short\s+)?(?:update|status|news|progress)\b)|"
    r"\bany\s+(?:update|news|progress)\b|\bhaven'?t\s+(?:yet\s+)?heard\b|"
    r"\b(?:still\s+)?waiting\s+(?:for|on|to\s+hear)\b|\bhave\s+you\s+(?:heard|received|had)\b|"
    r"\b(?:an\s+)?update\s+on\b|\bwhere\s+(?:are|do)\s+(?:we|things)\b|\bstatus\s+of\b",
    re.IGNORECASE,
)
_FIRST_PERSON_ACTION = re.compile(
    r"\b(?:i'?ll|i\s+will|i'?m\s+(?:going\s+to|taking|picking|happy\s+to|glad\s+to|here\s+to|writing\s+to)|"
    r"let\s+me|i\s+can|i\s+would\s+(?:be\s+happy|like)|i'?d\s+(?:be\s+happy|like)|we'?ll|we\s+will)\b",
    re.IGNORECASE,
)
_GREETING = re.compile(
    r"^\s*(?:hi|hello|hey|dear|good\s+(?:morning|afternoon|evening))\s+([^\W\d_][^,\n!:]{0,60}?)\s*[,!:]?\s*$",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class Person:
    address: str
    name: str

    @property
    def first(self) -> str:
        words = re.findall(r"[^\W\d_][\w'’-]*", self.name)
        if words:
            return words[0]
        local = self.address.split("@", 1)[0]
        return re.split(r"[._+-]", local)[0].title() if local else ""

    @property
    def domain(self) -> str:
        return self.address.split("@", 1)[1] if "@" in self.address else ""


def person(value: Any) -> Person | None:
    return _named(*parseaddr(str(value or "")))


def _named(name: str, address: str) -> Person | None:
    address = address.strip().casefold()
    if "@" not in address:
        return None
    return Person(address=address, name=" ".join(name.replace('"', "").split())[:120])


def people(value: Any) -> list[Person]:
    found: list[Person] = []
    for name, address in getaddresses([str(value or "")]):
        item = _named(name, address)
        if item and all(item.address != other.address for other in found):
            found.append(item)
    return found


def _sentences(text: str) -> list[str]:
    return [part.strip() for part in _SENTENCE.split(str(text or "")) if part.strip()]


def _authored(body: str) -> str:
    """What the sender wrote, without the history quoted under it."""
    kept: list[str] = []
    for line in str(body or "").splitlines():
        stripped = line.strip()
        if stripped.startswith(">") or re.match(r"^on .{8,200} wrote:$", stripped, re.IGNORECASE):
            break
        if re.match(r"^-{2,}\s*(original|forwarded) message\s*-{2,}$", stripped, re.IGNORECASE):
            break
        kept.append(line)
    return "\n".join(kept)


@dataclass(frozen=True)
class HandOver:
    """A message in which someone hands the conversation to a colleague, and the owner is on it."""

    handed_by: Person
    waiting: Person
    owner_is: str  # "cc" or "to": how the owner is on that message
    sender_away: bool
    scheduling: bool
    sentence: str
    # "clear" when everything points at the owner as the colleague; "unclear" when it could be someone else.
    reading: str
    message_index: int

    def facts(self) -> dict[str, Any]:
        """What the reply writer is told. Roles in plain words, never to be contradicted."""
        base: dict[str, Any] = {
            "handed_over_by": {
                "name": self.handed_by.name or self.handed_by.first,
                "address": self.handed_by.address,
            },
            "waiting_person": {
                "name": self.waiting.name or self.waiting.first,
                "address": self.waiting.address,
            },
            "handed_over_by_is_away": self.sender_away,
            "what_was_promised": self.sentence[:240],
        }
        if self.reading == "clear":
            base["owner_is"] = "the colleague who takes this over"
            base["rule"] = (
                "The owner owes the follow-up. recipients.to is the waiting person. Write to them as the owner: "
                "say you are taking over, then do the next step or propose how it happens. Never write to the "
                "person who handed it over, and never ask the waiting person for an update on what the owner owes. "
                "Shape: (1) introduce yourself to the waiting person by first name, because they may not know you; "
                "(2) say that handed_over_by asked you to pick this up, in the words "
                '"<their first name> asked me to pick this up", and why only when the thread states the '
                'reason (for example "while she is on emergency leave"); (3) say what you will do, in the first person; (4) propose one concrete '
                "next step. When it is about a call or meeting, say you will get it rescheduled and ask for a couple "
                "of times that suit them, or offer to confirm one. Use only facts in the thread. Two short paragraphs."
            )
        else:
            base["owner_is"] = "only copied, or possibly the colleague who takes this over"
            base["readings"] = [
                f"The owner is the colleague who takes over from {self.handed_by.first}: write to {self.waiting.first}.",
                "The owner was only copied and someone else follows up: acknowledge in one sentence.",
            ]
            base["rule"] = (
                "It is not certain that the owner is the colleague. Write the safe reading: one short "
                "acknowledgement to recipients.to. Thank them for letting you know. Do not imply a progress report was requested or delivered. Promise nothing, and never ask for an update, a status or news."
            )
        return base


def hand_over_sentence(text: str) -> str | None:
    """The sentence in which the sender says a colleague will follow up, or None."""
    return next(
        (part[:240] for part in _sentences(_authored(str(text or ""))) if _HAND_OVER.search(part)),
        None,
    )


def resolve_hand_over(rows: list[dict[str, Any]], owner_email: str) -> HandOver | None:
    """The latest unanswered hand-over to the owner in this conversation, or None.

    `rows` are the conversation's messages as the reader returns them (headers, body, labels). Code
    only reads headers and the words the sender wrote; it never trusts a reading the headers do not
    support: a sender who is the owner, a waiting person who is the owner, or an owner who is neither
    copied nor written to is never a hand-over.
    """
    owner = owner_email.strip().casefold()
    if not owner:
        return None
    ordered = sorted(range(len(rows)), key=lambda i: (str(rows[i].get("received_at") or ""), i))
    found: HandOver | None = None
    for index in ordered:
        row = rows[index]
        headers = row.get("headers_metadata") or {}
        labels = set(headers.get("labels") or [])
        sender = person(headers.get("from"))
        if sender is None:
            continue
        if "SENT" in labels or sender.address == owner:
            # The owner has written on the conversation: a hand-over before it has been taken.
            found = None
            continue
        to = people(headers.get("to"))
        cc = people(headers.get("cc"))
        everyone = {item.address for item in [*to, *cc]}
        if owner not in everyone:
            continue
        waiting = next((p for p in to if p.address not in (owner, sender.address)), None)
        if waiting is None:
            continue
        owner_is = "cc" if owner in {p.address for p in cc} else "to"
        sentence = next(
            (
                s
                for s in _sentences(_authored(str(row.get("body") or "")))
                if _HAND_OVER.search(s)
                or _names_a_follow_up(s, [*to, *cc], sender.address, waiting.address)
            ),
            None,
        )
        if sentence is None:
            continue
        owner_person = next((p for p in [*to, *cc] if p.address == owner), None)
        if _names_someone_else(sentence, owner_person):
            # The sentence says a colleague by name will follow up, and that name is not the owner:
            # nothing in the headers makes the owner that colleague.
            continue
        away = bool(_AWAY.search(_authored(str(row.get("body") or ""))))
        others = [
            p for p in [*to, *cc] if p.address not in (owner, sender.address, waiting.address)
        ]
        names_owner = bool(owner_name_in(sentence, owner, [*to, *cc]))
        teammates = sender.domain == owner.split("@", 1)[1] if "@" in owner else False
        clear = names_owner or (owner_is == "cc" and not others and (teammates or away))
        found = HandOver(
            handed_by=sender,
            waiting=waiting,
            owner_is=owner_is,
            sender_away=away,
            scheduling=bool(
                _SCHEDULING.search(sentence) or _SCHEDULING.search(str(row.get("subject") or ""))
            ),
            sentence=sentence,
            reading="clear" if clear else "unclear",
            message_index=index,
        )
    return found


def _names_someone_else(sentence: str, owner: Person | None) -> bool:
    """True when the sentence names a colleague who is not the owner as the one who follows up."""
    owner_names = (
        {w.casefold() for w in re.findall(r"[^\W\d_][\w'’-]*", owner.name)} if owner else set()
    )
    if owner and owner.first:
        owner_names.add(owner.first.casefold())
    if owner:
        owner_names.add(owner.address.split("@", 1)[0].casefold())
    for pattern in (_NAMED_AFTER_ROLE, _NAMED_BEFORE_WILL):
        for match in pattern.finditer(sentence):
            word = match.group(1).casefold()
            if word not in _NOT_A_NAME and word not in owner_names:
                return True
    return False


def _names_a_follow_up(sentence: str, listed: list[Person], sender: str, waiting: str) -> bool:
    """A copied person's first name with "will follow up": a hand-over that names who takes it."""
    if not re.search(
        rf"\b(?:will|shall|is\s+going\s+to|'ll)\b[^.]*\b(?:{_ACTION})", sentence, re.IGNORECASE
    ):
        return False
    return any(
        item.address not in (sender, waiting)
        and item.first
        and re.search(rf"\b{re.escape(item.first)}\b", sentence, re.IGNORECASE)
        for item in listed
    )


def owner_name_in(sentence: str, owner: str, listed: list[Person]) -> bool:
    for item in listed:
        if (
            item.address == owner
            and item.first
            and re.search(rf"\b{re.escape(item.first)}\b", sentence, re.IGNORECASE)
        ):
            return True
    return False


# -- the check on a finished reply -----------------------------------------------------------------


# Titles that come before a name. "Dr. Meera Iyer" is greeted as Meera, never as "Dr".
_HONORIFICS = frozenset(
    "dr mr mrs ms miss mx prof professor sir madam dame rev hon shri smt sri er".split()
)


HONORIFICS = _HONORIFICS


def greeting_first(display: str) -> str | None:
    """The first name to greet, from a display name that is a real name; None when it is an address."""
    text = " ".join(str(display or "").split())
    if not text or "@" in text:
        return None
    words = re.findall(r"[^\W\d_][\w'’-]*", text)
    names = [word for word in words if word.casefold() not in _HONORIFICS]
    return names[0] if names else None


def greeting_name(text: str) -> str | None:
    first_line = next((line for line in str(text or "").splitlines() if line.strip()), "")
    match = _GREETING.match(first_line)
    return match.group(1).strip() if match else None


def _is_name_of(word: str, who: Person) -> bool:
    low = word.casefold()
    parts = {p.casefold() for p in re.findall(r"[^\W\d_][\w'’-]*", who.name)}
    parts.add(who.first.casefold())
    return low in parts or low == who.address.split("@", 1)[0].casefold()


def check_reply(
    body: str,
    *,
    to: str,
    owner_email: str,
    owner_name: str | None,
    rows: list[dict[str, Any]],
    hand_over: HandOver | None,
) -> list[str]:
    """What is wrong with a finished reply, judged against the roles. Empty when nothing is.

    * `to_is_owner`: it would go to the owner's own address;
    * `to_is_away`: it would go to the person who handed the conversation over;
    * `reversed_ask`: it asks the person it writes to for news of something the owner owes;
    * `wrong_name`: it greets someone who is not the person it goes to, or the owner themselves;
    * `not_taking_over`: where the owner has taken over, it does not say what the owner will do.
    """
    problems: list[str] = []
    recipient = person(to)
    owner = owner_email.strip().casefold()
    if recipient is not None and recipient.address == owner:
        problems.append("to_is_owner")
    if hand_over is not None:
        if (
            hand_over.reading == "clear"
            and recipient is not None
            and recipient.address == hand_over.handed_by.address
        ):
            problems.append("to_is_away")
        # Whoever handed the conversation over has told us someone else follows up: asking either person
        # for news of it is backwards whether or not it is certain that the owner is that someone.
        if _ASKS_FOR_NEWS.search(body):
            problems.append("reversed_ask")
        if hand_over.reading == "clear" and not _FIRST_PERSON_ACTION.search(body):
            problems.append("not_taking_over")
    greeted = greeting_name(body)
    if greeted and recipient is not None:
        participants: dict[str, Person] = {}
        for row in rows:
            headers = row.get("headers_metadata") or {}
            for field in ("from", "to", "cc"):
                for item in people(headers.get(field)):
                    participants.setdefault(item.address, item)
        if not _is_name_of(greeted.split()[0], recipient):
            elsewhere = [
                p
                for p in participants.values()
                if p.address != recipient.address and _is_name_of(greeted.split()[0], p)
            ]
            owner_greeted = bool(
                owner_name and greeted.split()[0].casefold() == owner_name.split()[0].casefold()
            )
            if elsewhere or owner_greeted:
                problems.append("wrong_name")
    return problems


def check_delegate(body: str, *, first: str) -> list[str]:
    """What is wrong with a message written for the person who must act, not for the sender.

    * `delegate_greeting`: it greets anyone but that person.
    """
    greeted = greeting_name(body)
    if greeted and greeted.split()[0].casefold() != first.casefold():
        return ["delegate_greeting"]
    return []


_FIXES = {
    "delegate_greeting": (
        "The message is for the delegate, not the sender. Greet only the delegate, by first name, and "
        "write to them about what they have to do."
    ),
    "delegate_unknown": (
        "The delegate is not a person this conversation names, or is the owner or the sender. Leave "
        "delegate empty and write the reply to the person in recipients.to."
    ),
    "to_is_owner": "The reply is addressed to the owner. Address it to the person in recipients.to.",
    "to_is_away": (
        "The reply goes to the person who handed the conversation over. Write to the person who is "
        "waiting, named in roles.waiting_for_the_owner."
    ),
    "reversed_ask": (
        "The reply asks the person it writes to for an update the owner owes. The owner is the one taking "
        "this over: say so, then do the next step or propose how it happens (times, a document, a "
        "confirmation). Never ask for an update, a status or news."
    ),
    "wrong_name": (
        "The greeting names someone who is not the person the reply goes to. Greet only the first name of "
        "the person in recipients.to."
    ),
    "not_taking_over": (
        'Say in the first person what the owner will do ("I\'ll ...", "I can ...") and give a concrete next step.'
    ),
}


def fix_for(problems: list[str]) -> str:
    return " ".join(text for code, text in _FIXES.items() if code in problems)


def handover_reply(hand_over: HandOver, *, owner_name: str | None) -> dict[str, str]:
    """The reply code writes when the writer cannot get the roles right, from the roles alone.

    It names only the people the headers name, promises only the follow-up the thread already
    promised, and proposes nothing about a time: it asks for the other person's.
    """
    handed = hand_over.handed_by.first or "my colleague"
    waiting = hand_over.waiting.first
    owner_first = (owner_name or "").split()[0] if owner_name else ""
    lead = f"I'm {owner_first}. {handed}" if owner_first else handed
    away = " while they are away" if hand_over.sender_away else ""
    if hand_over.scheduling:
        first = f"{lead} asked me to pick this up{away}, so I'll get our call rescheduled."
        second = "Would any time this week suit you, or could you share a couple of times that work and I'll confirm one?"
    else:
        first = f"{lead} asked me to pick this up{away}, so I'll take it from here."
        second = "Could you tell me what you still need, and I'll start on it today?"
    return {
        "greeting": f"Hi {waiting}," if waiting else "Hi,",
        "body": f"{first} {second}",
        "closing": "Best regards,",
    }


def acknowledgement(hand_over: HandOver) -> dict[str, str]:
    """The one safe reply when it is not certain that the owner is the colleague: a short thanks."""
    return {
        "greeting": f"Hi {hand_over.handed_by.first}," if hand_over.handed_by.first else "Hi,",
        "body": "Thanks for letting me know. I have seen this.",
        "closing": "Best regards,",
    }
