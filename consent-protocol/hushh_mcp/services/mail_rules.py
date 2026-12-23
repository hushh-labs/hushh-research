"""What rules can settle about automated mail, so the AI reads only what may need a person.

The rules take plain facts about an email: how it was sent, the category the mailbox gave it (if any),
who sent it, whether the owner ever wrote to them, its words, and the dated events the sender marked
up. They know nothing about one mail provider, and work without a category.

A rule settles only what it knows. An order, a payment, a delivery, a sign-in or a finished build is
settled when every sentence of the email is one of the plain ones listed here, or a line with no
sentence in it, such as an item and its price. One sentence the rules do not know, a date still to
come, a question, a problem or a condition sends the whole email to the AI. So does everything from
health, legal, school, work and public offices. A newsletter is prose nobody can list, so it must say
that it is one and hold none of those things.

An answer has the shape of the AI's own, so the same checks prove every quote, number and date.
"""

import re
from contextlib import suppress
from datetime import date
from typing import Any

from hushh_mcp.services import mail_card_copy

# Social and forum mail often carries the words of a person, so a rule never settles it.
_FROM_PEOPLE = frozenset({"social", "forums"})
_ROLE_ADDRESS = re.compile(
    r"(?:account|alert|billing|booking|care|confirm|customer|help|hello|info|invoice|mail|member|news"
    r"|notice|notif|offer|order|payment|receipt|reservation|sales|security|service|shipping|statement"
    r"|store|support|team|ticket|track|travel|update|welcome)[\w.+-]*@",
    re.I,
)

