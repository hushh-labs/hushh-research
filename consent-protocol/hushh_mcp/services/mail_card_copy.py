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
_ADDRESS = re.compile(r"[^\s@]+@[^\s@]+")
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


# A title before a name ("Dr. Meera Nair") is a courtesy, not part of how the owner knows the person: a card
# says "Meera". Only a capitalised honorific followed by a capitalised name counts, so an ordinary word
# ("miss the call", "sir" in lower case) is never touched.
_HONORIFIC_WORD = re.compile(
    r"\b(?:Dr|Mr|Mrs|Ms|Miss|Mx|Prof|Professor|Sir|Madam|Dame|Rev|Hon|Shri|Smt|Sri)\b\.?[ \t]+(?=[A-Z])"
)
_CAPITALISED_RUN = re.compile(r"[A-Z][\w'’-]*(?:[ \t]+[A-Z][\w'’-]*)*")


def without_honorific(text: str) -> str:
    """The text with "Dr. Meera Nair" or "Prof. Arjun Mehta" shortened to the first name, "Meera" / "Arjun"."""
    value = str(text or "")
    out: list[str] = []
    cursor = 0
    for match in _HONORIFIC_WORD.finditer(value):
        if match.start() < cursor:
            continue
        run = _CAPITALISED_RUN.match(value, match.end())
        # "Mr Singh" is a surname, which only the title makes polite: it is left alone. With a first name
        # after it ("Dr. Meera Nair") the title and the surname go.
        if run is None or len(run.group(0).split()) < 2:
            continue
        out.append(value[cursor : match.start()])
        out.append(run.group(0).split()[0])
        cursor = run.end()
    out.append(value[cursor:])
    return "".join(out)


_ARTICLE = re.compile(r"^(?:the|a|an)\s+", re.IGNORECASE)
_TRAILING_DATE = re.compile(
    r"\s+(?:by|before|on|until|due)\s+\d{1,2}(?:st|nd|rd|th)?\s+[A-Za-z]{3,9}(?:\s+\d{4})?\s*$",
    re.IGNORECASE,
)


def _lower_first(word: str) -> str:
    # A leading acronym or proper noun keeps its capital; an ordinary capitalised verb does not.
    return word[:1].lower() + word[1:] if word[1:].islower() or len(word) == 1 else word


def _verb_and_rest(title: str) -> tuple[str, str]:
    head, _, tail = " ".join(title.split()).partition(" ")
    return head, tail


def _grouped(titles: list[str]) -> list[tuple[str, list[str]]]:
    """Consecutive tasks that start with the same verb, as (verb, what each is about)."""
    groups: list[tuple[str, list[str]]] = []
    seen: set[str] = set()
    for title in titles:
        clean = " ".join(str(title or "").split()).rstrip(".")
        if not clean or clean.casefold() in seen:
            continue
        seen.add(clean.casefold())
        verb, rest = _verb_and_rest(clean)
        rest = _ARTICLE.sub("", rest) if rest else rest
        if groups and groups[-1][0].casefold() == verb.casefold() and rest:
            groups[-1][1].append(rest)
        else:
            groups.append((verb, [rest] if rest else []))
    return groups


def join_titles(titles: list[str], limit: int = 60) -> str:
    """One short title that names every task, in the order given: "Send vendor report and budget deck",
    "Reschedule demo with Rohan and send slides". Longer than `limit`: the first task and a count."""
    groups = _grouped(titles)
    if not groups:
        return ""
    phrases: list[str] = []
    for index, (verb, rests) in enumerate(groups):
        phrase = " ".join([verb if index == 0 else _lower_first(verb), " and ".join(rests)]).strip()
        phrases.append(phrase)
    text = phrases[0] if len(phrases) == 1 else ", ".join(phrases[:-1]) + " and " + phrases[-1]
    if len(text) <= limit:
        return text
    # The dates are in the summary and in each row; the title is there to say what, so they go first.
    bare = [_TRAILING_DATE.sub("", " ".join(str(t or "").split())) for t in titles]
    if bare != [" ".join(str(t or "").split()) for t in titles]:
        shorter = join_titles(bare, limit)
        if shorter and len(shorter) <= limit and " more" not in shorter[-8:]:
            return shorter
    first = " ".join(str(titles[0]).split())
    more = len([t for t in titles if str(t).strip()]) - 1
    suffix = f" and {more} more" if more > 0 else ""
    return clip_at_boundary(first, limit - len(suffix)).rstrip("…") + suffix


