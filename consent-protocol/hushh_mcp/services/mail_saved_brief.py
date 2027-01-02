"""One's mail brief, written by code from the findings the Mail page shows.

Both the Mail page projection and Chat brief share one canonical grouping rule (`mail_repeats.py`),
one owner-action rule (`mail_priority.py`), and identical dismissals/follow-ups so lists and counts
agree 1:1. The owner's dismissals and follow-ups are encrypted on their device, which sends them
with the turn. They can only hide a row or list a follow-up. They grant no access.
"""

from __future__ import annotations

from dataclasses import dataclass, replace
from datetime import date, datetime, timedelta, timezone
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from hushh_mcp.services.email_mail_brief import _display_name, _mail_text
from hushh_mcp.services.mail_priority import (
    SOON_DAYS,
    STALE_OVERDUE_DAYS,
    attention_key,
    card_is_open,
    level_of,
    owner_acts,
    update_key,
)
from hushh_mcp.services.mail_repeats import (
    fold_repeats,
    fold_updates,
    repeat_groups,
    update_groups,
)
from hushh_mcp.services.mail_search_answer import email_line
from hushh_mcp.services.mail_source_identity import open_source_id
from hushh_mcp.services.pod_mail_saved_findings import SavedMailbox
from hushh_mcp.services.pod_mail_sync_state import conversation_ref, present

# How much of a quote names a request. The device sends the same length.
QUOTE_KEY = 80
# How many of each choice one turn carries.
_MAX_EACH = 200
# An answer that numbers more emails than this cannot be opened by number at all.
MAX_NUMBERED = 50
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
    hidden: list[HiddenItem] = Field(max_length=_MAX_EACH)
    followed: list[FollowedEmail] = Field(max_length=_MAX_EACH)
    tracked: list[TrackedAsk] = Field(max_length=_MAX_EACH)
    followups: list[OpenFollowup] = Field(max_length=_MAX_EACH)
    # Whether there are more follow-ups than these. An app from before this field does not say.
    moreFollowups: bool | None = None  # noqa: N815


def has_every_followup(choices: OwnerChoices | None) -> bool:
    """Whether these are all the follow-ups the owner has. None came when the device sent nothing."""
    if choices is None:
        return False
    if choices.moreFollowups is None:
        # As many as fit, from an app that cannot say it left some out.
        return len(choices.followups) < _MAX_EACH
    return not choices.moreFollowups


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
    # Who the email went to, when it did not go to the owner alone.
    sent_to: str = ""
    # How many emails ask for this.
    emails: int = 1
    # Listed with the owner's own requests of the same email, so the line says who acts.
    theirs: bool = False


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


def _when(proof: dict[str, Any]) -> tuple[datetime, datetime] | None:
    """The earliest and the latest one email can have come. Without its time, its UTC day is known."""
    try:
        at = datetime.fromisoformat(str(proof["at"])).astimezone(timezone.utc)
    except (KeyError, ValueError):
        if (day := _day(proof.get("on"))) is None:
            return None
        start = datetime(day.year, day.month, day.day, tzinfo=timezone.utc)
        return start, start + timedelta(days=1)
    return at, at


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


def _followup_mail(item: OpenFollowup) -> set[tuple[str, str]]:
    return {(item.connection, source) for source in (item.source, *(s for s, _ in item.quotes))}


def _proof_sources(card: dict[str, Any]) -> list[str]:
    return [str(proof.get("source_id")) for proof in card.get("evidence") or ()]