# Whole sentences that ask for nothing. One that says anything more stays and is checked.
_US = (
    r"(?:(?:contact|email|call|write to|reach out to|get in touch with) (?:us|our (?:help|support) team)"
    r"|visit our (?:help (?:page|center|centre)|website))"
)
_THIS_EMAIL = r"this (?:email|e-mail|message|notification)"
_HARMLESS = re.compile(
    rf"(?:please )?(?:do not|don't) (?:reply|respond)(?: directly)?(?: to {_THIS_EMAIL})?"
    rf"|you (?:do not|don't) need to (?:answer|reply to|respond to) {_THIS_EMAIL}"
    rf"|if you have (?:any )?(?:questions|other questions|a question),? (?:please )?{_US}"
    r"|(?:need help|(?:any |have )?questions)\?"
    rf"|if (?:this was you|you did this),? (?:there is nothing to do|(?:you can )?ignore {_THIS_EMAIL})"
    r"|if you (?:did not|didn't) (?:make this (?:purchase|payment)|place this order),? (?:please )?contact us"
    r"|if you (?:did not|didn't) (?:request|ask for) (?:this|it|(?:this|a) code),?"
    rf" (?:please |you can )?(?:safely )?ignore {_THIS_EMAIL}"
    r"|(?:please )?(?:do not|don't|never) share (?:it|this code|your code)(?: with (?:anyone|anybody))?"
    rf"|(?:to stop (?:getting |receiving )?these emails,? )?unsubscribe|you get {_THIS_EMAIL} because you follow it"
    r"|you get this because you follow it|this is an automat(?:ed|ic) (?:email|message)",
    re.I,
)
_SENDER = re.compile(
    r"\b(?:doctors?|dr|clinics?|hospital|medical|medicine|health\w*|dent\w+|patients?|pharmac\w+"
    r"|prescriptions?|(?:test|lab|blood) results?|therap\w+|surgery|nurse\w*|vet|insur\w+|benefits?"
    r"|schools?|college|universit\w+|teachers?|class(?:es|room)?|courses?|exams?|students?|campus|edu|academy"
    r"|kindergarten|childcare|daycare|gov|court|legal|law|lawyers?|attorneys?|solicitors?|notary|visa"
    r"|immigration|passports?|tax\w*|revenue|government|ministry|council|city|county|municipal\w*|embassy"
    r"|consulate|police|permits?|licen[cs]es?|interviews?|applications?|candidates?|recruit\w*|hiring"
    r"|careers?|jobs?|payroll|payslips?|salary|contracts?|hr|human resources|employ\w+|onboarding|lease"
    r"|tenan\w+|landlord|rent|mortgage|loans?|pension|claims?|elections?|vot(?:e|ing))\b",
    re.I,
)
# A newsletter of a group the owner belongs to, or about the owner's own account, can hold something
# that matters.
_MEMBERS = re.compile(
    r"\b(?:parents?|child(?:ren)?|kids|members?|membership|residents?|neighbou?rs?|association|club|church"
    r"|union|board|committee|volunteers?|meetings?|cost|fee|form|terms|privacy|policy|accounts?|data|files|points|prices?|water|power|gas|road"
    r"|\d{1,2}(?:st|nd|rd|th)|\d{1,2} ?[ap]\.?m)\b|[$\u20ac\u00a3]\s?\d",
    re.I,
)
# Words that may mean the owner has something to do, or that something went wrong or changed.
_MAY_NEED_OWNER = re.compile(
    r"\?|\b(?:if|unless|until|before|must|please|reminder|deadline|waiting|awaiting|pending|urgent)\b"
    r"|\b(?:need(?:s|ed)?|requir\w+|request\w*|invit\w+|approv\w+|review|respond|reply|decide|choose|pick"
    r"|select|collect|pick-?up|confirm|verify|renew\w*|register|enroll?\w*|complete|submit|apply|bring"
    r"|upload|schedule|act|sign (?:it|the|here|up|for|in to)|log in to|call us|contact us)\b"
    r"|\b(?:final|last|second|third) (?:notice|call|warning|chance|day)\b"
    r"|\b(?:hours?|days?|minutes?) (?:left|remaining|to go)\b"
    r"|\b(?:overdue|due|unpaid|outstanding|arrears|owed?|owing|expir\w+|minimum|balance (?:is|of)|bill)\b"
    r"|\byou (?:have to|are required|have not|haven't|should)\b|\b(?:update|check) your\b"
    r"|\b(?:suspen|terminat|deactivat|disconnect|revok|cancel|postpon|reschedul|delet)\w*"
    r"|\b(?:clos(?:e|es|ing|ed)|ends?|shut|stops?)\b"
    r"|\b(?:fail\w*|declined|denied|rejected|unsuccessful|unable|cannot|can't|could not|couldn't|problem"
    r"|issue with|on hold|delay\w*|missed|missing|returned|tried|attempt\w*|nobody|depot|customs|wrong"
    r"|bounced|frozen|froze|held|reversed|paused|lost|stolen|damaged|undeliver\w+|insufficient"
    r"|unavailable|out of stock|sorry|unfortunately|apolog\w+|refus\w+|incomplete)\b"
    r"|\b(?:new|changed?|different) (?:gate|time|date|price|terms|address|place|hours|device)\b"
    r"|\b(?:unusual|suspicious|unauthori[sz]ed|unrecogni[sz]ed|not recogni[sz]e|not you|blocked|locked"
    r"|compromised|breach|fraud\w*|dispute)\b"
    r"|\b(?:can|could|would) you\b"
    r"|\b(?:tonight|tomorrow|midnight|noon|(?:mon|tues|wednes|thurs|fri|satur|sun)day)\b"
    r"|\b(?:summons|jury|lawsuit|recall\w*|faults?|faulty|errors?|warning|alert|action)\b",
    re.I,
)

# A one-time code: it is in the text, lives for minutes, and nothing else is said.
_CODE_SUBJECT = re.compile(
    r"\bpasscode\b"
    r"|\b(?:verification|security|log[- ]?in|sign[- ]?in|one[- ]time|access) (?:code|password)\b",
    re.I,
)
_CODE = re.compile(
    r"(?:(?:your|the|this) )?(?:[\w-]+ ){0,2}(?:code|passcode|password)(?: is|:) \d{4,8}(?: and it)?"
    r"|\d{4,8}(?: is your (?:[\w-]+ ){0,2}(?:code|passcode|password))?",
    re.I,
)
_SHORT_LIFE = re.compile(
    r"(?:it |this code |the code )?(?:is valid|expires|will expire|works) (?:for|in|after) \d{1,2} minutes",
    re.I,
)

