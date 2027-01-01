"""One's mail brief, written by code from the findings the Mail page shows.

It counts as the Mail page does (`splitAttention` in `mail-followup-model.ts`). Like the page
(`mail-repeats.ts`) it shows one request that came in two emails once. The owner's dismissals and follow-ups are encrypted on their device, which
sends them with the turn. They can only hide a row or list a follow-up. They grant no access.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, replace
from datetime import date, datetime, timedelta
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from hushh_mcp.services.email_mail_brief import _display_name, _mail_text
from hushh_mcp.services.mail_priority import (
    SOON_DAYS,
    STALE_OVERDUE_DAYS,
    attention_key,
    level_of,
    owner_acts,
)
from hushh_mcp.services.mail_search_answer import email_line
from hushh_mcp.services.mail_source_identity import open_source_id
from hushh_mcp.services.pod_mail_saved_findings import SavedMailbox
from hushh_mcp.services.pod_mail_sync_state import conversation_ref

# How much of a quote names a request. The device sends the same length.
QUOTE_KEY = 80
_FOLLOWUPS = "[Follow-ups](/one/gmail?workspace=followups)"
_Source = Field(min_length=1, max_length=2100)

Scope = Literal["brief", "needs_you", "followups", "can_wait"]


class _Choice(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    connection: str = Field(min_length=1, max_length=256)


class HiddenItem(_Choice):
    """A card or update the owner put away. It returns when its email changes."""

    item: str = Field(min_length=1, max_length=64)
    stamp: str = _Source


class FollowedEmail(_Choice):
    source: str = _Source


class TrackedAsk(FollowedEmail):
    """A request that is or was a follow-up. `settled` ones are done or put away."""

    quote: str = Field(min_length=1, max_length=QUOTE_KEY)
    settled: bool


class OpenFollowup(FollowedEmail):
    quotes: list[tuple[str, str]] = Field(min_length=1, max_length=2)
    title: str = Field(min_length=1, max_length=160)
    person: str = Field(max_length=160)
    due: str = Field(default="", pattern=r"^(\d{4}-\d{2}-\d{2})?$")
    # The owner has the next move.
    owed: bool
    # A file or a draft that only the follow-up holds.
    holds: bool
    # The sealed id of its conversation. An app from before this field sends none.
    thread: str = Field(default="", max_length=2100)


class OwnerChoices(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    hidden: list[HiddenItem] = Field(max_length=200)
    followed: list[FollowedEmail] = Field(max_length=200)
    tracked: list[TrackedAsk] = Field(max_length=200)
    followups: list[OpenFollowup] = Field(max_length=200)


def owner_choices(raw: Any) -> OwnerChoices | None:
    """The device's choices. None when it sent none, or sent something that is not them."""
    try:
        return OwnerChoices.model_validate_json(raw) if raw else None
    except ValidationError:
        return None


@dataclass(frozen=True)
class SavedAnswer:
    text: str
    # The numbered emails, in the order shown, and the mailbox of each.
    message_ids: list[str]
    slots: list[str]
    complete: bool


@dataclass(frozen=True)
class _Row:
    box: SavedMailbox
    source: str
    title: Any
    person: Any
    detail: Any
    due: date | None
    # The day its newest email came. A follow-up knows it only from a card or an update.
    on: date
    reply: bool = False
    # Nothing says it matters now, and it is not due soon.
    calm: bool = False
    # It matters now, or it is due soon.
    pressing: bool = False
    # The email it opens, once it is known to be in this owner's own mailbox.
    message_id: str = ""
    # Its conversation has a newer email that is not read yet.
    behind: bool = False
    # What matters most sorts first.
    rank: tuple[Any, ...] = ()
    # The title of each open request in it, and every number its email and title state.
    asks: tuple[str, ...] = ()
    figures: frozenset[str] = frozenset()
    # Who the email went to, when it did not go to the owner alone.
    sent_to: str = ""
    # How many emails ask for this.
    emails: int = 1


