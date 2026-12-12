"""What an attention card says about itself, finished by code from what the mail proves.

The model proposes words; this module decides whether they are finished. A card is finished only when
its one-line summary says who asked, what is owed and by when, with the amount when the mail states one,
and when nothing in it will be wrong tomorrow. Where the model's words are not finished, the line is
written here from the verified parts (the sender's name, the title, the stated amount, the stated date),
never invented. Nothing here reads a mailbox, calls a model or does I/O.

Why code: the checks that already ran only clipped, grounded or dropped. A vague but grounded line
passed untouched, so the words never improved. A positive check can say "this is not finished" and
repair it from facts the mail already proved.
"""

from __future__ import annotations

import re
from datetime import date
from typing import Any

SUMMARY_MAX = 140

# A sum of money as it is written in mail: a currency mark before the figure ("Rs. 8,400", "$3311.98",
# "INR 4200") or a currency word after it ("4,200 rupees"). A bare number is never an amount.
_CURRENCY_BEFORE = r"(?:rs\.?|inr|usd|eur|gbp|aed|\$|€|£|₹)"
_FIGURE = r"\d[\d,]*(?:\.\d{1,2})?"
_AMOUNT = re.compile(
    rf"(?<![\w$€£₹])(?:{_CURRENCY_BEFORE}\s?{_FIGURE}|{_FIGURE}\s?(?:usd|inr|eur|gbp|aed|dollars|rupees))(?![\w])",
    re.IGNORECASE,
)
_DIGITS = re.compile(r"\d+(?:\.\d+)?")

# Words that make a sentence true only on the day it was written. A brief is read days later, so a
# reason that says "today" or "overdue" is wrong by then. Dates are stated as dates instead.
_RELATIVE_DAY = re.compile(
    r"\b(?:today|tonight|tomorrow|yesterday|overdue|due soon|this (?:morning|afternoon|evening|week)"
    r"|next week|last week|right now|just now|already (?:passed|past)|has passed|have passed"
    r"|in \d+ days?|\d+ days? (?:ago|left|late|overdue|from now))\b",
    re.IGNORECASE,
)

_MONTHS = (
    "january",
    "february",
    "march",
    "april",
    "may",
    "june",
    "july",
    "august",
    "september",
    "october",
    "november",
    "december",
)
_WORD = re.compile(r"[A-Za-z][A-Za-z'’-]*")
_SENTENCE_END = re.compile(r"(?<=[.!?])\s+")


def clip_at_boundary(text: str, limit: int) -> str:
    """At most `limit` characters, cut where a sentence or a word ends, never in the middle of one.

    A line that has to be shortened ends on a whole sentence when one fits, and otherwise on a whole
    word followed by an ellipsis, so a clipped line can never read as a different, complete claim.
    """
    value = " ".join(text.split())
    if len(value) <= limit:
        return value
    window = value[:limit]
    ends = [m.end() for m in re.finditer(r"[.!?](?=\s|$)", window)]
    if ends and ends[-1] >= limit * 0.4:
        return window[: ends[-1]].rstrip()
    cut = window[: limit - 1].rsplit(" ", 1)[0].rstrip(" ,;:-")
    return (cut or window[: limit - 1].rstrip()) + "…"


def has_relative_day(text: str) -> bool:
    """True when the text says "today", "overdue", "in 3 days" and so on."""
    return bool(_RELATIVE_DAY.search(text or ""))


# What a sentence leaves hanging once its day word is cut out ("Pay the invoice by" after "tomorrow").
_DANGLING_TAIL = re.compile(
    r"(?:\s+(?:by|on|before|until|till|for|due|at|is|are|was|were))+\s*$", re.IGNORECASE
)


def without_relative_day(text: str) -> str:
    """The text with every day-relative word taken out and nothing left hanging, or "" when none is left.

    A title is read days after it was written, so "Pay the Acme invoice tomorrow" cannot stay as it is.
    The words around it are kept: "Pay the Acme invoice". A title that was only the day word is empty.
    """
    cut = _RELATIVE_DAY.sub(" ", text or "")
    cut = " ".join(cut.split())
    cut = _DANGLING_TAIL.sub("", cut)
    cut = cut.strip(" \t-–—:;,.")
    if len(cut) < 3:
        return ""
    return cut[:1].upper() + cut[1:]


# A sender that is a machine, by the name before the @. A reply to it goes nowhere or into a bin.
_AUTOMATED_LOCAL = re.compile(
    r"^(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|donotreply|noreply|mailer[-_.]?daemon|postmaster|bounces?"
    r"|notifications?|auto[-_.]?(?:mailer|reply|notify)|automated)(?:[-_.+][\w.+-]*)?$",
    re.IGNORECASE,
)


