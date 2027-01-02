"""One list of verified conversations for the owner's Mail and day briefs.

The owner's encrypted device choices can hide a finding or name a follow-up.
They do not grant access, assign work or prove a message still exists.
"""

from __future__ import annotations

from dataclasses import dataclass, field, replace
from datetime import date, datetime, timedelta
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from hushh_mcp.services.email_mail_brief import _display_name, _mail_text
from hushh_mcp.services.mail_brief_reconcile import Target, elapsed, source_of
from hushh_mcp.services.mail_priority import attention_key, card_is_open, level_of, owner_acts
from hushh_mcp.services.mail_repeats import merge_repeats, merge_update_repeats
from hushh_mcp.services.mail_search_answer import email_line
from hushh_mcp.services.mail_source_identity import open_source_id, seal_source_id
from hushh_mcp.services.pod_mail_saved_findings import SavedMailbox

# How much of a quote names a request. The device sends the same length.
QUOTE_KEY = 80
_FOLLOWUPS = "[Follow-ups](/one/gmail?workspace=followups)"
_Source = Field(min_length=1, max_length=2100)

Scope = Literal["brief", "needs_you", "followups", "can_wait", "done_or_stale", "older"]
WINDOW_DAYS = 7
# The most of each kind of choice a device sends.
_MAX_EACH = 200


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
    rows: list[_Row] = field(default_factory=list)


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
    target: Target
    reply: bool = False
    draft: str = ""
    state: str = "needs_owner"
    pressing: bool = False
    additional: tuple[_Row, ...] = ()
    # The sentences it stands for, so a follow-up and its own email are one request.
    asks: frozenset[tuple[str, str, str]] = frozenset()

    @property
    def identity(self) -> tuple[str, str]:
        return self.box.connection, self.target.thread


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
    boxes: dict[str, SavedMailbox],
    choices: OwnerChoices,
    now: datetime,
    usable: set[tuple[str, str]],
) -> list[_Row]:
    """Select ownership, status and priority once, then keep one action per thread.

    Only an email in ``usable`` is listed, so no other one may hide or stand for a request.
    """
    today = now.date()
    hidden = {(item.connection, item.item, item.stamp) for item in choices.hidden}
    followed = {(item.connection, item.source) for item in choices.followed}
    tracked = {(item.connection, item.source, item.quote) for item in choices.tracked}
    settled = {
        (item.connection, item.source, item.quote) for item in choices.tracked if item.settled
    }
    board = [item for item in choices.followups if item.connection in boxes]
    # A follow-up that cannot be opened is not listed, so it gives its request back.
    opens = [
        item
        for item in board
        if (item.connection, item.source) in usable
        and (not item.owed or boxes[item.connection].targets[item.source].assigned)
    ]
    held = {ask for item in opens if item.owed and item.holds for ask in _followup_asks(item)}
    replies = {ask for item in board if item.owed for ask in _followup_asks(item)}
    stood_for = {ask for item in opens for ask in _followup_asks(item)}
    given_back = {(ask[0], ask[1]) for ask in replies - stood_for}
    came: dict[tuple[str, str], date] = {}
    closed: set[tuple[str, str]] = set()
    pressing: set[tuple[str, str]] = set()
    cards: list[tuple[SavedMailbox, dict[str, Any], str]] = []
    for box in boxes.values():
        projected = {
            "attention": merge_repeats(list(box.picture.get("attention") or ())),
            "updates": merge_update_repeats(list(box.picture.get("updates") or ())),
        }
        for section, entries in projected.items():
            for card in entries:
                source = source_of(card)
                target = box.targets.get(source)
                if not target:
                    continue
                ref = (box.connection, source)
                if day := _came(card, now):
                    came[ref] = day
                if (box.connection, str(card.get("id")), source) in hidden:
                    continue
                if card.get("_settled"):
                    closed.add(ref)
                    cards.append((box, card, "settled"))
                    continue
                if section == "updates":
                    cards.append((box, card, "update"))
                    continue
                if not card_is_open(card):
                    closed.add(ref)
                    continue
                asks = _open_asks(box, card)
                if asks and asks <= settled:
                    closed.add(ref)
                    continue
                starred = (card.get("signals") or {}).get("starred") is True
                if starred or level_of(card) in {"urgent", "important"}:
                    pressing.add((box.connection, target.thread))
                # Keep an unrelated request on the same conversation, even
                # when a dated meeting in it is over.
                open_items = [
                    item for item in card.get("obligations") or () if item.get("status") == "open"
                ]
                active = [
                    item
                    for item in open_items
                    if card_is_open({"evidence": card.get("evidence"), "obligations": [item]})
                ]
                current = [item for item in active if not elapsed(item, now)]
                if open_items and not current:
                    closed.add(ref)
                    cards.append((box, card, "expired"))
                    continue
                unchecked = box.picture.get("_unchecked_meetings") or set()
                current = [item for item in current if item.get("id") not in unchecked]
                if open_items and not current:
                    closed.add(ref)
                    continue
                # A card may lead with a copied request or someone else's
                # promise. Only the exact owner-directed source may be offered.
                assigned = [
                    item
                    for item in current
                    if item.get("kind") == "reply"
                    and (candidate := box.targets.get(source_of(item)))
                    and candidate.covers(item)
                    and (box.connection, source_of(item)) in usable
                ]
                if assigned:
                    current = assigned
                if len(current) != len(open_items) or (
                    assigned and (ref not in usable or not target.covers(card))
                ):
                    lead = current[0]
                    source = source_of(lead)
                    if source not in box.targets:
                        continue
                    target = box.targets[source]
                    card = {**card, **lead, "action": {"source_id": source}, "obligations": current}
                    asks = _open_asks(box, card)
                    ref = (box.connection, source)
                if ref in followed and ref not in given_back:
                    continue
                if owner_acts(card):
                    if not target.covers(card):
                        cards.append((box, card, "fyi"))
                        continue
                    if asks & held or (asks and asks <= tracked and not asks & replies):
                        continue
                    due = _day((card.get("due") or {}).get("date"))
                    defer = (
                        card.get("priority")
                        and not starred
                        and level_of(card) in {"low", "routine"}
                        and (due is None or due > today)
                    )
                    cards.append((box, card, "can_wait" if defer else "needs_owner"))
                elif not (asks and asks <= tracked):
                    cards.append((box, card, "waiting"))

    candidates: list[_Row] = []
    for item in opens:
        if (item.connection, item.source) in closed:
            continue
        box = boxes[item.connection]
        candidates.append(
            _Row(
                box,
                item.source,
                item.title,
                item.person,
                "",
                _day(item.due),
                came.get((item.connection, item.source), date.min),
                box.targets[item.source],
                item.owed and box.reconciled,
                state="needs_owner" if item.owed else "waiting",
                asks=frozenset(_followup_asks(item)),
            )
        )
    cards.sort(key=lambda found: attention_key(found[1], today))
    for box, card, state in cards:
        source = source_of(card)
        if (box.connection, source) not in usable:
            continue
        reply = box.reconciled and state in {"needs_owner", "can_wait"}
        action = card.get("action") or {}
        draft = action.get("draft") if reply and action.get("kind") == "draft_reply" else ""
        detail = card.get("line" if state == "update" else "reason")
        person = card.get("person")
        if reply:
            proof = (card.get("evidence") or [{}])[0]
            if proof.get("source_id") == source:
                person = proof.get("from") or person
        if state == "fyi":
            detail = "No request for you was verified."
        if state == "expired":
            detail = "The proposed time has passed."
        candidates.append(
            _Row(
                box,
                source,
                card.get("title"),
                person,
                detail,
                _day((card.get("due") or {}).get("date")),
                _came(card, now) or today,
                box.targets[source],
                reply,
                draft if isinstance(draft, str) else "",
                state,
                asks=frozenset(ask for ask in _open_asks(box, card) if ask[2] not in {"", "None"}),
            )
        )
    priority = ("needs_owner", "can_wait", "waiting", "settled", "expired", "update", "fyi")
    unique: dict[tuple[str, str], _Row] = {}
    extra: dict[tuple[str, str], list[_Row]] = {}
    newest: dict[tuple[tuple[str, str], str], date] = {}
    for row in candidates:
        key = (row.identity, row.state)
        newest[key] = max(row.on, newest.get(key, date.min))
    # An old follow-up never stands for a newer request in its conversation.
    for row in sorted(
        candidates,
        key=lambda row: (priority.index(row.state), row.on < newest[row.identity, row.state]),
    ):
        lead = unique.setdefault(row.identity, row)
        # Distinct requests on the same email keep a single number and reply action.
        others = extra.setdefault(row.identity, [])
        if (
            lead.source == row.source
            and lead.state == row.state
            and not any(
                row.title == one.title or (row.asks and row.asks <= one.asks)
                for one in (lead, *others)
            )
        ):
            others.append(replace(row, reply=False, draft=""))
    return [
        replace(
            row,
            additional=tuple(extra.get(row.identity, ())),
            pressing=row.identity in pressing or (row.due is not None and row.due <= today),
        )
        for row in unique.values()
    ]