def _source(card: dict[str, Any]) -> str:
    proof = (card.get("evidence") or [{}])[0]
    return str((card.get("action") or proof).get("source_id") or "")


def _day(value: Any) -> date | None:
    try:
        return date.fromisoformat(str(value or "")[:10])
    except ValueError:
        return None


def _came(card: dict[str, Any], now: datetime) -> date | None:
    """The owner's day its newest email came. A saved `on` is a UTC day, so the time wins."""
    days: list[date | None] = []
    for proof in card.get("evidence") or ():
        try:
            days.append(datetime.fromisoformat(str(proof["at"])).astimezone(now.tzinfo).date())
        except (KeyError, ValueError):
            days.append(_day(proof.get("on")))
    return max(filter(None, days), default=_day(card.get("on")))


def _day_label(day: date, today: date) -> str:
    return f"{day.strftime('%b')} {day.day}" + ("" if day.year == today.year else f", {day.year}")


def _count(number: int, one: str, many: str) -> str:
    return f"{number} {one if number == 1 else many}"


def _open_asks(box: SavedMailbox, card: dict[str, Any]) -> set[tuple[str, str, str]]:
    proofs = [
        (ask.get("evidence") or [{}])[0]
        for ask in card.get("obligations") or ()
        if ask.get("status") == "open"
    ]
    return {
        (box.connection, str(p.get("source_id")), str(p.get("quote"))[:QUOTE_KEY]) for p in proofs
    }


def _followup_asks(item: OpenFollowup) -> set[tuple[str, str, str]]:
    return {(item.connection, source, quote) for source, quote in item.quotes}


# Not "from", "by", "for", "my" or "your": those change who does what.
_LITTLE_WORDS = frozenset("a an and at in is it of on or re the this that to with".split())


def _same_request(one: _Row, other: _Row) -> bool:
    """One person asking for one thing in two emails: the same words, in any order.

    When in doubt they stay two: a date or a number that differs is another request, and so is
    the same one a week later.
    """
    if (
        one.box is not other.box
        or one.message_id == other.message_id
        or not one.person
        or one.person != other.person
        or abs((one.on - other.on).days) >= 7
        or (one.due and other.due and one.due != other.due)
        or (one.figures and other.figures and one.figures != other.figures)
    ):
        return False
    said, known = (
        {frozenset(re.findall(r"\w+", ask.casefold())) - _LITTLE_WORDS for ask in row.asks}
        for row in (one, other)
    )
    # Every request of the one is in the other. Two words say too little to tell.
    return bool(said) and said <= known and all(len(words) > 2 for words in said)


def _once(rows: list[_Row]) -> list[_Row]:
    """Each request once, in the place of its first row. The row that asks for more stays."""
    kept: list[_Row] = []
    for row in rows:
        for index, held in enumerate(kept):
            if _same_request(row, held) or _same_request(held, row):
                stays = row if len(row.asks) > len(held.asks) else held
                due = held.due or row.due
                kept[index] = replace(
                    stays,
                    due=due,
                    emails=held.emails + row.emails,
                    calm=held.calm and row.calm,
                    pressing=held.pressing or row.pressing,
                )
                break
        else:
            kept.append(row)
    return kept


def _soon(due: date | None, today: date) -> bool:
    return due is not None and -STALE_OVERDUE_DAYS <= (due - today).days <= SOON_DAYS


def _pressing(card: dict[str, Any], today: date) -> bool:
    signals = card.get("signals")
    return (
        level_of(card) not in ("routine", "low")
        or bool(isinstance(signals, dict) and signals.get("starred"))
        or _soon(_day((card.get("due") or {}).get("date")), today)
    )