_THING = (
    r"(?:booking|delivery|order|package|parcel|payment|purchase|receipt|refund|reservation|shipment"
    r"|subscription|tickets?|trip)"
)
_TRANSACTION = re.compile(
    rf"\byour (?:[\w&'.-]+ ){{0,3}}{_THING}\b|\b{_THING} (?:number|confirm\w+|received|reference|details)\b"
    r"|\b(?:you paid|we (?:received|sent) your|shipped|dispatched|delivered|out for delivery)\b",
    re.I,
)
_ROUTINE = re.compile(
    r"\bnew (?:sign|log)[- ]?in\b|\b(?:build|backup|deploy\w*)\b.*\b(?:finished|completed?|done|passed)\b",
    re.I,
)
_GREETING = re.compile(r"^(?:hi|hello|dear)(?: [\w'-]+){0,2}, ", re.I)
_NAME = r"[\w&'.-]+(?: [\w&'.-]+){0,2}"
_SUM = r"(?:[A-Z]{3} ?)?[$\u20ac\u00a3\u20b9]? ?\d[\d,.]*(?: ?[A-Z]{3})?"
_OURS = rf"(?:it|(?:your|the|this)(?: [\w&'-]+){{0,2}} {_THING}(?: [\w-]*\d[\w-]*)?)"
_DAY = r"(?:\d{1,2} [a-z]{3,9}(?: \d{4})?|[a-z]{3,9} \d{1,2}(?:, \d{4})?|\d{4}-\d\d-\d\d)"
_TODAY = r"(?: today| this morning| this afternoon| for this month)?"
# The plain sentences of an order, a payment, a delivery, a sign-in and a build.
_PLAIN = re.compile(
    rf"thank(?:s| you)(?: so much| very much)?(?: for (?:your (?:order|purchase|payment|trust|business)"
    rf"|being with us|(?:shopping|riding|travelling|ordering|staying)|(?:using|choosing) {_NAME}))?(?: with us)?"
    rf"|{_OURS} (?:is|was|has been|has|are|were)(?: now)? (?:confirmed|completed?|paid|received|shipped|dispatched"
    rf"|sent|delivered|(?:on|with) (?:the|its) (?:way|driver)(?: to you)?|out for delivery"
    rf"|left at (?:the|your) front door)(?: and (?:will be with you|is on its way))?{_TODAY}"
    rf"|{_OURS} left our warehouse{_TODAY}"
    rf"|{_OURS} (?:will arrive|will be delivered|arrives|is expected) (?:on|by) {_DAY}"
    r"|we (?:will|'ll) (?:write|email|let you know|tell you)(?: to you)?(?: again)? when it"
    r" (?:is on its way|ships|has shipped|leaves)"
    rf"|we (?:have )?(?:received|sent) {_OURS}(?: of {_SUM})?(?: to the card you paid with)?{_TODAY}"
    rf"|you paid {_SUM} to {_NAME}|you paid {_NAME} {_SUM}|the money left your (?:balance|account){_TODAY}"
    rf"|(?:the |your )?(?:sub)?total(?: for this (?:trip|order|month))?(?: is| was|:)? {_SUM}(?: and it is paid)?"
    rf"|this is your receipt{_TODAY}|all amounts are in [A-Z]{{3}}"
    r"|there was a new (?:sign|log)-?in to your account"
    rf"(?: from (?:an? )?(?:mac|iphone|ipad|windows|android|phone|computer|browser)(?: (?:in|near) {_NAME})?)?"
    r"|(?:the |your )?(?:nightly )?(?:build|backup|deploy\w*)(?: of the [\w ]{1,20})? (?:is done|finished|completed|passed)"
    r"(?: in \d+ (?:seconds|minutes))?|all (?:\d+ )?(?:of the )?tests passed",
    re.I,
)
# A line with none of these is no sentence: an item, a sum, a name, an address or the label of a button.
_SENTENCE_WORDS = re.compile(
    r"\b(?:you|your|yours|we|our|us|i|me|my|he|she|they|them|it|its|is|are|was|were|be|been|has|have|had|will"
    r"|would|can|could|should|may|might|must|do|does|did|not|no|never|only|to|by|until|when|so|because|but"
    r"|there|this|that)\b|n't\b"
    # Words that make even a short line one the owner should have read for them.
    r"|\b(?:signature|id|remaining|left|final|next|late|fees?|charges?|price|duty|gate|returns?|driver|door"
    r"|(?:from|in|on|by) (?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*)\b|\d:\d\d"
    r"|^(?:call|send|show|lock|secure|stop|use|keep|take|give|tell|write|print|scan|present|open|return)\b",
    re.I,
)
_NEWSLETTER = re.compile(
    r"\bnewsletter\b|\b(?:daily|weekly|monthly) digest\b|\bin this (?:issue|edition)\b|\bissue (?:no\. ?)?\d+\b"
    r"|\bthe long read\b|\btop stories\b|\bround-?up\b|\b\d{1,2}% off\b|\b(?:our|winter|summer|spring|autumn) sale\b"
    r"|\bnew arrivals\b",
    re.I,
)
_TOPICS = (
    (
        "delivery",
        re.compile(r"\b(?:delivery|parcel|package|shipment|shipped|dispatched|delivered)\b", re.I),
    ),
    ("order", re.compile(r"\b(?:order|purchase)\b", re.I)),
    ("payment", re.compile(r"\b(?:paid|payment|receipt|refund|subscription)\b", re.I)),
)
_CONFIRMS = re.compile(
    r"\b(?:order|purchase|paid|payment|receipt|refund|book(?:ed|ing)|reserv|ticket|confirm)", re.I
)
_DELIVERED = re.compile(r"\b(?:delivered|has arrived|was collected|was picked up)\b", re.I)
_BOOKING = re.compile(r"\b(?:appointment|booking|check[- ]?in|flight|reservation|visit)\b", re.I)
_SLASHED = re.compile(r"\b(\d{1,2})/(\d{1,2})(?:/(\d{4}|\d{2}))?\b")

