"""One's mail brief, written by code from the findings the Mail page shows.

Both the Mail page projection and Chat brief share one canonical grouping rule (`mail_repeats.py`),
one owner-action rule (`mail_priority.py`), and identical dismissals/follow-ups so lists and counts
agree 1:1. The owner's dismissals and follow-ups are encrypted on their device, which sends them
with the turn. They can only hide a row or list a follow-up. They grant no access.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from hushh_mcp.services.email_mail_brief import _display_name, _mail_text
from hushh_mcp.services.mail_priority import attention_key, card_is_open, owner_acts
from hushh_mcp.services.mail_repeats import merge_repeats, merge_update_repeats
from hushh_mcp.services.mail_search_answer import email_line
from hushh_mcp.services.mail_source_identity import open_source_id
from hushh_mcp.services.pod_mail_saved_findings import SavedMailbox

# How much of a quote names a request. The device sends the same length.
QUOTE_KEY = 80
_FOLLOWUPS = "[Follow-ups](/one/gmail?workspace=followups)"
_Source = Field(min_length=1, max_length=2100)

Scope = Literal["brief", "needs_you", "followups"]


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


def _rows(
    boxes: dict[str, SavedMailbox], choices: OwnerChoices, now: datetime
) -> tuple[list[_Row], list[_Row], list[_Row]]:
    """What needs the owner, what waits on somebody else, and what is only news."""
    today = now.date()
    active_boxes = {
        conn: box
        for conn, box in boxes.items()
        if box.picture and not getattr(box, "refresh_failed", False)
    }
    projected: dict[str, dict[str, list[dict[str, Any]]]] = {
        conn: {
            "attention": merge_repeats(list(box.picture.get("attention") or ())),
            "updates": merge_update_repeats(list(box.picture.get("updates") or ())),
        }
        for conn, box in active_boxes.items()
    }
    came: dict[tuple[str, str], date] = {}
    for conn, box in active_boxes.items():
        for card in (*projected[conn]["attention"], *projected[conn]["updates"]):
            if day := _came(card, now):
                for proof in ({"source_id": _source(card)}, *(card.get("evidence") or ())):
                    mail = (box.connection, str(proof.get("source_id")))
                    came[mail] = max(day, came.get(mail, day))

    def row(box: SavedMailbox, card: dict[str, Any], detail: str, reply: bool = False) -> _Row:
        on = _came(card, now) or today
        due = _day((card.get("due") or {}).get("date"))
        person, title = card.get("person"), card.get("title")
        # Withhold unverified reply actions while mailbox history reconciliation is unfinished.
        can_reply = bool(reply) and bool(getattr(box, "reconciled", True))
        return _Row(box, _source(card), title, person, card.get(detail), due, on, can_reply)

    def followup(item: OpenFollowup) -> _Row:
        box = active_boxes[item.connection]
        on = came.get((item.connection, item.source), date.min)
        can_reply = bool(item.owed) and bool(getattr(box, "reconciled", True))
        return _Row(box, item.source, item.title, item.person, "", _day(item.due), on, can_reply)

    hidden = {(item.connection, item.item, item.stamp) for item in choices.hidden}
    followed = {(item.connection, item.source) for item in choices.followed}
    tracked = {(item.connection, item.source, item.quote) for item in choices.tracked}
    settled = {
        (item.connection, item.source, item.quote) for item in choices.tracked if item.settled
    }

    def shown(kind: str) -> list[tuple[SavedMailbox, dict[str, Any]]]:
        return [
            (box, card)
            for conn, box in active_boxes.items()
            for card in projected[conn][kind]
            if (box.connection, str(card.get("id")), _source(card)) not in hidden
        ]

    cards = [
        (box, card, asks)
        for box, card in shown("attention")
        if card_is_open(card)
        and (box.connection, _source(card)) not in followed
        and not ((asks := _open_asks(box, card)) and asks <= settled)
    ]
    if len(active_boxes) > 1:
        cards.sort(key=lambda found: attention_key(found[1], today))
    board = [item for item in choices.followups if item.connection in active_boxes]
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
    needs = [followup(i) for i in owed if i.holds or not _followup_asks(i) & listed]
    needs += [row(box, card, "reason", reply=True) for box, card, _ in mine]
    waiting = [followup(item) for item in board if not item.owed]
    waiting += [
        row(box, card, "reason")
        for box, card, asks in cards
        if not owner_acts(card) and not (asks and asks <= tracked)
    ]
    news = [row(box, card, "line") for box, card in shown("updates")]
    return needs, waiting, news


def _notes(
    boxes: list[SavedMailbox], choices: OwnerChoices | None, now: datetime
) -> tuple[list[str], bool]:
    """What the answer could not cover, and whether it covered everything."""
    notes: list[str] = []
    read = [box for box in boxes if box.picture and not getattr(box, "refresh_failed", False)]
    failed = [box for box in boxes if getattr(box, "refresh_failed", False)]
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
    unreconciled = [
        box for box in read if not getattr(box, "reconciled", True) and box not in first
    ]
    if unreconciled and not late:
        notes.append(
            "I haven't finished checking your latest mailbox changes yet, so some items may "
            "already be handled or there may be newer mail."
        )
    # Mail that only waits for the next read is what the note above already says.
    unsure = any(box.picture["coverage"]["unverified"] for box in read if box.current)
    if unsure:
        notes.append("Some emails are still being checked.")
    for box in boxes:
        name = box.address or "One mailbox"
        if box.needs_reconnect:
            notes.append(f"{name} is not included. Reconnect it in Connections.")
        elif getattr(box, "refresh_failed", False):
            notes.append(f"{name} could not be checked just now.")
        elif not box.picture:
            notes.append(f"{name} is not included. Open Mail to start checking it.")
    if choices is None:
        notes.append("I couldn't check what you already put away, so some of this may be done.")
    unread = any(box.new for box in read)
    return (
        notes,
        not (first or late or unreconciled or unsure or unread or failed)
        and len(read) == len(boxes),
    )


@dataclass(frozen=True)
class _ValidatedRow:
    row: _Row
    message_id: str


@dataclass(frozen=True)
class _EmailGroup:
    box: SavedMailbox
    message_id: str
    asks: list[_Row]


def _validate_rows(rows: list[_Row], *, owner_user_id: str, key: bytes) -> list[_ValidatedRow]:
    """Validate sealed source ownership and mailbox binding before limits, totals, or offers."""
    valid: list[_ValidatedRow] = []
    for item in rows:
        try:
            found = open_source_id(item.source, key=key, owner_user_id=owner_user_id)
        except ValueError:
            continue
        if found.account != item.box.mailbox_id:
            continue
        valid.append(_ValidatedRow(item, found.message_id))
    return valid


def _ambiguous_cross_account_ids(
    groups: tuple[list[_ValidatedRow], ...], boxes: list[SavedMailbox]
) -> set[str]:
    """Detect any raw message_id appearing across multiple distinct mailboxes/slots."""
    seen: dict[str, set[tuple[str, str]]] = {}
    for rows in groups:
        for entry in rows:
            acct = (entry.row.box.mailbox_id, entry.row.box.slot)
            seen.setdefault(entry.message_id, set()).add(acct)
    for box in boxes:
        if not box.picture or getattr(box, "refresh_failed", False):
            continue
        acct = (box.mailbox_id, box.slot)
        for item in box.new or ():
            mid = str(item.get("message_id") or "").strip()
            if mid:
                seen.setdefault(mid, set()).add(acct)
    return {mid for mid, accts in seen.items() if len(accts) > 1}


def _group_by_email(rows: list[_ValidatedRow]) -> list[_EmailGroup]:
    """Group validated asks by unique email within its mailbox, keeping every distinct ask."""
    grouped: dict[tuple[str, str, str], _EmailGroup] = {}
    order: list[tuple[str, str, str]] = []
    for entry in rows:
        email_key = (entry.row.box.connection, entry.row.box.mailbox_id, entry.message_id)
        if email_key not in grouped:
            grouped[email_key] = _EmailGroup(entry.row.box, entry.message_id, [])
            order.append(email_key)
        grouped[email_key].asks.append(entry.row)
    return [grouped[email_key] for email_key in order]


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
    active_boxes = {
        box.connection: box
        for box in boxes
        if box.picture and not getattr(box, "refresh_failed", False)
    }
    raw_needs, raw_waiting, raw_news = _rows(
        active_boxes,
        choices or OwnerChoices(hidden=[], followed=[], tracked=[], followups=[]),
        now,
    )
    # Validate sealed source + mailbox ownership BEFORE totals, limits, numbering, or offers.
    valid_needs = _validate_rows(raw_needs, owner_user_id=owner_user_id, key=key)
    valid_waiting = _validate_rows(raw_waiting, owner_user_id=owner_user_id, key=key)
    valid_news = _validate_rows(raw_news, owner_user_id=owner_user_id, key=key)
    ambiguous = _ambiguous_cross_account_ids((valid_needs, valid_waiting, valid_news), boxes)
    if ambiguous:
        valid_needs = [entry for entry in valid_needs if entry.message_id not in ambiguous]
        valid_waiting = [entry for entry in valid_waiting if entry.message_id not in ambiguous]
        valid_news = [entry for entry in valid_news if entry.message_id not in ambiguous]

    all_needs_emails = _group_by_email(valid_needs)
    owed = len(all_needs_emails)
    if since:
        valid_needs = [entry for entry in valid_needs if entry.row.on >= since]
        valid_waiting = [entry for entry in valid_waiting if entry.row.on >= since]
        valid_news = [entry for entry in valid_news if entry.row.on >= since]

    needs_emails = _group_by_email(valid_needs)
    waiting_emails = _group_by_email(valid_waiting)
    news_emails = _group_by_email(valid_news)

    notes, complete = _notes(boxes, choices, now)
    if ambiguous:
        complete = False
        notes.append(
            "Some emails had matching IDs across mailboxes and were left unnumbered. "
            "Open [Mail](/one/gmail) to review them."
        )
    other = owed - len(needs_emails)
    others = (
        f"{_count(other, 'other thing still needs', 'other things still need')} you"
        " in [Mail](/one/gmail)."
    )
    when = f"since {_day_label(since, today)}" if since and since != today else "from today"
    if not active_boxes and any(getattr(box, "refresh_failed", False) for box in boxes):
        lead = "I couldn't finish checking your mail just now."
    elif needs_emails:
        lead = f"{_count(len(needs_emails), 'thing needs', 'things need')} you."
    elif owed:
        # One sentence, so the brief never says nothing needs the owner and then that something does.
        so_far = "" if complete else " so far"
        lead = f"Nothing {when} needs you{so_far}, but {others}"
    elif complete:
        lead = "Nothing in your mail needs you right now."
    elif scope != "followups" and any(box.new for box in active_boxes.values()):
        lead = "Nothing in the mail I've read needs you."
    else:
        lead = "Nothing needs you in the mail checked so far."
    sections = {
        "brief": [
            ("Needs your attention", needs_emails, min(limit or 10, 10)),
            ("Waiting on others", waiting_emails, 3),
            ("Recent updates", news_emails, 3),
        ],
        "needs_you": [("Needs your attention", needs_emails, min(limit or 25, 25))],
        "followups": [
            ("Needs your attention", needs_emails, 25),
            ("Waiting on others", waiting_emails, 25),
        ],
    }[scope]
    parts = [lead]
    numbers: dict[str, int] = {}
    slots: list[str] = []
    for title, groups, most in sections:
        lines: list[str] = []
        shown_groups = groups[:most]
        for group in shown_groups:
            new = group.message_id not in numbers
            number = numbers.setdefault(group.message_id, len(numbers) + 1)
            if new:
                slots.append(group.box.slot)
            # One number for each unique email; retain all distinct asks under that email.
            first_row = group.asks[0]
            rendered = (f"{number}. " if new else "- ") + _line(first_row, number, today)
            prev_person = first_row.person
            for extra_row in group.asks[1:]:
                named = extra_row.person != prev_person
                rendered += f"  \n   {_line(extra_row, number, today, named)}"
                prev_person = extra_row.person
            lines.append(rendered)
        if lines:
            more = len(groups) - len(shown_groups)
            if more:
                lines.append(f"\n{more} more in [Mail](/one/gmail).")
            parts.append("\n".join([f"**{title}**", *lines]))
    if scope != "followups" and (
        fresh := _new_lines(list(active_boxes.values()), numbers, slots, now, exclude=ambiguous)
    ):
        parts.append("\n".join(["**New, not read yet**", *fresh]))
    if other and needs_emails:
        parts.append(others)
    if notes:
        parts.append(" ".join(notes))
    return SavedAnswer("\n\n".join(parts), list(numbers), slots, complete)


def _new_lines(
    boxes: list[SavedMailbox],
    numbers: dict[str, int],
    slots: list[str],
    now: datetime,
    *,
    exclude: set[str] = frozenset(),
) -> list[str]:
    """Mail newer than what One has read, numbered after the rest. Only who and what about."""
    came = [
        (row, box)
        for box in boxes
        if box.picture and not getattr(box, "refresh_failed", False)
        for row in box.new or ()
    ]
    came.sort(key=lambda found: str(found[0].get("received_at") or ""), reverse=True)
    lines = []
    for row, box in came:
        mid = str(row.get("message_id") or "").strip()
        if not mid or mid in numbers or mid in exclude:
            continue
        number = numbers[mid] = len(numbers) + 1
        slots.append(box.slot)
        lines.append(f"{number}. {email_line(row, number, now.tzinfo, here=True)}")
    if any(box.more_new for box in boxes):
        lines.append("\nMore new mail is in your [Inbox](/one/gmail?workspace=inbox).")
    return lines


def day_mail(
    boxes: list[SavedMailbox], choices: OwnerChoices | None, now: datetime, limit: int
) -> tuple[list[dict[str, Any]], int]:
    """What the Mail page holds for the owner, as facts for a day brief, and how many need them."""
    active_boxes = {
        box.connection: box
        for box in boxes
        if box.picture and not getattr(box, "refresh_failed", False)
    }
    needs, waiting, _news = _rows(
        active_boxes,
        choices or OwnerChoices(hidden=[], followed=[], tracked=[], followups=[]),
        now,
    )
    # Count unique emails needing the owner so Mail page, Chat brief, and Day brief agree 1:1.
    needing = len({(row.box.connection, row.source) for row in needs})
    # A third of the room is for what the owner is waiting on, when there is any.
    room = limit - min(len(waiting), limit // 3)
    found = [("needs the owner", row) for row in needs[:room]]
    found += [("waiting on them", row) for row in waiting[: limit - len(found)]]
    items = []
    for state, row in found:
        facts = {
            "subject": _mail_text(row.title, 120),
            "from": _display_name(row.person),
            "why": _mail_text(row.detail, 200),
            "due": row.due.isoformat() if row.due else "",
            "arrived": row.on.isoformat() if row.on != date.min else "",
            "can_draft_reply": row.reply or None,
        }
        items.append({"state": state, **{key: value for key, value in facts.items() if value}})
    return items, needing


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
    return f"{text} [Draft reply](#one-mail-reply-{number})" if row.reply else text