def _rows(
    boxes: dict[str, SavedMailbox],
    choices: OwnerChoices,
    now: datetime,
    *,
    key: bytes,
    owner_user_id: str,
    conversations: dict[str, str] | None = None,
    numbered: bool = True,
) -> tuple[list[_Row], list[_Row], list[_Row], set[str]]:
    """What needs the owner, what waits on somebody else, what is only news, and the ids that
    name an email in more than one mailbox.

    `conversations` names the conversation of each follow-up, by its sealed id. An item whose
    email cannot be opened is dropped before anything else, so it never hides one that can, and
    an answer never counts what it cannot show.
    """
    today = now.date()
    talks = conversations or {}
    unread = {
        (box.connection, str(row["conversation"]))
        for box in boxes.values()
        for row in box.new or ()
        if row.get("conversation")
    }
    came: dict[tuple[str, str], date] = {}
    graded: dict[tuple[str, str], dict[str, Any]] = {}
    for box in boxes.values():
        for card in box.picture["attention"]:
            for proof in card.get("evidence") or ():
                graded.setdefault((box.connection, str(proof.get("source_id"))), card)
        for card in (*box.picture["attention"], *box.picture["updates"]):
            if day := _came(card, now):
                for proof in ({"source_id": _source(card)}, *(card.get("evidence") or ())):
                    mail = (box.connection, str(proof.get("source_id")))
                    came[mail] = max(day, came.get(mail, day))

    def rank(item: dict[str, Any], on: date) -> tuple[Any, ...]:
        # What was asked of the owner alone comes before what was asked of several people. The last
        # parts of the key are for saved cards only, so the newest day stands in for them.
        *most, starred = attention_key(item, today)[:5]
        return (*most, bool(item.get("sent_to")), starred, -on.toordinal())

    def row(box: SavedMailbox, card: dict[str, Any], detail: str, reply: bool = False) -> _Row:
        on = _came(card, now) or today
        due = _day((card.get("due") or {}).get("date"))
        person, title = card.get("person"), card.get("title")
        open_asks = [
            ask for ask in card.get("obligations") or () if ask.get("status", "open") == "open"
        ]
        quotes = [
            str(proof.get("quote") or "")
            for holder in (open_asks or [card])
            for proof in holder.get("evidence") or ()
        ]
        return _Row(
            box,
            _source(card),
            title,
            person,
            card.get(detail),
            due,
            on,
            reply,
            # An item nobody graded is not one that can wait.
            calm=bool(card.get("priority")) and not _pressing(card, today),
            pressing=_pressing(card, today),
            behind=(box.connection, str(card.get("conversation"))) in unread,
            rank=rank(card, on),
            asks=tuple(str(ask.get("title") or title) for ask in open_asks) or (str(title),),
            figures=frozenset(re.findall(r"\d[\d.,]*\d|\d", " ".join([str(title), *quotes]))),
            sent_to=str(card.get("sent_to") or ""),
        )

    def followup(item: OpenFollowup) -> _Row:
        box = boxes[item.connection]
        on = came.get((item.connection, item.source), date.min)
        return _Row(
            box,
            item.source,
            item.title,
            item.person,
            "",
            _day(item.due),
            on,
            item.owed,
            pressing=_soon(_day(item.due), today),
            behind=(item.connection, talks.get(item.thread, "")) in unread,
            # It matters as much as One judged its email to, and no more for being a follow-up.
            rank=rank(
                {
                    **graded.get((item.connection, item.source), {}),
                    "due": {"date": item.due},
                    "kind": "reply" if item.owed else "follow_up",
                },
                on,
            ),
            asks=(item.title,),
            figures=frozenset(
                re.findall(r"\d[\d.,]*\d|\d", " ".join([item.title, *(q for _, q in item.quotes)]))
            ),
        )

    homes: dict[str, set[str]] = {}
    emails: dict[tuple[str, str], str] = {}
    for box in boxes.values():
        cards_of = (*box.picture["attention"], *box.picture["updates"])
        theirs = [i.source for i in choices.followups if i.connection == box.connection]
        for source in {*map(_source, cards_of), *theirs}:
            try:
                found = open_source_id(source, key=key, owner_user_id=owner_user_id)
            except ValueError:
                continue
            if found.account == box.mailbox_id:
                emails[box.connection, source] = found.message_id
                homes.setdefault(found.message_id, set()).add(box.mailbox_id)
        for new in box.new or ():
            homes.setdefault(new["message_id"], set()).add(box.mailbox_id)
    # A number names one email, so an id two mailboxes share gets none.
    ambiguous = {message_id for message_id, found in homes.items() if len(found) > 1}

    def opens(box: SavedMailbox, source: str) -> bool:
        message_id = emails.get((box.connection, source))
        return message_id is not None and not (numbered and message_id in ambiguous)

    hidden = {(item.connection, item.item, item.stamp) for item in choices.hidden}
    followed = {(item.connection, item.source) for item in choices.followed}
    tracked = {(item.connection, item.source, item.quote) for item in choices.tracked}
    settled = {
        (item.connection, item.source, item.quote) for item in choices.tracked if item.settled
    }

    def shown(kind: str) -> list[tuple[SavedMailbox, dict[str, Any]]]:
        return [
            (box, card)
            for box in boxes.values()
            for card in box.picture[kind]
            if (box.connection, str(card.get("id")), _source(card)) not in hidden
            and opens(box, _source(card))
        ]

    cards = [
        (box, card, asks)
        for box, card in shown("attention")
        if (box.connection, _source(card)) not in followed
        and not ((asks := _open_asks(box, card)) and asks <= settled)
    ]
    if len(boxes) > 1:
        cards.sort(key=lambda found: attention_key(found[1], today))
    board = [
        item
        for item in choices.followups
        if item.connection in boxes and opens(boxes[item.connection], item.source)
    ]
    owed = [item for item in board if item.owed]
    held = {ask for item in owed if item.holds for ask in _followup_asks(item)}
    replies = {ask for item in owed for ask in _followup_asks(item)}
    mine = [
        (box, card, asks)
        for box, card, asks in cards
        if owner_acts(card)
        and not asks & held
        and (not asks or not asks <= tracked or asks & replies)
    ]
    listed = {ask for _, _, asks in mine for ask in asks}
    # A card is its whole conversation read again, so it replaces an older request One found in it.
    # What the owner tracked by hand, or keeps a file or a draft in, always stays.
    reread = {
        (box.connection, str(card["conversation"]))
        for box, card, _ in mine
        if card.get("conversation")
    }

    def replaced(item: OpenFollowup) -> bool:
        by_hand = (item.connection, item.quotes[0][0]) in followed
        return not by_hand and (item.connection, talks.get(item.thread, "")) in reread

    needs = [
        followup(i) for i in owed if i.holds or not (_followup_asks(i) & listed or replaced(i))
    ]
    needs += [row(box, card, "reason", reply=True) for box, card, _ in mine]
    needs.sort(key=lambda found: found.rank)
    waiting = [followup(item) for item in board if not item.owed]
    waiting += [
        row(box, card, "reason")
        for box, card, asks in cards
        if not owner_acts(card) and not (asks and asks <= tracked)
    ]
    news = [row(box, card, "line") for box, card in shown("updates")]
    needs, waiting, news = (
        _once([replace(row, message_id=emails[row.box.connection, row.source]) for row in rows])
        for rows in (needs, waiting, news)
    )
    return needs, waiting, news, ambiguous