def multi_summary(
    *,
    person: str,
    kind: str,
    tasks: list[tuple[str, date | None]],
    today: date | None,
) -> str:
    """One sentence that lists every open request with its own date: the same tasks the card's rows show.

    A date that has already passed is said to be overdue, worked out here from `today` (the day the card
    is read), never written by a model on the day it saw the mail. No amount is stated: a conversation
    that asks for several things leaves it unclear which sum belongs to which.
    """
    who = " ".join(without_honorific(person).split())[:40] or "Someone"
    phrases: list[str] = []
    previous_verb = ""
    for title, due in tasks:
        clean = " ".join(str(title or "").split()).rstrip(".")
        if not clean:
            continue
        verb, rest = _verb_and_rest(clean)
        same = previous_verb and verb.casefold() == previous_verb and bool(rest)
        phrase = rest if same else _lower_first(verb) + (f" {rest}" if rest else "")
        previous_verb = verb.casefold()
        if due is None:
            pass
        elif today is not None and due < today:
            phrase += f" (due {day_label(due)}, overdue)"
        else:
            phrase += f" by {day_label(due)}"
        phrases.append(phrase)
    if not phrases:
        return ""
    body = phrases[0] if len(phrases) == 1 else ", ".join(phrases[:-1]) + " and " + phrases[-1]
    lead = f"{who} asks you to " if kind != "follow_up" else f"{who} owes you: "
    return clip_at_boundary(f"{lead}{body}.", SUMMARY_MAX)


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
    task: str = "",
) -> str:
    """The line when the model's own is missing or unfinished: only facts the mail proved.

    "Asked by Acme Corp for Rs. 8,400, due 15 December." It is one finished sentence, never a row of
    fragments. When the mail states no amount and no date it says so, which is itself the truth the owner
    needs ("no amount or date was given").
    """
    who = " ".join(without_honorific(person).split())[:40] or "Someone"
    lead = f"{'Promised' if kind == 'follow_up' else 'Asked'} by {who}"
    if task and ("@" in who or (not amounts and not due_label and not term)):
        label = who if "@" not in who else "The sender"
        verb = "promised to" if kind == "follow_up" else "asks you to"
        first, _, rest = task.rstrip(".").partition(" ")
        lead = f"{label} {verb} {_lower_first(first)} {rest}".rstrip()
    if amounts:
        lead += " for " + " and ".join(amounts)
    when: list[str] = []
    if term:
        when.append(term)
    if due_label:
        label = " ".join(due_label.split())
        when.append(label[:1].lower() + label[1:])
    if not task and not amounts and not when:
        return clip_at_boundary(f"{lead}, with no amount or date stated.", SUMMARY_MAX)
    return clip_at_boundary(", ".join([lead, *when]) + ".", SUMMARY_MAX)