def _all_read(box: SavedMailbox) -> bool:
    """Whether this check knows every conversation of this mailbox that it has not read yet."""
    return box.reconciled and (box.current or (box.new is not None and not box.more_new))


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

    The findings come as they were saved. Repeats are grouped here once, by the Mail page's own
    rule, while the marks that tell two requests apart are still on them.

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
    # The latest each email can have come.
    sent: dict[tuple[str, str], datetime] = {}
    # What One judged of each email, by the request in it that matters most.
    graded: dict[tuple[str, str], dict[str, Any]] = {}
    asked: list[tuple[SavedMailbox, list[dict[str, Any]], dict[str, Any]]] = []
    told: list[tuple[SavedMailbox, list[dict[str, Any]], dict[str, Any]]] = []
    for box in boxes.values():
        asked += [
            (box, group, fold_repeats(group)) for group in repeat_groups(box.picture["attention"])
        ]
        updates = sorted(box.picture["updates"], key=update_key)
        told += [(box, group, fold_updates(group)) for group in update_groups(updates)]
        for card in (*box.picture["attention"], *box.picture["updates"]):
            if day := _came(card, now):
                for proof in ({"source_id": _source(card)}, *(card.get("evidence") or ())):
                    mail = (box.connection, str(proof.get("source_id")))
                    came[mail] = max(day, came.get(mail, day))
            for proof in card.get("evidence") or ():
                if span := _when(proof):
                    mail = (box.connection, str(proof.get("source_id")))
                    sent[mail] = min(span[1], sent.get(mail, span[1]))

    asked.sort(key=lambda found: attention_key(found[2], today))
    for box, group, whole in asked:
        for member in group:
            for source in {_source(member), *(_proof_sources(member))}:
                graded.setdefault((box.connection, source), whole)

    def rank(item: dict[str, Any], on: date) -> tuple[Any, ...]:
        # What was asked of the owner alone comes before what was asked of several people. The last
        # parts of the key are for saved cards only, so the newest day stands in for them.
        *most, starred = attention_key(item, today)[:5]
        return (*most, bool(item.get("sent_to")), starred, -on.toordinal())

    def row(box: SavedMailbox, card: dict[str, Any], detail: str, reply: bool = False) -> _Row:
        on = _came(card, now) or today
        due = _day((card.get("due") or {}).get("date"))
        person, title = card.get("person"), card.get("title")
        return _Row(
            box,
            _source(card),
            title,
            person,
            card.get(detail),
            due,
            on,
            # Mail that changed since may hold the reply already.
            reply and box.reconciled,
            # An item nobody graded is not one that can wait.
            calm=bool(card.get("priority")) and not _pressing(card, today),
            pressing=_pressing(card, today),
            behind=(box.connection, str(card.get("conversation"))) in unread,
            rank=rank(card, on),
            sent_to=str(card.get("sent_to") or ""),
            emails=int(card.get("repeat_count") or 1),
        )

    def followup(item: OpenFollowup) -> _Row:
        box = boxes[item.connection]
        on = came.get((item.connection, item.source), date.min)
        # A follow-up that moved to a newer email is still about the request One judged.
        judged = next(
            (
                graded[item.connection, source]
                for source in (item.source, *(source for source, _ in item.quotes))
                if (item.connection, source) in graded
            ),
            {},
        )
        return _Row(
            box,
            item.source,
            item.title,
            item.person,
            "",
            _day(item.due),
            on,
            item.owed and box.reconciled,
            pressing=_soon(_day(item.due), today) or bool(judged and _pressing(judged, today)),
            behind=(item.connection, talks.get(item.thread, "")) in unread,
            # It matters as much as One judged its email to, and no more for being a follow-up.
            rank=rank(
                {
                    **judged,
                    "due": {"date": item.due},
                    "kind": "reply" if item.owed else "follow_up",
                },
                on,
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
    here = [item for item in choices.followups if item.connection in boxes]
    board: list[OpenFollowup] = []
    # A follow-up that cannot be shown stands for nothing, so the card it came from still does.
    lost: list[OpenFollowup] = []
    for item in here:
        (board if opens(boxes[item.connection], item.source) else lost).append(item)
    tracked -= {ask for item in lost for ask in _followup_asks(item)} - {
        ask for item in board for ask in _followup_asks(item)
    }
    followed -= {mail for item in lost for mail in _followup_mail(item)} - {
        mail for item in board for mail in _followup_mail(item)
    }
    settled = {
        (item.connection, item.source, item.quote) for item in choices.tracked if item.settled
    }

    def shown(
        groups: list[tuple[SavedMailbox, list[dict[str, Any]], dict[str, Any]]], fold: Any
    ) -> list[tuple[SavedMailbox, dict[str, Any], dict[str, Any]]]:
        """Each request or notice as it can be shown, and as the Mail page holds it.

        The owner decided about the whole of it, so that is what a decision is matched to. What is
        shown rests only on the emails that open."""
        return [
            (box, present(fold(usable), today), whole)
            for box, group, whole in groups
            if (box.connection, str(whole.get("id")), _source(whole)) not in hidden
            and (usable := [member for member in group if opens(box, _source(member))])
        ]

    cards = [
        (box, card, asks)
        for box, card, whole in shown(asked, fold_repeats)
        if card_is_open(card)
        and not {(box.connection, _source(card)), (box.connection, _source(whole))} & followed
        and not ((asks := _open_asks(box, card)) and asks <= settled)
        and not ((every := _open_asks(box, whole)) and every <= settled)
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
    # That is only known once this check has read the conversation to its newest email. Before that
    # the card may be the older of the two. What the owner tracked by hand, or keeps a file or a
    # draft in, always stays.
    # The earliest the newest email of each such conversation can have come.
    reread: dict[tuple[str, str], datetime] = {}
    read_in: dict[tuple[str, str], set[str]] = {}
    for box, card, _ in mine:
        talk = (box.connection, str(card.get("conversation") or ""))
        if talk[1] and talk not in unread and not card.get("provisional") and _all_read(box):
            never = datetime.min.replace(tzinfo=timezone.utc)
            spans = map(_when, (*(card.get("evidence") or ()), card))
            reread[talk] = max(reread.get(talk, never), *(span[0] for span in spans if span), never)
            read_in.setdefault(talk, set()).update({_source(card), *_proof_sources(card)})

    def replaced(item: OpenFollowup) -> bool:
        by_hand = (item.connection, item.quotes[0][0]) in followed
        talk = (item.connection, talks.get(item.thread, ""))
        if by_hand or talk not in reread:
            return False
        # An email One kept nothing else of was read with the rest of its conversation. Of one it
        # did, the time says which is newer. When two times may be either way round, both stay.
        its = sent.get((item.connection, item.source))
        return its is None or item.source in read_in[talk] or its <= reread[talk]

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
    news = [row(box, card, "line") for box, card, _ in shown(told, fold_updates)]
    needs, waiting, news = (
        [replace(row, message_id=emails[row.box.connection, row.source]) for row in rows]
        for rows in (needs, waiting, news)
    )
    return needs, waiting, news, ambiguous


def _usable(boxes: list[SavedMailbox]) -> list[SavedMailbox]:
    """The mailboxes an answer can rest on. One whose check failed may hold what is already done."""
    return [box for box in boxes if box.picture and not box.refresh_failed]


def _emails(rows: list[_Row]) -> dict[tuple[str, str], list[_Row]]:
    """The requests of each email, in order. An answer counts and numbers emails."""
    found: dict[tuple[str, str], list[_Row]] = {}
    for row in rows:
        found.setdefault((row.box.connection, row.message_id), []).append(row)
    return found


def _joined(first: list[_Row], rest: list[_Row]) -> tuple[list[_Row], list[_Row]]:
    """`first` with the rows of `rest` that are in its emails, and what is left of `rest`."""
    held = _emails(first)
    mine = [row for row in rest if (row.box.connection, row.message_id) in held]
    return [*first, *mine], [row for row in rest if row not in mine]


def reads_back_to(boxes: list[SavedMailbox], now: datetime) -> date | None:
    """The first day every mailbox was read from, or None while a first read still runs."""
    covers = [box.picture["coverage"] for box in _usable(boxes)]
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
    read = _usable(boxes)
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
    unreconciled = [box for box in read if not box.reconciled and box not in first]
    if unreconciled and not late:
        notes.append(
            "I haven't finished checking your latest mailbox changes yet, so some items may "
            "already be handled or there may be newer mail."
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
        elif box.refresh_failed:
            notes.append(f"{name} could not be checked just now.")
        elif not box.picture:
            notes.append(f"{name} is not included. Open Mail to start checking it.")
    if choices is None:
        notes.append(
            "I couldn't check your follow-ups or what you already put away, so some of this may be "
            "done and something may be missing."
        )
    elif not has_every_followup(choices):
        notes.append(f"You have more follow-ups than I could check here. They are in {_FOLLOWUPS}.")
    unread = any(box.new for box in read)
    behind = not has_every_followup(choices) or first or late or unreconciled or unsure or unread
    return notes, not behind and len(read) == len(boxes)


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
    usable = _usable(boxes)
    needs, waiting, news, ambiguous = _rows(
        {box.connection: box for box in usable},
        choices or OwnerChoices(hidden=[], followed=[], tracked=[], followups=[]),
        now,
        key=key,
        owner_user_id=owner_user_id,
        conversations=_conversations(boxes, choices, key=key, owner_user_id=owner_user_id),
    )
    if scope == "can_wait":
        # An email can wait only when all it holds can.
        urgent = _emails([row for row in needs if not row.calm])
        urgent |= _emails([row for row in (*waiting, *news) if row.pressing])
        sooner = len(_emails(needs).keys() & urgent.keys())
        needs, waiting, news = (
            [row for row in rows if (row.box.connection, row.message_id) not in urgent]
            for rows in (needs, waiting, news)
        )
    owed = len(_emails(needs))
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
    count = len(_emails(needs))
    other = sooner if scope == "can_wait" else owed - count
    others = (
        f"{_count(other, 'other thing still needs', 'other things still need')} you"
        " in [Mail](/one/gmail)."
    )
    when = f"since {_day_label(since, today)}" if since and since != today else "from today"
    if not usable and any(box.refresh_failed for box in boxes):
        lead = "I couldn't finish checking your mail just now."
    elif needs:
        lead = f"{_count(count, 'thing needs', 'things need')} you."
    elif owed:
        # One sentence, so the brief never says nothing needs the owner and then that something does.
        so_far = "" if complete else " so far"
        lead = f"Nothing {when} needs you{so_far}, but {others}"
    elif complete:
        lead = "Nothing in your mail needs you right now."
    elif scope != "followups" and any(box.new for box in usable):
        lead = "Nothing in the mail I've read needs you."
    else:
        lead = "Nothing needs you in the mail checked so far."
    quiet = 0
    if scope == "can_wait":
        # One email is one thing that can wait, so all it holds is listed in one place.
        needs, waiting = _joined(needs, [replace(row, theirs=True) for row in waiting])
        waiting = [replace(row, theirs=False) for row in waiting]
        needs, news = _joined(needs, news)
        waiting, news = _joined(waiting, news)
        quiet = len(_emails([*needs, *waiting, *news]))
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
        if quiet:
            lead = f"{_count(quiet, 'thing', 'things')} can wait."
        elif sooner:
            lead = "Nothing I found in your mail can wait."
    parts = [lead]
    numbers: dict[str, int] = {}
    slots: list[str] = []
    for title, rows, most in sections:
        groups = _emails(rows)
        listed = []
        for (_connection, message_id), asks in list(groups.items())[:most]:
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
            if more := len(groups) - len(listed):
                listed.append(f"\n{more} more in [Mail](/one/gmail).")
            parts.append("\n".join([f"**{title}**", *listed]))
    if scope != "followups" and (fresh := _new_lines(usable, numbers, slots, now, ambiguous)):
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
    came = [(row, box) for box in boxes for row in box.new or ()]
    came.sort(key=lambda found: str(found[0].get("received_at") or ""), reverse=True)
    lines = []
    left = set()
    for row, box in came:
        if row["message_id"] in numbers or row["message_id"] in exclude:
            continue
        if len(numbers) >= MAX_NUMBERED:
            left.add(row["message_id"])
            continue
        number = numbers[row["message_id"]] = len(numbers) + 1
        slots.append(box.slot)
        lines.append(f"{number}. {email_line(row, number, now.tzinfo, here=True)}")
    unlisted = any(box.more_new for box in boxes)
    if left:
        least = "At least " if unlisted else ""
        lines.append(
            f"\n{least}{_count(len(left), 'more new email is', 'more new emails are')} in your "
            "[Inbox](/one/gmail?workspace=inbox)."
        )
    elif unlisted:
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
    """What the Mail page holds for the owner, as facts for a day brief, and how many emails
    need them, as the brief counts them. `_email` is the mailbox and id of an item's email, when only one
    email has that id. It is for the caller's own list and never for an answer."""
    needs, waiting, _news, ambiguous = _rows(
        {box.connection: box for box in _usable(boxes)},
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
    return items, len(_emails(needs))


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
    if row.theirs:
        text += " Waiting on them."
    if row.behind:
        text += " They sent something newer that I haven't read, so this may have changed."
    return f"{text} [Draft reply](#one-mail-reply-{number})" if row.reply else text