def reads_back_to(boxes: list[SavedMailbox], now: datetime) -> date | None:
    """The first day every mailbox was read from, or None while a first read still runs."""
    covers = [box.picture["coverage"] for box in boxes if box.picture]
    if not covers or not all(cover["initial_bootstrap_completed"] for cover in covers):
        return None
    return max(
        datetime.fromtimestamp(cover["covered_since"], now.tzinfo).date()
        if cover.get("covered_since")
        else (now - timedelta(days=cover["window_days"])).date()
        for cover in covers
    )


def _notes(
    boxes: list[SavedMailbox], choices: OwnerChoices | None, now: datetime, *, whole: bool
) -> tuple[list[str], bool]:
    """What the answer could not cover, and whether it covered everything."""
    notes: list[str] = []
    if whole and (start := reads_back_to(boxes, now)):
        notes.append(
            f"This covers mail since {_day_label(start, now.date())}. "
            "To include older mail, choose a longer time in [Mail](/one/gmail)."
        )
    read = [box for box in boxes if box.picture]
    first = [box for box in read if not box.picture["coverage"]["initial_bootstrap_completed"]]
    if first:
        notes.append("I'm still going through your mail, so there may be more.")
    # Newer mail that the answer lists itself needs no note.
    late = [
        box.picture["last_synced_at"]
        for box in read
        if not box.current and box not in first and box.new is None
    ]
    if late:
        moment = datetime.fromtimestamp(min(at or 0 for at in late), now.tzinfo)
        clock = moment.strftime("%I:%M %p").lstrip("0")
        day = "" if moment.date() == now.date() else f" on {_day_label(moment.date(), now.date())}"
        notes.append(
            f"I haven't read mail that came in after {clock}{day} yet."
            if all(late)
            else "I haven't read your newest mail yet."
        )
    # Mail that only waits for the next read is what the note above already says.
    unsure = [box for box in read if box.current and box.picture["coverage"]["unverified"]]
    if any((box.picture.get("verification") or {}).get("recovering") for box in unsure):
        notes.append("Some emails are still being checked.")
    elif unsure:
        # Every retry is used up, so waiting changes nothing.
        notes.append(
            "I couldn't fully check some emails. Look through [Mail](/one/gmail) for those."
        )
    for box in boxes:
        name = box.address or "One mailbox"
        if box.needs_reconnect:
            notes.append(f"{name} is not included. Reconnect it in Connections.")
        elif not box.picture:
            notes.append(f"{name} is not included. Open Mail to start checking it.")
    if choices is None:
        notes.append("I couldn't check what you already put away, so some of this may be done.")
    unread = any(box.new for box in read)
    return notes, not (first or late or unsure or unread) and len(read) == len(boxes)