# ponytail: English only, so automated mail in another language costs an AI read. Add word lists for a
# language when its owners' cost shows it is needed.
_ENGLISH = frozenset(
    "a and are at been by for from has have in is it of on our that the this thank to was we with you your".split()
)
_WORD = re.compile(r"[^\W\d_]+")
_SENTENCE = re.compile(r"(?<=[.!?])\s+|\n+")


def machine_kind(headers: dict[str, str], category: str | None, address: str | None) -> str | None:
    """How a machine sent this email: "sorted_away", "bulk" or "notice". None when a person may have."""
    if category == "promotions":
        return "sorted_away"
    if category in _FROM_PEOPLE or headers.get("list-post"):
        return None  # A discussion list: its mail is written by people.
    if (
        headers.get("list-unsubscribe")
        or headers.get("precedence", "").strip().casefold() == "bulk"
    ):
        return "bulk"
    if mail_card_copy.is_automated_sender(address):
        return "notice"
    # A role address alone can be a person at a help desk. The mailbox calling it an update settles that.
    if category == "updates" and _ROLE_ADDRESS.match(address or ""):
        return "notice"
    return None


def topic_of(message: Any) -> str | None:
    """Whether a machine's email is about an "order", a "delivery" or a "payment", from its subject."""
    if message.machine is None:
        return None
    return next((name for name, said in _TOPICS if said.search(message.subject or "")), None)


def _is_english(text: str) -> bool:
    words = _WORD.findall(text)
    foreign = sum(1 for char in text if char.isalpha() and not char.isascii())
    known = sum(1 for word in words if word.casefold() in _ENGLISH)
    return bool(words) and foreign * 20 <= len(text) and known * 8 >= len(words)