def compose_reason(*, person: str, kind: str, asked_on: date, due_label: str | None) -> str:
    """A reason with absolute dates only, for when the model's says "today" or "overdue"."""
    # Chat hides an address as "an email address", which names nobody.
    who = (
        "The sender"
        if _ADDRESS.fullmatch(person.strip())
        else " ".join(without_honorific(person).split())[:40] or "Someone"
    )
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
    task: str = "",
) -> tuple[str, bool]:
    """The summary to show and whether it is the model's own (True) or written here (False)."""
    text = " ".join(str(proposed or "").split())
    if summary_is_finished(text, person=person, amounts=amounts, due=due, no_amount=no_amount):
        return text, True
    return compose_summary(
        person=person, kind=kind, due_label=due_label, amounts=amounts, term=term, task=task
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
    # A reason saved before may still open with the sender's address.
    opening, _, rest = reason.partition(" ")
    if rest and _ADDRESS.fullmatch(person.strip()) and person.strip().startswith(opening):
        out["reason"] = f"The sender {rest}"
    if asked is not None and has_relative_day(reason):
        out["reason"] = compose_reason(person=person, kind=kind, asked_on=asked, due_label=label)
    return out


def finish_card(card: dict[str, Any], *, today: date | None = None) -> dict[str, Any]:
    """A saved card as it is shown now: a finished summary, and no reason that says "today".

    A finding saved before summaries existed is not read again by the model for this: what it already
    proved (the sender, the quote, the stated date) is enough to write the line in code. A card that
    already has a summary keeps it. A card with two or more open requests says all of them, in its title
    and its summary, from the same rows it lists, and calls a date that has passed overdue as of `today`.
    The input is never modified.
    """
    person = str(card.get("person") or "")
    out = _finish_one(card, person=person)
    obligations = card.get("obligations")
    if isinstance(obligations, list):
        out["obligations"] = [
            _finish_one(item, person=person) if isinstance(item, dict) else item
            for item in obligations
        ]
        opened = [
            item
            for item in out["obligations"]
            if isinstance(item, dict) and item.get("status", "open") == "open" and item.get("title")
        ]
        if len(opened) >= 2:
            kind = "follow_up" if card.get("kind") == "follow_up" else "reply"
            # A missed meeting's original time is context, not a new deadline.
            # Preserve its checked sentence alongside dated deliverables.
            meetings = [item for item in opened if item.get("reschedule_missed")]
            others = [item for item in opened if not item.get("reschedule_missed")]
            titles = [str(item["title"]) for item in meetings + others]
            title = join_titles(titles)
            # The same participant can occur in both task labels. Keep the
            # full rows, but try sharing the name before hiding a task.
            if len(meetings) == 1 and title.endswith(" more"):
                first, *rest = titles
                stem, _, participant = first.rpartition(" ")
                if (
                    stem.endswith((" with", " to"))
                    and participant.isalpha()
                    and participant[:1].isupper()
                ):
                    compact = [item.removesuffix(f" to {participant}") for item in rest]
                    candidate = join_titles([first, *compact])
                    if not candidate.endswith(" more"):
                        title = candidate
            summary = multi_summary(
                person=card.get("_requester") or ("The sender" if "@" in person else person),
                kind=kind,
                tasks=[
                    (
                        str(item["title"]),
                        _day((item.get("due") or {}).get("date"))
                        if isinstance(item.get("due"), dict)
                        else None,
                    )
                    for item in opened
                ],
                today=today,
            )
            if len(meetings) == 1 and others:
                meeting = meetings[0]
                detail = str(meeting.get("summary") or "")
                rest = multi_summary(
                    person=card.get("_requester") or ("The sender" if "@" in person else person),
                    kind=kind,
                    tasks=[
                        (str(item["title"]), _day((item.get("due") or {}).get("date")))
                        for item in others
                    ],
                    today=today,
                )
                combined = f"{detail} {rest}"
                if len(combined) > SUMMARY_MAX and kind == "reply":
                    # Drop the repeated attribution before dropping the event.
                    who = card.get("_requester") or ("The sender" if "@" in person else person)
                    prefix = f"{without_honorific(who)} asks you to "
                    if rest.startswith(prefix):
                        combined = f"{detail} Also {_lower_first(rest[len(prefix) :])}"
                if detail and not has_amount(detail) and len(combined) <= SUMMARY_MAX:
                    summary = combined
            if title:
                out["title"] = title
            if summary:
                out["summary"] = summary
    # A person is named the way the owner knows them, also on a card saved before this was checked.
    for part in (out, *(item for item in out.get("obligations", []) if isinstance(item, dict))):
        for field in ("title", "reason", "summary"):
            if isinstance(part.get(field), str):
                part[field] = without_honorific(part[field])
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