def saved_brief(
    boxes: list[SavedMailbox],
    *,
    scope: Scope,
    choices: OwnerChoices | None,
    since: date | None,
    limit: int | None = None,
    owner_user_id: str,
    key: bytes,
    now: datetime,
) -> SavedAnswer:
    today = now.date()
    if scope == "followups" and choices is None:
        text = f"I couldn't get your follow-ups just now. They are in {_FOLLOWUPS}."
        return SavedAnswer(text, [], [], False)
    needs, waiting, news, ambiguous = _rows(
        {box.connection: box for box in boxes if box.picture},
        choices or OwnerChoices(hidden=[], followed=[], tracked=[], followups=[]),
        now,
        key=key,
        owner_user_id=owner_user_id,
        conversations=_conversations(boxes, choices, key=key, owner_user_id=owner_user_id),
    )
    if scope == "can_wait":
        calm = [row for row in needs if row.calm]
        sooner, needs = len(needs) - len(calm), calm
        waiting, news = ([row for row in rows if not row.pressing] for rows in (waiting, news))
    owed = len(needs)
    if since:
        needs, waiting, news = (
            [row for row in rows if row.on >= since] for rows in (needs, waiting, news)
        )
    notes, complete = _notes(
        # A day that was asked for is its own range, and a follow-up is kept whatever its age.
        boxes,
        choices,
        now,
        whole=not since and scope != "followups",
    )
    if ambiguous:
        complete = False
        notes.append(
            "Some emails had matching IDs across mailboxes and were left unnumbered. "
            "Open [Mail](/one/gmail) to review them."
        )
    other = sooner if scope == "can_wait" else owed - len(needs)
    others = (
        f"{_count(other, 'other thing still needs', 'other things still need')} you"
        " in [Mail](/one/gmail)."
    )
    when = f"since {_day_label(since, today)}" if since and since != today else "from today"
    if needs:
        emails = len({row.message_id for row in needs})
        lead = f"{_count(len(needs), 'thing needs', 'things need')} you"
        # Each email has one number below, so say when one of them asks for several things.
        lead += f", in {_count(emails, 'email', 'emails')}." if emails < len(needs) else "."
    elif owed:
        # One sentence, so the brief never says nothing needs the owner and then that something does.
        so_far = "" if complete else " so far"
        lead = f"Nothing {when} needs you{so_far}, but {others}"
    elif complete:
        lead = "Nothing in your mail needs you right now."
    elif scope != "followups" and any(box.new for box in boxes):
        lead = "Nothing in the mail I've read needs you."
    else:
        lead = "Nothing needs you in the mail checked so far."
    sections = {
        "brief": [
            ("Needs your attention", needs, min(limit or 10, 10)),
            ("Waiting on others", waiting, 3),
            ("Recent updates", news, 3),
        ],
        "needs_you": [("Needs your attention", needs, min(limit or 25, 25))],
        "followups": [("Needs your attention", needs, 25), ("Waiting on others", waiting, 25)],
        "can_wait": [
            ("No rush", needs, min(limit or 10, 10)),
            ("Waiting on others", waiting, 5),
            ("Only updates", news, 5),
        ],
    }[scope]
    if scope == "can_wait":
        quiet = len(needs) + len(waiting) + len(news)
        if quiet:
            lead = f"{_count(quiet, 'thing', 'things')} can wait."
        elif sooner:
            lead = "Nothing I found in your mail can wait."
    parts = [lead]
    numbers: dict[str, int] = {}
    slots: list[str] = []
    for title, rows, most in sections:
        groups: dict[str, list[_Row]] = {}
        for row in rows:
            groups.setdefault(row.message_id, []).append(row)
        listed = []
        drawn = 0
        for message_id, asks in list(groups.items())[:most]:
            drawn += len(asks)
            new = message_id not in numbers
            number = numbers.setdefault(message_id, len(numbers) + 1)
            if new:
                slots.append(asks[0].box.slot)
            # One number for each email, so "do the first one" can only mean one email.
            # Its other requests go on lines of their own inside that item, by a Markdown break.
            line = (f"{number}. " if new else "- ") + _line(asks[0], number, today)
            for before, ask in zip(asks, asks[1:], strict=False):
                line += f"  \n   {_line(ask, number, today, ask.person != before.person)}"
            listed.append(line)
        if listed:
            if more := len(rows) - drawn:
                listed.append(f"\n{more} more in [Mail](/one/gmail).")
            parts.append("\n".join([f"**{title}**", *listed]))
    if scope != "followups" and (fresh := _new_lines(boxes, numbers, slots, now, ambiguous)):
        parts.append("\n".join(["**New, not read yet**", *fresh]))
    if other and (needs or scope == "can_wait"):
        parts.append(others)
    if notes:
        parts.append(" ".join(notes))
    return SavedAnswer("\n\n".join(parts), list(numbers), slots, complete)