def _coming_dates(text: str, sent: date, today: date) -> list[tuple[date, str]]:
    """Every day still to come that the text states, with the words that state it."""
    from hushh_mcp.services import mail_overview_brief as brief

    same_day = bool(_BOOKING.search(text))
    found = []
    for pattern in (brief._ISO_DAY, brief._DAY_MONTH, brief._MONTH_DAY):
        for match in pattern.finditer(text):
            day = brief.parse_stated_date(match[0], sent)
            if day and day >= today and (day > sent or same_day):
                found.append((day, match[0]))
    for match in _SLASHED.finditer(text):
        # 1/4 is a day in January or in April: when either is still to come, it counts.
        for day_of, month in ((match[1], match[2]), (match[2], match[1])):
            with suppress(ValueError):
                year = f"{match[3]:0>4}" if match[3] else None
                year = str(2000 + int(year)) if year and int(year) < 100 else year
                day = brief._build(int(day_of), int(month), year, sent)
                if match[0] != "24/7" and day >= today and (day > sent or same_day):
                    found.append((day, match[0]))
    return found


def _said(message: Any) -> list[str]:
    """The sentences that say something: greetings and whole harmless sentences are left out."""
    parts = _SENTENCE.split(f"{message.subject or ''}\n{message.text}")
    sentences = (" ".join(part.replace("\u2019", "'").split()) for part in parts)
    return [s for s in sentences if s and not _HARMLESS.fullmatch(s.rstrip(".!"))]


def _from_an_office(message: Any) -> bool:
    """Health, legal, school, work and public offices, by who sent it and its subject."""
    sender = f"{message.person} {message.from_address or ''} {message.subject or ''}"
    return bool(_SENDER.search(re.sub(r"[-_.@]", " ", sender)))


def _plain(sentence: str) -> bool:
    sentence = _GREETING.sub("", sentence)
    if _PLAIN.fullmatch(sentence.rstrip(".! ")):
        return True
    # A full stop makes even a few words a sentence, and the rules do not know this one.
    return (
        len(sentence.split()) <= 8
        and not sentence.endswith(".")
        and not _SENTENCE_WORDS.search(sentence)
    )


def _only_a_code(message: Any, said: list[str]) -> bool:
    """A one-time code and nothing else: every sentence is the subject, the code or its short life."""
    if not _CODE_SUBJECT.search(message.subject or ""):
        return False
    text = said[1:]
    codes = [s for s in text if _CODE.match(s)]
    lives = [s for s in text if _SHORT_LIFE.search(s)]
    rest = [
        _SHORT_LIFE.sub("", _CODE.sub("", s, count=1)).strip(" .!,")
        for s in (message.subject, *text)
    ]
    # A greeting and a signature are a few words. Anything longer says something else.
    left = [s for s in rest[1:] if len(s.split()) > 3 or _MAY_NEED_OWNER.search(s)]
    return bool(codes and lives) and not left and not _MAY_NEED_OWNER.search(rest[0])


def settle(packet: Any) -> dict[str, Any] | None:
    """The answer about a packet of one conversation, or None when the AI has to read it."""
    messages = sorted(packet.messages, key=lambda m: m.at, reverse=True)
    if not messages or any(
        m.machine is None or m.starred or m.is_reaction or m.owner_role == "sender"
        for m in messages
    ):
        return None
    if any(person["owner_messages_to_them"] for person in packet.people):
        return None
    newest = messages[0]
    alias = newest.thread
    if newest.machine == "sorted_away":
        # The first check never lists this mail. What arrives later does come here, and a voucher
        # that runs out or a note from a clinic is sorted away like any advertisement.
        for message in messages:
            text = f"{message.subject or ''}\n{message.text}"
            if (
                not _is_english(text)
                or _from_an_office(message)
                or any(map(_MAY_NEED_OWNER.search, _said(message)))
                or _coming_dates(text, message.at.date(), packet.today)
            ):
                return None
        return _answer(alias, "nothing")
    coming: list[tuple[date, str]] = []
    worth_showing = False
    for message in messages:
        subject = message.subject or ""
        text = f"{subject}\n{message.text}"
        if not message.text.strip() or not _is_english(text):
            return None
        if _from_an_office(message):
            return None
        said = _said(message)
        if _only_a_code(message, said):
            continue
        if any(_MAY_NEED_OWNER.search(sentence) for sentence in said):
            return None
        # A newsletter mentions orders and deliveries in passing, so only its subject counts.
        routine = _TRANSACTION.search(subject) or _ROUTINE.search(subject)
        if routine and all(map(_plain, said[1:])):
            worth_showing = True
        elif routine or message.machine != "bulk" or not _NEWSLETTER.search(text):
            return None
        elif _MEMBERS.search(text) or _SENDER.search(text):
            return None
        coming.extend(_coming_dates(text, message.at.date(), packet.today))
    reminder = None
    if coming:
        reminder = _reminder(newest, alias, {day for day, _ in coming}, coming[0][1])
        if reminder is None:
            return None
    elif not worth_showing:
        return _answer(alias, "nothing")
    return _update(newest, alias, reminder)