def is_automated_sender(address: str | None) -> bool:
    """True for a no-reply, notification or mailer address: nobody reads a reply sent back to it."""
    local = str(address or "").strip().split("@", 1)[0]
    return bool(local) and bool(_AUTOMATED_LOCAL.match(local))


def _figure_key(amount: str) -> str:
    match = _DIGITS.search(amount.replace(",", ""))
    return match.group(0) if match else ""


def stated_amounts(text: str, *, limit: int = 2) -> list[str]:
    """The distinct sums of money a text states, as written, in order, at most `limit`."""
    found: list[str] = []
    seen: set[str] = set()
    for match in _AMOUNT.finditer(text or ""):
        shown = match.group(0).strip().rstrip(",")
        key = _figure_key(shown)
        if key and key not in seen:
            seen.add(key)
            found.append(shown)
    return found[:limit]


def sole_amount(text: str) -> str | None:
    """The one sum of money a whole message states, or None when it states none or several.

    A message with several sums (line items, a total and a balance) says nothing unambiguous about
    which one is owed, so none is picked.
    """
    every = stated_amounts(text, limit=99)
    return every[0] if len(every) == 1 else None


def has_amount(text: str) -> bool:
    """True when the text states a sum of money."""
    return bool(_AMOUNT.search(text or ""))


# What an amount leaves hanging once it is cut out ("Pay the invoice of" after "Rs. 5,750").
_DANGLING_AMOUNT_TAIL = re.compile(
    r"(?:\s+(?:of|for|worth|at|to|by|is|are|was|were|and|or|the|a|an))+\s*$", re.IGNORECASE
)


def without_amount(text: str) -> str:
    """The text with every sum of money taken out and nothing left hanging, or "" when none is left.

    Used when a mail names several sums: none of them can be said to be the one owed, so a title does
    not carry one. The words around it are kept: "Pay the Acme invoice".
    """
    cut = _AMOUNT.sub(" ", text or "")
    cut = " ".join(cut.split())
    cut = _DANGLING_AMOUNT_TAIL.sub("", cut)
    cut = cut.strip(" \t-–—:;,.")
    if len(cut) < 3:
        return ""
    return cut[:1].upper() + cut[1:]


def day_label(value: date) -> str:
    return f"{value.day} {value.strftime('%B')}"


def _first_name(person: str) -> str | None:
    if "@" in person:
        return None
    words = [w for w in _WORD.findall(person) if len(w) >= 2]
    return words[0].casefold() if words else None


def compose_summary(
    *,
    person: str,
    kind: str,
    due_label: str | None,
    amounts: list[str],
    term: str | None = None,
) -> str:
    """The line when the model's own is missing or unfinished: only facts the mail proved.

    "Asked by Acme Corp for Rs. 8,400, due 15 December." It is one finished sentence, never a row of
    fragments. When the mail states no amount and no date it says so, which is itself the truth the owner
    needs ("no amount or date was given").
    """
    who = " ".join(person.split())[:40] or "Someone"
    lead = f"{'Promised' if kind == 'follow_up' else 'Asked'} by {who}"
    if amounts:
        lead += " for " + " and ".join(amounts)
    when: list[str] = []
    if term:
        when.append(term)
    if due_label:
        label = " ".join(due_label.split())
        when.append(label[:1].lower() + label[1:])
    if not amounts and not when:
        return clip_at_boundary(f"{lead}, with no amount or date stated.", SUMMARY_MAX)
    return clip_at_boundary(", ".join([lead, *when]) + ".", SUMMARY_MAX)


def compose_reason(*, person: str, kind: str, asked_on: date, due_label: str | None) -> str:
    """A reason with absolute dates only, for when the model's says "today" or "overdue"."""
    who = " ".join(person.split())[:40] or "Someone"
    verb = "promised you this" if kind == "follow_up" else "asked you this"
    line = f"{who} {verb} on {day_label(asked_on)}."
    if due_label:
        line = f"{line} {due_label}."
    return clip_at_boundary(line, 140)


def summary_is_finished(
    summary: str,
    *,
    person: str,
    amounts: list[str],
    due: date | None,
    no_amount: bool = False,
) -> bool:
    """The model's line says who asked, carries the stated amount and the stated date, and no relative day.

    Each part is required only when the mail has it: a mail with no amount needs no amount. When the mail
    names several sums (`no_amount`), the line states none of them: it cannot say which one is owed.
    """
    text = " ".join((summary or "").split())
    if not text or len(text) > SUMMARY_MAX or has_relative_day(text):
        return False
    if no_amount and has_amount(text):
        return False
    # A line cut off by the model ("Acme asks you to pay Rs. 8,400 by") or left without its full stop
    # is not a sentence: it is written again here from the verified parts.
    if text[-1] not in ".!?" or _DANGLING_TAIL.search(text.rstrip(".!? ")):
        return False
    low = text.casefold()
    name = _first_name(person)
    if name and name not in low and "you" not in low:
        return False
    figures = {m.group(0) for m in _DIGITS.finditer(text.replace(",", ""))}
    if any(_figure_key(amount) not in figures for amount in amounts):
        return False
    if due is not None:
        month = _MONTHS[due.month - 1]
        if str(due.day) not in figures or not (month in low or month[:3] in low):
            return False
    return True