def _conversations(
    boxes: list[SavedMailbox], choices: OwnerChoices | None, *, key: bytes, owner_user_id: str
) -> dict[str, str]:
    """Each follow-up's sealed conversation, named the way the saved findings name it."""
    homes = {box.connection: box.mailbox_id for box in boxes}
    found: dict[str, str] = {}
    for item in choices.followups if choices else ():
        try:
            thread = open_source_id(item.thread, key=key, owner_user_id=owner_user_id)
        except ValueError:
            continue
        if thread.account == homes.get(item.connection):
            found[item.thread] = conversation_ref(thread.message_id)
    return found


def _new_lines(
    boxes: list[SavedMailbox],
    numbers: dict[str, int],
    slots: list[str],
    now: datetime,
    exclude: set[str],
) -> list[str]:
    """Mail newer than what One has read, numbered after the rest. Only who and what about."""
    came = [(row, box) for box in boxes if box.picture for row in box.new or ()]
    came.sort(key=lambda found: str(found[0].get("received_at") or ""), reverse=True)
    lines = []
    for row, box in came:
        if row["message_id"] in numbers or row["message_id"] in exclude:
            continue
        number = numbers[row["message_id"]] = len(numbers) + 1
        slots.append(box.slot)
        lines.append(f"{number}. {email_line(row, number, now.tzinfo, here=True)}")
    if any(box.more_new for box in boxes):
        lines.append("\nMore new mail is in your [Inbox](/one/gmail?workspace=inbox).")
    return lines