def _notes(
    boxes: list[SavedMailbox], choices: OwnerChoices | None, now: datetime
) -> tuple[list[str], bool]:
    """State a terminal coverage result, including missing mailboxes and gaps."""
    notes: list[str] = []
    read = [box for box in boxes if box.picture and not box.refresh_failed]
    late = [
        box.picture.get("last_synced_at") for box in read if not box.current and box.new is None
    ]
    if late:
        moment = datetime.fromtimestamp(min(at or 0 for at in late), now.tzinfo)
        clock = moment.strftime("%I:%M %p").lstrip("0")
        day = "" if moment.date() == now.date() else f" on {_day_label(moment.date(), now.date())}"
        notes.append(
            f"I couldn't check mail that came in after {clock}{day}."
            if all(late)
            else "I couldn't check your newest mail."
        )
    if any(not box.reconciled for box in read) or any(
        not c.get("initial_bootstrap_completed")
        or c.get("unverified")
        or c.get("uncovered_gaps")
        or c.get("may_be_partial")
        or c.get("sync_complete") is False
        for c in (box.picture.get("coverage", {}) for box in read)
    ):
        notes.append("Some conversations could not be verified.")
    for box in boxes:
        name = box.address or "One mailbox"
        if box.needs_reconnect:
            notes.append(f"{name} is not included. Reconnect it in Connections.")
        elif box.checking:
            notes.append(f"{name} is still being checked. Ask me again shortly.")
        elif not box.picture or box.refresh_failed:
            notes.append(f"{name} is not included. Open Mail to check it.")
    if choices is None:
        notes.append("I couldn't check what you already put away, so some of this may be done.")
    elif not has_every_followup(choices):
        notes.append(f"You have more follow-ups than I could check here. See all {_FOLLOWUPS}.")
    return notes, not notes and not any(box.new for box in read)