def finished_summary(
    proposed: Any,
    *,
    person: str,
    kind: str,
    due: date | None,
    due_label: str | None,
    amounts: list[str],
    term: str | None,
    no_amount: bool = False,
) -> tuple[str, bool]:
    """The summary to show and whether it is the model's own (True) or written here (False)."""
    text = " ".join(str(proposed or "").split())
    if summary_is_finished(text, person=person, amounts=amounts, due=due, no_amount=no_amount):
        return text, True
    return compose_summary(
        person=person, kind=kind, due_label=due_label, amounts=amounts, term=term
    ), False


def _day(value: Any) -> date | None:
    try:
        return date.fromisoformat(str(value))
    except ValueError:
        return None


def _quote_of(card: dict[str, Any]) -> str:
    rows = card.get("evidence")
    first = rows[0] if isinstance(rows, list) and rows and isinstance(rows[0], dict) else {}
    return " ".join(str(first.get("quote") or "").split())


def _finish_one(row: dict[str, Any], *, person: str) -> dict[str, Any]:
    """One card or one request of it, finished from the facts it already carries."""
    out = dict(row)
    kind = "follow_up" if row.get("kind") == "follow_up" else "reply"
    due = row.get("due") if isinstance(row.get("due"), dict) else None
    label = str(due.get("label")) if due and due.get("label") else None
    if not out.get("summary"):
        term = row.get("term")
        out["summary"] = compose_summary(
            person=person,
            kind=kind,
            due_label=label,
            amounts=stated_amounts(_quote_of(row)),
            term=term if isinstance(term, str) and term else None,
        )
    reason = str(row.get("reason") or "")
    rows = row.get("evidence")
    asked = (
        _day(rows[0].get("on"))
        if isinstance(rows, list) and rows and isinstance(rows[0], dict)
        else None
    )
    if asked is not None and has_relative_day(reason):
        out["reason"] = compose_reason(person=person, kind=kind, asked_on=asked, due_label=label)
    return out


def finish_card(card: dict[str, Any]) -> dict[str, Any]:
    """A saved card as it is shown now: a finished summary, and no reason that says "today".

    A finding saved before summaries existed is not read again by the model for this: what it already
    proved (the sender, the quote, the stated date) is enough to write the line in code. A card that
    already has a summary keeps it. The input is never modified.
    """
    person = str(card.get("person") or "")
    out = _finish_one(card, person=person)
    obligations = card.get("obligations")
    if isinstance(obligations, list):
        out["obligations"] = [
            _finish_one(item, person=person) if isinstance(item, dict) else item
            for item in obligations
        ]
    return out


# --- a draft that only thanks has not answered anything --------------------------------------------------

_TIME_OF_DAY = r"\b\d{1,2}[:.]\d{2}\b|\b\d{1,2}\s?(?:am|pm)\b"
_DAY_WORD = (
    r"\b(?:" + "|".join((*_MONTHS, *(m[:3] for m in _MONTHS))) + r")\b"
    r"|\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|next week)\b"
)
_ASK_OR_COMMIT = (
    r"\b(?:propose|suggest|how about|does (?:that|\w+) work|would (?:that|\w+) work|can we|could we"
    r"|can you|could you|would you|will you|are you (?:free|available)|please (?:send|share|confirm|let|reply|advise|"
    r"find|check|review|sign)|let (?:me|us) know|attached|attaching|availability|available|reschedul\w*"
    r"|instead|alternatively|i (?:can|will|shall|'ll|’ll) (?:pay|send|share|confirm|attend|join|make|do|"
    r"arrange|transfer|submit|sign|review|check)|i (?:have|’ve|'ve) (?:paid|sent|attached|transferred|"
    r"signed|submitted)|i (?:confirm|accept|decline|agree|approve)|i (?:cannot|can't|can’t|am unable)"
    r"|unable to|not able to|approved|declined|rejected|confirmed|agreed|accepted|done)\b"
)
_NEXT_STEP = re.compile(rf"\?|{_TIME_OF_DAY}|{_DAY_WORD}|{_ASK_OR_COMMIT}", re.IGNORECASE)


def has_next_step(body: str) -> bool:
    """The reply asks something, proposes something, or states a decision, a time or a commitment.

    A reply that only thanks or acknowledges ("Thank you for reaching out about the demo.") answers
    nothing, and the owner would have to write the answer anyway. This is a cheap, deterministic check
    for that; it does not judge whether the step is the right one.
    """
    return bool(_NEXT_STEP.search(body or ""))