def day_mail(
    boxes: list[SavedMailbox],
    choices: OwnerChoices | None,
    now: datetime,
    limit: int,
    *,
    key: bytes,
    owner_user_id: str,
) -> tuple[list[dict[str, Any]], int]:
    """What the Mail page holds for the owner, as facts for a day brief, and how many more
    need them than fit in it. `_email` is the mailbox and id of an item's email, when only one
    email has that id. It is for the caller's own list and never for an answer."""
    needs, waiting, _news, ambiguous = _rows(
        {box.connection: box for box in boxes if box.picture},
        choices or OwnerChoices(hidden=[], followed=[], tracked=[], followups=[]),
        now,
        key=key,
        owner_user_id=owner_user_id,
        conversations=_conversations(boxes, choices, key=key, owner_user_id=owner_user_id),
        # The brief has no numbers, so mail whose id is in two mailboxes still counts here.
        numbered=False,
    )
    # A third of the room is for what the owner is waiting on, when there is any.
    room = limit - min(len(waiting), limit // 3)
    found = [("needs the owner", row) for row in needs[:room]]
    found += [("waiting on them", row) for row in waiting[: limit - len(found)]]
    items = []
    for state, row in found:
        facts = {
            # One's own words. The email's subject line is another text, so it is not called that.
            "about": _mail_text(row.title, 120),
            "from": _display_name(row.person),
            "why": _mail_text(row.detail, 200),
            "due": row.due.isoformat() if row.due else "",
            "arrived": row.on.isoformat() if row.on != date.min else "",
            "can_draft_reply": row.reply or None,
            "newer_email_not_read_yet": row.behind or None,
            "sent_to": _mail_text(row.sent_to, 80),
            "asked_in_emails": row.emails if row.emails > 1 else None,
            "_email": None if row.message_id in ambiguous else (row.box.slot, row.message_id),
        }
        items.append({"state": state, **{key: value for key, value in facts.items() if value}})
    return items, max(0, len(needs) - room)


def _line(row: _Row, number: int, today: date, named: bool = True) -> str:
    title = _mail_text(row.title, 160) or "Open email"
    text = f"[{title}](#one-mail-read-{number})"
    if named and (name := _display_name(row.person)):
        text = f"**{name}** · {text}"
    detail = _mail_text(row.detail, 220) or ""
    if detail:
        text += f": {detail}" + ("" if detail[-1] in ".!?" else ".")
    if row.due:
        when = "today" if row.due == today else _day_label(row.due, today)
        text += f" {'Was due' if row.due < today else 'Due'} {when}."
    if row.sent_to:
        text += f" Sent to {_mail_text(row.sent_to, 80)}."
    if row.emails > 1:
        text += f" Asked in {row.emails} emails."
    if row.behind:
        text += " They sent something newer that I haven't read, so this may have changed."
    return f"{text} [Draft reply](#one-mail-reply-{number})" if row.reply else text