def _answer(alias: str, verdict: str, **found: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "attention": [],
        "updates": [],
        "reminders": [],
        **found,
        "threads": [{"thread": alias, "verdict": verdict}],
    }


def _words(message: Any) -> tuple[str, str, str]:
    """A title and a line in the sender's own words, and the quote that proves them."""
    from hushh_mcp.services import mail_overview_brief as brief

    subject = " ".join((message.subject or "").split())
    quote = subject
    if not brief._QUOTE_MIN <= len(quote) <= brief._QUOTE_MAX:
        sentences = (" ".join(part.split()) for part in _SENTENCE.split(message.text))
        quote = next((s for s in sentences if len(s) >= 12), "")[: brief._QUOTE_MAX]
    title = mail_card_copy.without_relative_day(subject)
    title = brief._plain_clip(title, 50) or ""
    if not title or not brief._numbers(title) <= brief._numbers(quote):
        title = "Automated email"
    line = brief._plain_clip(f"From {message.person}", 120) or ""
    if not line or not brief._numbers(line) <= brief._numbers(quote):
        line = "Sent automatically"
    return title, line, quote


def _update(message: Any, alias: str, reminder: dict[str, Any] | None) -> dict[str, Any]:
    title, line, quote = _words(message)
    proof = {"ref": message.ref, "quote": quote}
    update: dict[str, Any] = {
        "kind": "confirmation" if _CONFIRMS.search(message.subject or "") else "received",
        "thread": alias,
        "title": title,
        "line": line,
        "before": None,
        "after": proof,
        "also": [],
        "action": "none",
        "draft": None,
        "priority": {"level": "routine", "why": None},
    }
    # Something that arrived may be what an earlier email said was coming.
    settled = (
        [{"thread": alias, "outcome": "completed", "about": title, "evidence": [proof]}]
        if _DELIVERED.search(message.subject or "")
        else []
    )
    return _answer(
        alias,
        "update",
        updates=[update],
        reminders=[reminder] if reminder else [],
        settled=settled,
    )


def _reminder(message: Any, alias: str, days: set[date], phrase: str) -> dict[str, Any] | None:
    """The one coming date, when the sender's own markup says what it is. Otherwise the AI reads it."""
    marked = {(event["kind"], event["date"]) for event in message.events}
    if len(days) != 1 or len(marked) != 1:
        return None
    ((kind, stated),) = marked
    if {stated} != {day.isoformat() for day in days}:
        return None
    sentences = (" ".join(part.split()) for part in _SENTENCE.split(message.text))
    sentence = next((s for s in sentences if phrase in s and 8 <= len(s) <= 320), None)
    if sentence is None:
        return None
    title, line, quote = _words(message)
    return {
        "kind": kind,
        "thread": alias,
        "title": title,
        "reason": line,
        "date": stated,
        "date_text": phrase,
        "evidence": [
            {"ref": message.ref, "quote": sentence},
            {"ref": message.ref, "quote": quote},
        ],
    }