def window_start(now: datetime) -> date:
    return now.date() - timedelta(days=WINDOW_DAYS - 1)


def _is_current(row: _Row, now: datetime) -> bool:
    """What Chat and the day brief list when the owner names no dates.

    A request that came before the week still belongs here on the day it is due.
    """
    return row.on >= window_start(now) or (
        row.state in {"needs_owner", "waiting"} and row.due == now.date()
    )


def ambiguous_ids(boxes: list[SavedMailbox]) -> set[str]:
    """No bare message ID may bind to two different mailboxes."""
    owners: dict[str, str] = {}
    conflicts: set[str] = set()
    for box in boxes:
        if not box.picture or box.refresh_failed or box.needs_reconnect:
            continue
        ids = {target.message for target in box.targets.values()}
        ids.update(row["message_id"] for row in box.new or () if row.get("message_id"))
        for message_id in ids:
            if owners.setdefault(message_id, box.connection) != box.connection:
                conflicts.add(message_id)
    return conflicts


def _verified_rows(
    boxes: list[SavedMailbox],
    choices: OwnerChoices | None,
    now: datetime,
    owner_user_id: str,
    key: bytes,
) -> list[_Row]:
    """Check every email first. One that cannot be opened must not hide one that can."""
    read = {
        box.connection: box
        for box in boxes
        if box.picture and not box.needs_reconnect and not box.refresh_failed
    }
    ambiguous, usable = ambiguous_ids(boxes), set()
    for box in read.values():
        for source, target in box.targets.items():
            try:
                found = open_source_id(source, key=key, owner_user_id=owner_user_id)
            except ValueError:
                continue
            if (
                found.account == box.mailbox_id
                and found.message_id == target.message
                and target.message not in ambiguous
            ):
                usable.add((box.connection, source))
    return _rows(
        read,
        choices or OwnerChoices(hidden=[], followed=[], tracked=[], followups=[]),
        now,
        usable,
    )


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
    anchor: set[tuple[str, str]] | None = None,
) -> SavedAnswer:
    today = now.date()
    if scope == "followups" and choices is None:
        text = f"I couldn't get your follow-ups just now. They are in {_FOLLOWUPS}."
        return SavedAnswer(text, [], [], False)
    ambiguous = ambiguous_ids(boxes)
    rows = _verified_rows(boxes, choices, now, owner_user_id, key)
    if anchor is not None:
        rows = [row for row in rows if row.identity in anchor]
    notes, complete = _notes(boxes, choices, now)
    if ambiguous:
        complete = False
        notes.append(
            "Some emails matched across mailboxes and were left out. Open [Mail](/one/gmail) to review them."
        )
    start = since or (window_start(now) if scope != "followups" else date.min)
    end = window_start(now) if scope == "older" else today + timedelta(days=1)
    # Dates the owner named are kept as named. The rows of an earlier list were already chosen.
    usual = scope not in {"older", "followups"} and start == window_start(now)
    listed = [
        row
        for row in rows
        if row.on < end
        and not (scope == "can_wait" and row.pressing)
        and (anchor is not None or (_is_current(row, now) if usual else row.on >= start))
    ]
    outside = sum(row.state == "needs_owner" and row.on < start for row in rows) - sum(
        row.state == "needs_owner" and row.on < start for row in listed
    )
    rows = listed
    groups = {
        "needs_owner": "Needs your attention",
        "can_wait": "What can wait",
        "waiting": "Waiting on others",
        "update": "Recent updates",
        "fyi": "For information",
        "expired": "Past requests",
        "settled": "Already handled",
    }
    sections = {
        "can_wait": ["can_wait", "waiting"],
        "done_or_stale": ["settled", "expired"],
        "needs_you": ["needs_owner", "can_wait"],
        "followups": ["needs_owner", "can_wait", "waiting"],
    }.get(scope, ["needs_owner", "can_wait", "waiting", "update", "fyi"])
    room = min(limit or (10 if scope in {"brief", "older"} else 25), 25)
    shown: list[_Row] = []
    parts: list[str] = []
    for state in sections:
        group = [row for row in rows if row.state == state]
        cap = min(room, 3) if scope == "brief" and state != "needs_owner" else room
        block = group[:cap]
        if not block:
            continue
        # CommonMark only recognizes a list starting above one after a
        # blank line. Every section must render the same bound row controls.
        lines = [f"**{groups[state]}**", ""]
        for row in block:
            shown.append(row)
            number = len(shown)
            entry = f"{number}. {_line(row, number, today)}"
            for extra in row.additional:
                entry += "  \n   " + _line(extra, number, today, named=extra.person != row.person)
            lines.append(entry)
        room -= len(block)
        if len(group) > len(block):
            lines.append(f"\n{len(group) - len(block)} more in [Mail](/one/gmail).")
        parts.append("\n".join(lines))
    # The cap on rows is not a cap on the count.
    needing = sum(row.state == "needs_owner" for row in rows)
    visible = sum(row.state == "needs_owner" for row in shown)
    if not any(box.picture and not box.refresh_failed for box in boxes) and any(
        box.refresh_failed for box in boxes
    ):
        lead = "I couldn't finish checking your mail just now."
    elif scope == "done_or_stale":
        lead = "" if shown else "I couldn't verify a completed or expired request in that list."
    elif scope == "can_wait":
        lead = "" if shown else "I couldn't verify anything in that list that can wait."
    elif needing > visible:
        lead = f"Showing {visible} of {needing} emails that need you."
    elif needing:
        lead = f"{_count(needing, 'thing needs', 'things need')} you."
    elif complete and not outside:
        lead = "Nothing in this mail needs you right now."
    else:
        lead = "I found no immediate request in the mail I could verify."
    if lead:
        parts.insert(0, lead)
    if scope == "brief" and room:
        fresh = _new_lines(boxes, shown, now, owner_user_id, key, start, room, ambiguous)
        if fresh:
            parts.append("\n".join(["**New, not read yet**", "", *fresh]))
    if outside and scope == "brief":
        parts.append(
            f"{_count(outside, 'other thing still needs', 'other things still need')} you in [Mail](/one/gmail)."
        )
    if scope in {"brief", "can_wait"} and anchor is None and usual:
        notes.append("Last 7 days. [Check older mail](#one-mail-older)")
    elif scope in {"brief", "older"}:
        notes.insert(
            0, f"{_day_label(start, today)} to {_day_label(end - timedelta(days=1), today)}."
        )
    if notes:
        parts.append(" ".join(notes))
    return SavedAnswer(
        "\n\n".join(parts),
        [row.target.message for row in shown],
        [row.box.slot for row in shown],
        complete,
        shown,
    )


def _new_lines(
    boxes: list[SavedMailbox],
    shown: list[_Row],
    now: datetime,
    owner_user_id: str,
    key: bytes,
    start: date,
    room: int,
    ambiguous: set[str],
) -> list[str]:
    active = [
        box for box in boxes if box.picture and not box.refresh_failed and not box.needs_reconnect
    ]
    came = [(row, box) for box in active for row in box.new or ()]
    came.sort(key=lambda found: str(found[0].get("received_at") or ""), reverse=True)
    seen = {row.identity for row in shown}
    numbered = ambiguous | {row.target.message for row in shown}
    lines = []
    for row, box in came:
        if not row.get("message_id") or row["message_id"] in numbered:
            continue
        thread = row.get("thread_id")
        if not thread or (box.connection, thread) in seen or len(lines) == room:
            continue
        on = _came({"evidence": [{"at": row.get("received_at")}]}, now)
        if not on or on < start:
            continue
        seen.add((box.connection, thread))
        numbered.add(row["message_id"])
        source = seal_source_id(
            key=key,
            owner_user_id=owner_user_id,
            account=box.mailbox_id,
            message_id=row["message_id"],
        )
        shown.append(
            _Row(
                box,
                source,
                "",
                "",
                "",
                None,
                on,
                Target(thread, row["message_id"], False),
                state="new",
            )
        )
        number = len(shown)
        lines.append(f"{number}. {email_line(row, number, now.tzinfo, here=True)}")
    if any(box.more_new for box in active):
        lines.append("\nMore new mail is in your [Inbox](/one/gmail?workspace=inbox).")
    return lines


def day_mail(
    boxes: list[SavedMailbox],
    choices: OwnerChoices | None,
    now: datetime,
    limit: int,
    *,
    owner_user_id: str,
    key: bytes,
) -> tuple[list[dict[str, Any]], int]:
    """The first `limit` rows Chat would list, and how many need the owner in all."""
    rows = _verified_rows(boxes, choices, now, owner_user_id, key)
    found = [
        row for row in rows if row.state in {"needs_owner", "waiting"} and _is_current(row, now)
    ]
    items = []
    for row in found[:limit]:
        facts = {
            "subject": _mail_text(row.title, 120),
            "from": _display_name(row.person),
            "why": _mail_text(row.detail, 200),
            "due": row.due.isoformat() if row.due else "",
            "arrived": row.on.isoformat() if row.on != date.min else "",
            "can_draft_reply": row.reply or None,
        }
        state = "needs the owner" if row.state == "needs_owner" else "waiting on them"
        items.append({"state": state, **{key: value for key, value in facts.items() if value}})
    return items, sum(row.state == "needs_owner" for row in found)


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
