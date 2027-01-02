"""Everyone the owner asked to invite, kept until each one is settled.

A Calendar review may appear only when every requested guest has a mailbox the
owner's request supports, or the owner removed them. The roster lives in the
owner's encrypted session, bound to one owner, conversation and session, so a
time-only follow-up or a model switch cannot drop anyone.

One says who is invited, removed or part of a new meeting through typed
arguments. Who the owner asked for comes from ``participant_intake``, which reads
the owner's words without seeing those arguments. This module compares the two
with facts (the roster, the owner's connections, the mailboxes the owner typed or
chose) and returns what is missing. It never guesses who is a person and never
writes One's sentence.

A call that leaves someone out is never proof that nobody was named. People the
owner asked for are kept in ``unplaced`` from the first call, before the time is
settled, until One places each one or the owner leaves them out. In the same way,
someone only One passes is never invited: every guest needs the owner's words, or a
selection from a list the owner was shown. An address a tool returned is not consent.

Leaving someone out is reversible. A guest is active, waiting to be settled, or in
``removed_history`` with the owner's request and everything already settled for them, so
"no, keep everyone" puts back the same people and asks nothing twice.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import re
import time
from collections.abc import Collection
from typing import Any, Literal, NamedTuple

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    ValidationError,
    field_validator,
    model_validator,
)

from hushh_mcp.agents.calendar.guest_resolution import guest_question
from hushh_mcp.agents.calendar.offered_times import release
from hushh_mcp.agents.calendar.open_times import BUTTONS_NEXT
from hushh_mcp.agents.calendar.participant_intake import (
    Chosen,
    Participant,
    ParticipantIntake,
    Removed,
    left_unsure,
    nobody_said,
    read_participants,
    typed_addresses,
)
from hushh_mcp.agents.calendar.request_scope import (
    _extract_user_content_text,
    current_user_messages,
    scope_receipt,
)
from hushh_mcp.one_adk.agui_turn_timing import record_semantic_override
from hushh_mcp.one_adk.choice_answer import (
    Offer,
    Open,
    Question,
    Reading,
    choice_buttons,
    owner_answer,
)
from hushh_mcp.one_adk.contacts_tool import (
    ContactPick,
    ContactSelection,
    contact_key,
    hold_contact_guest,
    mailbox_hint,
    offered_contacts,
    open_contact_guests,
)
from hushh_mcp.one_adk.email_draft_recipients import _holds_address, _usable_address
from hushh_mcp.one_adk.people_context import reach, remember_person
from hushh_mcp.one_adk.people_offers import note_people, offer_cards
from hushh_mcp.one_adk.person_history import (
    ADDRESS_REF_PREFIX,
    CONTACTS,
    EARLIER_READ,
    SOURCE_IN_WORDS,
    address_ref,
    contacts_grant,
    opened_rows,
    sealed_rows,
    without_raw_addresses,
)
from hushh_mcp.one_adk.person_lookup import (
    CONNECTIONS,
    THIS_CHAT,
    PersonLookup,
    active_connections,
    connections_only,
    is_same_name,
    lookup_people,
    match_connection,
)
from hushh_mcp.one_adk.private_chat_state import read_private, write_private
from hushh_mcp.services.phonetic_person_matcher import is_definite_name_match
from hushh_mcp.services.spoken_name_resolver import normalize_spoken_name, split_spoken_names

logger = logging.getLogger(__name__)

_ROSTERS = "calendar_guest_rosters"
_LAST_REVIEW = "calendar_last_review_turn"
# The card waiting for each event: (action, event) to its proposal.
_OPEN_REVIEWS = "calendar_open_reviews"
_STATE_INTAKE = "temp:hussh:calendar_participant_intake"
_STATE_EVIDENCE = "temp:hussh:calendar_owner_evidence"
_MAX_PRIOR_MESSAGES = 6
_MAX_ROSTERS = 4
_ROSTER_TTL_SECONDS = 24 * 60 * 60
_MAX_GUESTS = 50
_UNFINISHED = "unfinished"  # Where a list with an open question waits while another is edited.
_MAX_TITLE = 200
_MAX_NAMED = 8  # People named when a list is described to the reading of an answer.
_STATE_PENDING_CARD = "hussh:pending_calendar_proposal"
_NAMED_ADDRESS = re.compile(r"\A(?P<name>[^<>]*)<\s*(?P<address>[^<>\s]+@[^<>\s]+)\s*>\Z")

# "history" is an address from the owner's own past meetings, mail or contacts that the owner took.
Source = Literal["connection", "typed", "contact", "selected", "history"]
Action = Literal["create", "reschedule"]


class Guest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=320)
    email: str = ""
    matched_name: str = ""
    # A chosen Google contact: a grant-bound reference, never the address itself.
    contact_ref: str = ""
    source: Source | None = None
    # The owner's exact wording. Only that wording may be looked up outside connections,
    # so a name One changed later never inherits the permission.
    said: str = ""
    # The owner's words that asked for this guest. Empty means only One named them.
    asked: str = ""
    # The turns in which this guest's choices were put to the owner.
    offered: list[str] = Field(default_factory=list, max_length=4)
    # The last lookup's facts for an open guest, so a later turn can still see them.
    lookup: dict[str, Any] = Field(default_factory=dict)

    @property
    def open(self) -> bool:
        return not (self.email or self.contact_ref)


class Asked(BaseModel):
    """One question already put to the owner. Only a later turn may act on it."""

    model_config = ConfigDict(extra="forbid")
    kind: Literal["remove", "new_meeting", "address", "invite", "mentioned"]
    # Names and opaque references only. One may have passed a mailbox it read somewhere.
    names: list[str]
    invocation_id: str
    # The address in question, sealed the way a suggestion is, for the owner's own yes.
    held: list[dict[str, Any]] = Field(default_factory=list, max_length=1)

    @field_validator("names")
    @classmethod
    def _without_addresses(cls, names: list[str]) -> list[str]:
        hidden: list[str] = without_raw_addresses(names)
        return hidden


class GuestRoster(BaseModel):
    model_config = ConfigDict(extra="forbid")
    owner_id: str
    conversation_id: str
    session_id: str
    action: Action
    # The event being changed, by its own id. Empty for a new meeting.
    target: str = ""
    guests: list[Guest] = Field(default_factory=list, max_length=_MAX_GUESTS)
    # Everyone the owner left out, whole, so taking it back needs no new question.
    removed_history: list[Guest] = Field(default_factory=list, max_length=_MAX_GUESTS)
    # Asked for by the owner, in the owner's words, and not placed by One yet.
    unplaced: list[str] = Field(default_factory=list, max_length=_MAX_GUESTS)
    # The last owner turn the intake read for this list, and how many of its messages.
    read: str = ""
    read_count: int = 0
    # What the owner asked of an existing event's guest list, and what One's calls do to it.
    operation: Literal["add", "replace", "correct", "none"] = "none"
    replaces: bool = False
    # The owner wants someone there and has not said who.
    needs_guest: bool = False
    revision: int = 0
    proposal_id: str = ""
    asked: Asked | None = None
    # The title and time last worked on. A draft only: nothing here was booked.
    draft: dict[str, str] = Field(default_factory=dict)
    expires_at: float

    @model_validator(mode="before")
    @classmethod
    def _read_names_only_history(cls, raw: Any) -> Any:
        """A list saved before removals kept the guest holds names alone."""
        if isinstance(raw, dict) and "removed" in raw:
            raw = dict(raw)
            names = [name for name in raw.pop("removed") or () if name]
            raw.setdefault("removed_history", [{"name": n, "asked": n} for n in names])
        return raw

    @property
    def active(self) -> list[str]:
        """Who the review would invite now."""
        return [guest.name for guest in self.guests if not guest.open]

    @property
    def pending_resolution(self) -> list[str]:
        """Who the owner asked for and who can't be invited yet."""
        return [*(guest.name for guest in self.guests if guest.open), *self.unplaced]

    @property
    def left_out(self) -> list[str]:
        return [guest.name for guest in self.removed_history]

    def leave_out(self, name: str) -> None:
        """Move everyone with this name off the list, keeping what is known about them."""
        gone = [guest for guest in self.guests if _same(guest.name, name)]
        gone += [Guest(name=one, asked=one) for one in self.unplaced if _same(one, name)]
        if not gone:
            return
        self.guests = [guest for guest in self.guests if not _same(guest.name, name)]
        self.unplaced = [one for one in self.unplaced if not _same(one, name)]
        earlier = [guest for guest in self.removed_history if not _same(guest.name, name)]
        self.removed_history = [*earlier, *gone][-_MAX_GUESTS:]

    def put_back(self, name: str) -> bool:
        """Return someone left out, with the owner's request and address they already had."""
        back = next((guest for guest in self.removed_history if _same(guest.name, name)), None)
        if back is None:
            return False
        self.removed_history = [guest for guest in self.removed_history if guest is not back]
        if not any(_same(guest.name, name) for guest in self.guests):
            self.guests = [*self.guests, back]
        self.unplaced = [one for one in self.unplaced if not _same(one, name)]
        return True


def enforced(context: Any) -> bool:
    return bool(context.state.get("temp:one_execution_surface") == "typed_chat")


def _session_id(context: Any) -> str:
    return str(getattr(getattr(context, "session", None), "id", "") or "")


def _entries(get: Any, name: str) -> dict[str, Any]:
    held = read_private(get, name)
    if isinstance(held, dict):  # Saved before entries were kept as a list.
        return held
    if not isinstance(held, list):
        return {}
    return {
        pair[0]: pair[1]
        for pair in held[-_MAX_ROSTERS:]
        if isinstance(pair, (tuple, list))
        and len(pair) == 2
        and isinstance(pair[0], str)
        and isinstance(pair[1], dict)
    }


def _save_entries(context: Any, name: str, entries: dict[str, Any]) -> None:
    """Keep the newest entries, as a list of pairs.

    What side-by-side calls save is joined key by key, so in a dict an entry one call moved
    or removed came back from the other call's copy. A list is replaced whole.
    """
    newest = [[key, value] for key, value in entries.items()][-_MAX_ROSTERS:]
    had = read_private(context.state.get, name) is not None
    write_private(context.state, name, newest if newest or had else None)


def stored_rosters(get: Any) -> dict[str, Any]:
    return _entries(get, _ROSTERS)


def _key(action: str, target: str) -> str:
    return f"{action}:{target}" if target else action


def with_past_addresses(guest: dict[str, Any], change: Any) -> dict[str, Any]:
    """A saved guest whose suggested addresses are sealed for saving, or opened for use."""
    lookup = guest.get("lookup") or {}
    if not lookup.get("past_addresses"):
        return guest
    rows = change(lookup["past_addresses"])
    rest = {key: value for key, value in lookup.items() if key != "past_addresses"}
    return {**guest, "lookup": {**rest, **({"past_addresses": rows} if rows else {})}}


def _each_guest(raw: dict[str, Any], change: Any) -> dict[str, Any]:
    return {
        **raw,
        **{
            key: [with_past_addresses(guest, change) for guest in raw[key]]
            for key in ("guests", "removed_history")
            if raw.get(key)
        },
    }


def _chat(get: Any) -> tuple[str, str]:
    """The owner and conversation a saved suggestion belongs to."""
    return str(get("hussh:user_id") or ""), str(get("hussh:conversation_id") or "")


def _read(get: Any, key: str) -> GuestRoster | None:
    """One saved list, in today's shape, while it is still this owner's and this chat's."""
    raw, chat = stored_rosters(get).get(key), _chat(get)
    if not isinstance(raw, dict):
        return None
    try:
        roster = GuestRoster.model_validate(_each_guest(raw, lambda rows: opened_rows(rows, *chat)))
    except (ValidationError, TypeError, ValueError, KeyError, AttributeError):
        return None
    current = roster.expires_at > time.time() and _key(roster.action, roster.target) == key
    return roster if current and (roster.owner_id, roster.conversation_id) == chat else None


def saved_rosters(get: Any) -> list[GuestRoster]:
    """Every guest list this chat is working on, for what One is told about it."""
    return [roster for key in stored_rosters(get) if (roster := _read(get, key)) is not None]


def _load(context: Any, key: str) -> GuestRoster | None:
    roster = _read(context.state.get, key)
    return roster if roster and roster.session_id == _session_id(context) else None


def load_roster(context: Any, action: str, target: str = "") -> GuestRoster | None:
    """This conversation's roster, or None when it is absent, expired or not this owner's."""
    return _load(context, _key(action, target))


def _store(context: Any, key: str, value: dict[str, Any] | None) -> None:
    kept = {k: v for k, v in stored_rosters(context.state.get).items() if k != key}
    if value is not None:
        kept[key] = value
    _save_entries(context, _ROSTERS, kept)


def _may_be_saved(context: Any, roster: GuestRoster) -> set[str]:
    """The only addresses a saved list may hold.

    The owner typed them, took them for a guest, or already has that person as a connection.
    An address from a past meeting, mail or contacts that nobody took is never one of them.
    """
    kept = set(typed_addresses(_Words(context).owner))
    for guest in (*roster.guests, *roster.removed_history):
        kept |= {guest.email, *(row.get("email") or "" for row in guest.lookup.get("choices", ()))}
    return kept - {""}


def save_roster(context: Any, roster: GuestRoster) -> None:
    roster.expires_at = time.time() + _ROSTER_TTL_SECONDS
    chat = _chat(context.state.get)
    saved = _each_guest(roster.model_dump(mode="json"), lambda rows: sealed_rows(rows, *chat))
    # The last word on what is saved, whichever path put an address there.
    saved = without_raw_addresses(saved, keep=_may_be_saved(context, roster))
    _store(context, _key(roster.action, roster.target), saved)


def _reviewed_by(context: Any, proposal_id: str) -> GuestRoster | None:
    for key in stored_rosters(context.state.get):
        roster = _load(context, key)
        if roster is not None and proposal_id and roster.proposal_id == proposal_id:
            return roster
    return None


def _close(context: Any, roster: GuestRoster) -> None:
    """Forget a finished list, and never read the messages behind it as a new request."""
    if roster.read:
        write_private(context.state, _LAST_REVIEW, roster.read)
    _store(context, _key(roster.action, roster.target), None)


def close_review(context: Any, proposal_id: str, *, timed_out: bool = False) -> None:
    """Forget the guest list whose review is over.

    A review that only timed out was never answered, so the messages behind it may still
    be the request a later edit belongs to. They are read again, and the list is not kept.
    """
    roster = _reviewed_by(context, proposal_id)
    if roster is not None:
        _close(context, roster)
    release(context, proposal_id)
    if timed_out:
        write_private(context.state, _LAST_REVIEW, None)


def just_unfinished(context: Any) -> GuestRoster | None:
    """The guest list the owner's last message was about, when no card was ready for it."""
    words = _Words(context)
    lists = (_load(context, key) for key in stored_rosters(context.state.get))
    return next((one for one in lists if one is not None and words.follows(one.read)), None)


def drop_unfinished(context: Any, roster: GuestRoster) -> None:
    """Forget the list the owner was just being asked about, when they call it off."""
    _close(context, roster)
    from hushh_mcp.one_adk.chat_task_state import clear_held_task, get_held_task

    state = getattr(context, "state", None)
    if state is not None:
        existing = get_held_task(state.get)
        if (
            existing is not None
            and existing.connector == "calendar"
            and not existing.pending_prerequisite
        ):
            clear_held_task(state)


def note_review(
    context: Any,
    action: str,
    proposal_id: str,
    target: str = "",
    *,
    account_id: str = "default",
    expires_at: str | None = None,
    display_zone: str = "",
) -> None:
    """Record the review that covers this exact roster, and which event it changes."""
    turn = str(getattr(context, "invocation_id", "") or "")
    write_private(context.state, _LAST_REVIEW, turn)
    key = _key(action, target)
    kept = {k: v for k, v in _open_reviews(context).items() if k != key}
    kept[key] = {
        "conversation_id": str(context.state.get("hussh:conversation_id") or ""),
        "proposal_id": proposal_id,
        "account_id": account_id,
        "turn": turn,
        "prepared_at": time.time(),
        **({"expires_at": expires_at, "display_zone": display_zone} if expires_at else {}),
    }
    _save_entries(context, _OPEN_REVIEWS, kept)
    roster = load_roster(context, action, target)
    if roster is not None:
        roster.proposal_id = proposal_id
        roster.revision += 1
        save_roster(context, roster)
        from hushh_mcp.one_adk.chat_task_state import sync_calendar_held_task

        sync_calendar_held_task(context, roster)


def _open_reviews(context: Any) -> dict[str, dict[str, Any]]:
    conversation = str(context.state.get("hussh:conversation_id") or "")
    return {
        key: review
        for key, review in _entries(context.state.get, _OPEN_REVIEWS).items()
        if isinstance(review, dict) and review.get("conversation_id") == conversation
    }


def open_review(context: Any, action: str, target: str = "") -> dict[str, Any] | None:
    """The last card prepared for this exact event, or for the newest meeting."""
    return _open_reviews(context).get(_key(action, target))


def open_review_by_id(context: Any, proposal_id: str) -> dict[str, Any] | None:
    held = _open_reviews(context).values()
    return next((review for review in held if review["proposal_id"] == proposal_id), None)


def reviews_of_others(context: Any, action: str, target: str) -> set[str]:
    """The cards that are surely about something else than this new meeting or this event."""
    if action != "create" and not target:
        return set()
    about = (
        {"create"} if action == "create" else {_key(a, target) for a in ("reschedule", "cancel")}
    )
    return {v["proposal_id"] for k, v in _open_reviews(context).items() if k not in about}


def forget_open_review(context: Any, proposal_id: str) -> None:
    kept = {k: v for k, v in _open_reviews(context).items() if v["proposal_id"] != proposal_id}
    _save_entries(context, _OPEN_REVIEWS, kept)
    release(context, proposal_id)


def _retarget(context: Any, roster: GuestRoster, target: str) -> None:
    """Keep a new meeting's list and its card under another name."""
    old, new = _key("create", roster.target), _key("create", target)
    held = stored_rosters(context.state.get).get(old)
    _store(context, old, None)
    _store(context, new, {**held, "target": target} if isinstance(held, dict) else None)
    kept = _open_reviews(context)
    if (review := kept.pop(old, None)) is not None:
        kept[new] = review
    _save_entries(context, _OPEN_REVIEWS, kept)


def set_meeting_aside(context: Any) -> None:
    """Before another new meeting starts, keep the prepared one and its card beside it."""
    roster = load_roster(context, "create")
    review = open_review(context, "create")
    if roster and review and roster.guests and roster.proposal_id == review["proposal_id"]:
        _retarget(context, roster, roster.proposal_id)


def _new_meetings(context: Any) -> list[GuestRoster]:
    """The guest lists of the new meetings this chat is preparing, the newest one first."""
    lists = (_load(context, key) for key in stored_rosters(context.state.get))
    return sorted((one for one in lists if one and one.action == "create"), key=lambda r: r.target)


def _has(roster: GuestRoster, said: str) -> Guest | None:
    """The guest on this list whom these words name, by name or by an address they may have."""
    both = _NAMED_ADDRESS.match(said)
    address = (both["address"] if both else said).casefold()
    if "@" not in address:
        return next((guest for guest in roster.guests if _covers(said, [guest.name])), None)
    for guest in roster.guests:
        offers = _offers(guest.lookup) if guest.open else []
        known = (guest.email, *(str(row.get("email") or "") for row in offers))
        if address in {one.casefold() for one in known}:
            return guest
    return None


async def is_waiting_meeting(context: Any, people: list[str]) -> bool:
    """Whether a call marked as a new meeting is for one whose card already waits.

    "Make the Jhumma one 6:30" changes that card. Unless the owner asks for one more meeting,
    exactly the people of an earlier card mean that card.
    """
    turn = str(getattr(context, "invocation_id", "") or "")
    named = [one for one in people if one.strip()]
    if not named or not enforced(context):
        return False
    for roster in _new_meetings(context):
        review = open_review_by_id(context, roster.proposal_id) if roster.proposal_id else None
        found = [_has(roster, said) for said in named]
        everyone = {id(one) for one in found} == {id(guest) for guest in roster.guests}
        if review and review["turn"] != turn and all(found) and everyone:
            return not (await owner_answer(context)).separate
    return False


def return_to_meeting(context: Any, people: list[str], shown: str, title: str = "") -> None:
    """With several new meetings waiting, work on the one this call is about.

    That is the one its people are on. With nobody named it is the one whose guest the title
    names, or else ``shown``, the card the owner is looking at.
    """
    waiting = _new_meetings(context)
    if not any(one.target for one in waiting):
        return
    named = [one for one in people if one.strip()]
    if named:
        about = [one for one in waiting if any(_has(one, said) for said in named)]
    else:
        about = [one for one in waiting if any(_mentions(g.name, title) for g in one.guests)]
        if len(about) != 1:
            about = [one for one in waiting if one.proposal_id == shown]
    if len(about) != 1 or not about[0].target:
        return
    set_meeting_aside(context)
    unfinished = load_roster(context, "create")
    if unfinished and unfinished.guests and about[0].target != _UNFINISHED:
        _retarget(context, unfinished, _UNFINISHED)  # Its question is still open.
    _retarget(context, about[0], "")


def confirmation_block(context: Any, proposal_id: str) -> dict[str, Any] | None:
    """Refuse to confirm a review whose guest list the owner has since reopened."""
    if not enforced(context):
        return None
    roster = _reviewed_by(context, proposal_id)
    waiting = roster.pending_resolution if roster else []
    if not waiting:
        return None
    return _correction(
        "calendar_review_superseded",
        f"The guest list changed after that review. Not ready yet: {', '.join(waiting)}.",
        "Do not confirm it. Settle everyone who is not ready, then prepare one fresh review.",
    )


def _correction(code: str, message: str, next_step: str, **facts: Any) -> dict[str, Any]:
    return {
        "status": "input_required",
        "reason_code": code,
        "message": message,
        **facts,
        "next_step": f"{next_step} Speak plainly and never show a status, a code or tool words.",
    }


def _same(left: str, right: str) -> bool:
    return bool(left) and normalize_spoken_name(left) == normalize_spoken_name(right)


def _offers(facts: dict[str, Any]) -> list[dict[str, Any]]:
    """Everyone a lookup put forward for a name that did not settle."""
    return [
        row
        for key in ("choices", "directory_matches", "suggestions", "past_addresses")
        for row in facts.get(key) or ()
    ]


def _find(guests: list[Guest], name: str, claimed: Collection[int] = ()) -> Guest | None:
    """The guest this name refers to: the same name, or a fuller form of it."""
    free = [guest for guest in guests if id(guest) not in claimed]
    exact = [g for g in free if _same(name, g.name) or _same(name, g.matched_name)]
    if exact:
        return exact[0]
    fuller = [
        g
        for g in free
        if is_definite_name_match(g.name, name)
        or any(_same(name, str(row.get("name") or "")) for row in _offers(g.lookup))
        or (g.matched_name and is_definite_name_match(name, g.matched_name))
    ]
    return fuller[0] if len(fuller) == 1 else None


def _kept_by_name(guest: Guest | None, name: str) -> bool:
    if guest is None or guest.open:
        return False
    return (
        bool(guest.contact_ref)
        or _same(name, guest.name)
        or is_definite_name_match(name, guest.matched_name)
    )


def _mentions(name: str, text: str) -> bool:
    """Whether the owner's words include this name or one of its words."""
    words = set(normalize_spoken_name(text).split())
    return any(len(word) >= 2 and word in words for word in normalize_spoken_name(name).split())


def _pieces(address: str) -> set[str]:
    words = re.findall(r"[a-z0-9]+", address.casefold())
    runs = [run for word in words for run in re.findall(r"[a-z]+|\d+", word)]
    return {piece for piece in (*words, *runs) if len(piece) >= 4}


def _picked(address: str, name: str, choices: list[dict[str, Any]], text: str) -> bool:
    """Whether the owner's current words single out this one offered mailbox."""
    if typed := typed_addresses(text):
        return address.casefold() in typed  # Another address, even at the same domain, is not it.
    chosen = next((c for c in choices if c.get("email", "").casefold() == address.casefold()), {})
    others = [c for c in choices if c is not chosen]
    said = set(re.findall(r"[a-z0-9]+", text.casefold()))
    ignore = set(normalize_spoken_name(name).split())
    shared = {piece for other in others for piece in _pieces(other.get("email", ""))}
    if (_pieces(address) - shared - ignore) & said:
        return True
    names = {w for c in others for w in normalize_spoken_name(c.get("name", "")).split()}
    own = set(normalize_spoken_name(chosen.get("name", "")).split()) - names - ignore
    return bool(own & set(normalize_spoken_name(text).split()))


class _Words:
    """What the owner typed and what this session's tools returned."""

    def __init__(self, context: Any) -> None:
        self.turn = str(getattr(context, "invocation_id", "") or "")
        self.messages = list(current_user_messages(context))
        self.current = "\n".join(self.messages)
        events = getattr(getattr(context, "session", None), "events", None) or []
        self._prior = [
            (str(getattr(event, "invocation_id", "") or ""), text)
            for event in events
            if getattr(event, "author", None) == "user"
            and getattr(event, "invocation_id", None) != self.turn
            and (text := _extract_user_content_text(getattr(event, "content", None)))
        ]
        self._last_review = str(read_private(context.state.get, _LAST_REVIEW) or "")
        self.owner = "\n".join([*(text for _, text in self._prior), self.current])

    def follows(self, turn: str) -> bool:
        """Whether the current message is the owner's very next one after that turn."""
        return bool(turn) and bool(self._prior) and self._prior[-1][0] == turn

    def _since(self, stops: set[str]) -> list[str]:
        texts: list[str] = []
        for turn, text in reversed(self._prior):
            if turn in stops or len(texts) == _MAX_PRIOR_MESSAGES:
                break
            texts.append(text)
        return texts[::-1]

    def unread(self, roster: GuestRoster | None, already_read: set[str]) -> list[str]:
        """The owner's messages no guest list has taken into account yet, oldest first."""
        if roster is not None and roster.read == self.turn:
            return self.messages[roster.read_count :]
        stops = {*already_read, self._last_review}
        return [*([] if self.turn in stops else self._since(stops)), *self.messages]

    def request(self) -> list[str]:
        """This request's messages since the last review, newest first."""
        return [self.current, *reversed(self._since({self._last_review}))]

    def said(self, name: str) -> bool:
        wanted = normalize_spoken_name(name)
        return bool(wanted) and f" {wanted} " in f" {normalize_spoken_name(self.owner)} "

    def typed_for(self, address: str, names: list[str], fresh: list[str]) -> bool:
        """Whether the owner gave this address for this person.

        An address typed about something else earlier in the chat is not theirs: it must
        be in the words this call answers, or beside the person's name.
        """
        return any(
            address.casefold() in typed_addresses(text)
            and (text in fresh or any(_mentions(name, text) for name in names if name))
            for text in [*fresh, *self.messages, *self.request()]
        )


def _said_as(row_name: str, text: str) -> str:
    """The longest wording the owner used for this connection, or nothing."""
    words = normalize_spoken_name(text).split()
    for size in (3, 2, 1):
        for start in range(len(words) - size + 1):
            phrase = " ".join(words[start : start + size])
            whole = phrase in normalize_spoken_name(row_name).split()
            if (whole or len(phrase) >= 3) and is_definite_name_match(phrase, row_name):
                return phrase
    return ""


def _covers(label: str, names: list[str]) -> bool:
    return any(
        _same(label, name)
        or is_definite_name_match(label, name)
        or is_definite_name_match(name, label)
        for name in names
        if name
    )


def _aliases(guest: Guest) -> list[str]:
    username = " ".join(re.findall(r"[^\W\d_]+", guest.email.split("@")[0]))
    return [guest.name, guest.matched_name, guest.email, username]


def _place(phrases: list[str], guests: list[Guest]) -> tuple[list[str], dict[int, str]]:
    """Match the people asked for to the list: who is missing, and who asked for each guest.

    One guest never stands for two people.
    """
    taken: dict[int, set[str]] = {}
    asked: dict[int, str] = {}
    left: list[str] = []

    def exact(phrase: str) -> bool:
        return any(_same(phrase, alias) for guest in guests for alias in _aliases(guest))

    for phrase in sorted(dict.fromkeys(phrases), key=lambda one: not exact(one)):
        words = set(normalize_spoken_name(phrase).split())
        for guest in guests:
            before = taken.get(id(guest))
            # "Ari" and "Ari Vale" are one person said twice. "Jo" and "Joanna" are two.
            again = before is not None and (words <= before or before <= words)
            if "@" in phrase:
                match = phrase.casefold() == guest.email.casefold()
            else:
                match = _covers(phrase, _aliases(guest))
            if match and (before is None or again):
                taken[id(guest)] = words | (before or set())
                asked.setdefault(id(guest), phrase)
                break
        else:
            left.append(phrase)
    return [phrase for phrase in dict.fromkeys(phrases) if phrase in left], asked


def _unplaced(phrases: list[str], guests: list[Guest]) -> list[str]:
    return _place(phrases, guests)[0]


def _asks_again(
    context: Any, action: Action, target: str, items: list[str], reading: Reading
) -> bool:
    """Whether this call is for the meeting still being settled, with exactly its people.

    One may add new_meeting when it tries again, or when the owner has just answered a
    question about someone on it. Nothing has been prepared for that meeting yet, so it
    does not start over.
    """
    roster = load_roster(context, action, target)
    if roster is None or not roster.guests or roster.proposal_id or roster.unplaced:
        return False
    words = _Words(context)
    answered = words.follows(roster.read) and any(guest.open for guest in roster.guests)
    if not (words.turn and roster.read == words.turn) and (not answered or reading.separate):
        return False

    found: list[Guest | None] = []
    for item in items:
        if "@" in item:
            found.append(_has(roster, item))
        else:
            found.extend(_find(roster.guests, name) for name in split_spoken_names(item))
    return all(found) and {id(one) for one in found} == {id(one) for one in roster.guests}


def _names_the_other_meeting(context: Any, items: list[str]) -> bool:
    """Whether this call is for the second meeting of a message whose first one has its card.

    The reading of that message already says who belongs to which meeting, so One need not
    be told to mark the call.
    """
    ready, kept = load_roster(context, "create"), context.state.get(_STATE_INTAKE)
    turn = str(getattr(context, "invocation_id", "") or "")
    if not (ready and ready.proposal_id and turn and ready.read == turn):
        return False
    if not (items and isinstance(kept, dict)):
        return False
    people = ParticipantIntake.model_validate(kept["intake"]).participants
    spoken = [both["name"] if (both := _NAMED_ADDRESS.match(item)) else item for item in items]
    names = [name for item in spoken for name in split_spoken_names(item)]
    asked = [next((one for one in people if _covers(one.phrase, [name])), None) for name in names]
    on_card = [alias for guest in ready.guests for alias in _aliases(guest)]
    first = {one.meeting for one in people if _covers(one.phrase, on_card)}
    return all(one is not None and one.meeting not in first for one in asked)


def _this_event(people: list[Participant], values: list[str]) -> list[Participant]:
    """The people of the event this call is about, when the owner asked for several."""
    events = {one.meeting for one in people}
    mine = {one.meeting for one in people if _covers(one.phrase, values)} or events
    return [one for one in people if one.meeting in mine]


class _Evidence(BaseModel):
    """What the owner's words settled in this turn, for every call One makes in it."""

    turn: str = ""
    chosen: list[str] = Field(default_factory=list)
    people: list[str] = Field(default_factory=list)
    removed: list[str] = Field(default_factory=list)
    only_owner: bool = False

    @property
    def picks(self) -> str:
        """The owner's quoted picks and names, never the rest of the message."""
        return "\n".join([*self.chosen, *self.people])


def _evidence(context: Any, turn: str) -> _Evidence:
    held = context.state.get(_STATE_EVIDENCE)
    if isinstance(held, dict) and held.get("turn") == turn:
        return _Evidence.model_validate(held)
    return _Evidence(turn=turn)


def _exact_answer(
    context: Any,
    messages: list[str],
    held: list[Guest],
    known: Collection[str] = (),
    *,
    only_time: bool = False,
) -> ParticipantIntake | None:
    """A reply that is only an offered number, one mailbox or a new time needs no reading."""
    if len(messages) != 1:
        return None
    text = messages[0].strip()
    reading = nobody_said()
    offered = {row.get("number") for g in held if g.open for row in _offers(g.lookup)}
    if text.isdecimal() and int(text) in offered:
        reading.chosen.append(Chosen(phrase=text, message_index=0))
        return reading
    # "make it 2" could take choice 2, and "move it to May" could mean May. Those are read.
    names = {word for name in known for word in normalize_spoken_name(name).split()}
    if held and not offered and only_time and not names & set(normalize_spoken_name(text).split()):
        record_semantic_override("guests_not_read_for_new_time")
        return reading
    if _usable_address(text) != text.casefold():
        return None
    if any(guest.open for guest in held):
        return reading  # Someone was waiting for an address, and this is one.
    receipt = scope_receipt(context)
    if not held and receipt and receipt.get("continuation"):
        # The request assessment already found this to be the answer to "Who should join?".
        reading.attendance, reading.operation = "named", "add"
        reading.participants.append(
            Participant(phrase=text, message_index=0, meeting=1, instead_of="")
        )
        return reading
    return None


def _known_names(context: Any, rows: list[dict[str, Any]] | None) -> list[str]:
    """People the owner knows: their connections, and everyone this chat has been about."""
    from hushh_mcp.one_adk.chat_task_state import known_people

    names = [
        *(str(r.get("displayName") or "") for r in rows or ()),
        *known_people(context.state.get),
    ]
    return [name for name in names if name and not _holds_address(name)]


async def _read_request(
    context: Any,
    action: Action,
    messages: list[str],
    held: list[Guest],
    unplaced: list[str],
    known: list[str],
    left_out: list[str],
    only_time: bool,
) -> ParticipantIntake | None:
    """The intake for these messages, read once however many calls this turn makes."""
    if not messages:
        return nobody_said()
    exact = _exact_answer(context, messages, held, known, only_time=only_time)
    if exact is not None:
        return exact
    on_list = [
        *({"name": guest.name, "settled": not guest.open} for guest in held),
        *({"name": name, "settled": False} for name in unplaced),
    ]
    key = hashlib.sha256(json.dumps([action, messages, on_list, left_out]).encode()).hexdigest()
    kept = context.state.get(_STATE_INTAKE)
    if isinstance(kept, dict) and kept.get("key") == key:
        return ParticipantIntake.model_validate(kept["intake"])
    intake = await read_participants(
        context,
        change="create" if action == "create" else "edit",
        messages=messages,
        on_list=on_list,
        known=known,
        left_out=left_out,
    )
    if intake is not None:
        context.state[_STATE_INTAKE] = {"key": key, "intake": intake.model_dump(mode="json")}
    return intake


def _leaves_out(one: Removed, replacing: bool, guests: list[Guest], unplaced: list[str]) -> bool:
    """Whether the owner's quoted words support leaving out everyone this entry names.

    Words that name the person are enough. Words that only point ("both", "the rest")
    may drop people who are still open, and then all of them, never someone settled,
    unless the owner is asking for a different guest list.
    """
    open_names = [*(guest.name for guest in guests if guest.open), *unplaced]
    everyone = [*(guest.name for guest in guests), *unplaced]
    others = [n for n in everyone if not any(_same(n, name) for name in one.names)]
    if all(_mentions(name, one.phrase) for name in one.names):
        words = [set(normalize_spoken_name(name).split()) for name in one.names]
        said = set(normalize_spoken_name(one.phrase).split())
        rivals = [set(normalize_spoken_name(name).split()) & said for name in others]
        # A word two guests share does not say which one of them.
        return not any((mine & said) <= rival for mine in words for rival in rivals)
    if replacing:
        return True
    return {normalize_spoken_name(name) for name in one.names} == {
        normalize_spoken_name(name) for name in open_names
    }


def _put_back(
    intake: ParticipantIntake | None, history: list[Guest], guests: list[Guest]
) -> list[Guest]:
    """The people left out earlier whom the owner's newest words bring back.

    Either the owner takes the removal back, or asks for that same person again by name.
    A name that fits two of them, or fits someone still invited, settles nobody here.
    """
    if intake is None or not history:
        return []
    names = [name for one in intake.restored for name in one.names]
    for one in intake.participants:
        fits = [guest for guest in history if _covers(one.phrase, _aliases(guest))]
        if len(fits) == 1 and not any(_covers(one.phrase, _aliases(guest)) for guest in guests):
            names.append(fits[0].name)
    return [guest for guest in history if any(_same(guest.name, name) for name in names)]


def _chose(name: str, one: _Asked, words: _Words, evidence: _Evidence, reading: Reading) -> bool:
    """Whether the owner, in a later message, took this name for the one they said first.

    A second call in the same turn is One's action, never the owner's answer.
    """
    if not any(turn != words.turn for turn in one.offered):
        return False
    extra = set(normalize_spoken_name(name).split()) - set(normalize_spoken_name(one.label).split())
    if extra & set(normalize_spoken_name(evidence.picks).split()):
        return True
    return any(
        _same(name, str(row.get("name") or "")) and reading.took(_offer_key(one.key, row))
        for row in _offers(one.facts)
    )


class _Asked(NamedTuple):
    """Someone the owner asked for who is not settled, and what was found for them."""

    label: str
    facts: dict[str, Any]
    offered: list[str]
    key: tuple[str, str]  # The guest list and the guest, as ``_offer_key`` takes them.


def _owner_form(
    name: str, waiting: list[_Asked], words: _Words, evidence: _Evidence, reading: Reading
) -> tuple[str, bool]:
    """The owner's own wording for a name One passed, and whether the owner chose One's.

    One may already know a fuller or corrected name. Until the owner takes it, the
    lookup uses what the owner said, so several matches or a near spelling are asked
    about instead of being settled by a retry.
    """
    if any(_same(name, one.label) for one in waiting):
        return name, False
    for one in waiting:
        if is_definite_name_match(one.label, name) or any(
            _same(name, str(row.get("name") or "")) for row in _offers(one.facts)
        ):
            chosen = _chose(name, one, words, evidence, reading)
            return (name, True) if chosen else (one.label, False)
    return name, False


def _choice_key(guest: Guest, row: dict[str, Any]) -> tuple[str, str]:
    # Two contacts can share a hint, so without an address the name and position count too.
    return guest.name, str(row.get("email") or "") or json.dumps(_shown_as(row))


def _shown_as(row: dict[str, Any]) -> list[Any]:
    return [row.get("name"), row.get("mailbox_hint"), row.get("ordinal")]


def _offer_key(guest: tuple[str, str], row: dict[str, Any]) -> tuple[str, ...]:
    """One choice, the same before and after One's own lookup in this turn."""
    address = str(row.get("email") or "").casefold()
    return ("guest", *guest, address or json.dumps(_shown_as(row)))


def _asked_key(key: str, address: str) -> tuple[str, ...]:
    return ("asked", key, address.casefold())


_QUESTIONS: dict[str, Any] = {
    "remove": "leave_out",
    "mentioned": "invite",
    "invite": "invite",
    "new_meeting": "new_meeting",
}


def _guest_offers(key: str, guest: Guest, turn: str) -> list[Offer]:
    """Everyone put forward for one guest who is not settled."""
    return [
        Offer(
            _offer_key((key, guest.name), row),
            guest.name,
            str(row.get("name") or ""),
            turn,
            mailbox=mailbox_hint(row["email"])
            if row.get("email")
            else str(row.get("mailbox_hint") or ""),
            source=SOURCE_IN_WORDS.get(
                CONTACTS if row.get("ordinal") else str(row.get("source") or ""), ""
            ),
            number=int(row.get("number") or row.get("ordinal") or 0),
            address=str(row.get("email") or ""),
        )
        for row in _offers(guest.lookup)
    ]


def _asked_offers(key: str, roster: GuestRoster) -> list[Offer]:
    """The one address the owner was asked about, as something they can take."""
    asked = roster.asked
    if asked is None or asked.kind != "address":
        return []
    return [
        Offer(
            _asked_key(key, row["email"]),
            row["name"],
            row["name"],
            asked.invocation_id,
            mailbox=mailbox_hint(row["email"]),
            source=SOURCE_IN_WORDS[EARLIER_READ],
            address=row["email"],
        )
        for row in opened_rows(asked.held, roster.owner_id, roster.conversation_id)
    ]


def open_choices(context: Any) -> Open:
    """Everyone this chat's guest lists put to the owner, and what is still to settle."""
    if not enforced(context):
        return Open()
    turn = str(getattr(context, "invocation_id", "") or "")
    offers, turns, waiting = list(offered_contacts(context)), [], []
    turns += [one.turn for one in offers]
    question = None
    for roster in saved_rosters(context.state.get):
        key = _key(roster.action, roster.target)
        for guest in roster.guests:
            if not guest.open or not guest.offered:
                continue
            turns += guest.offered
            offers += _guest_offers(key, guest, guest.offered[0])
        if (asked := roster.asked) is not None:
            turns.append(asked.invocation_id)
            if asked.kind == "address":
                offers += _asked_offers(key, roster)
            else:
                question = Question(_QUESTIONS[asked.kind], tuple(asked.names), asked.invocation_id)
        people = [*roster.active, *roster.pending_resolution]
        if people and roster.read != turn:
            waiting.append(_in_words(roster, people))
    if not waiting and context.state.get(_STATE_PENDING_CARD):
        waiting.append("a calendar change waiting for the owner to confirm")
    return Open(tuple(offers), question, "; ".join(waiting), tuple(turns))


def _in_words(roster: GuestRoster, people: list[str]) -> str:
    what = "a new meeting" if roster.action == "create" else "a change to a meeting"
    title = f' called "{roster.draft["title"]}"' if roster.draft.get("title") else ""
    names = ", ".join(without_raw_addresses(people)[:_MAX_NAMED])
    state = "waiting for the owner to confirm" if roster.proposal_id else "not ready yet"
    return f"{what}{title} with {names}, {state}"


def _number(guests: list[Guest], earlier: dict[tuple[str, str], int]) -> None:
    """Number every choice once across all guests, so a reply like "2" means one of them."""
    used = max(earlier.values(), default=0)
    for guest in guests:
        if not guest.open:
            continue
        for key in ("choices", "suggestions", "past_addresses"):
            rows = guest.lookup.get(key) or []
            if key != "choices" and len(rows) < 2:
                continue
            numbered = []
            for row in rows:
                number = earlier.get(_choice_key(guest, row))
                if number is None and int(row.get("ordinal") or 0) > used:
                    used = number = int(row["ordinal"])  # The number it was first shown with.
                if number is None:
                    used = number = used + 1
                numbered.append({**row, "number": number})
            if numbered:
                guest.lookup = {**guest.lookup, key: numbered}


def _resolve(guest: Guest, person: PersonLookup) -> None:
    guest.lookup = person.private()
    if person.status == "matched_unique" and person.address:
        guest.email, guest.matched_name = person.address, person.matched_name
        guest.source = "typed" if person.origin == THIS_CHAT else "connection"
        guest.lookup = {}
    else:
        guest.email, guest.matched_name, guest.source = "", person.matched_name, None
    guest.contact_ref = ""


def _settle(guest: Guest, address: str, source: Source, matched_name: str = "") -> None:
    guest.email, guest.contact_ref, guest.source, guest.lookup = address, "", source, {}
    guest.matched_name = matched_name


def _took_past_address(guest: Guest, key: str, words: _Words, reading: Reading) -> str:
    """The suggested address the owner took for this guest in a later message, or nothing.

    Decided here from the owner's own words, so it is the same whichever address One passes.
    """
    rows = guest.lookup.get("past_addresses") or []
    if not rows or not any(turn != words.turn for turn in guest.offered):
        return ""
    taken = [row["email"] for row in rows if reading.took(_offer_key((key, guest.name), row))]
    if not taken:  # Their words can hold a piece of the mailbox that no hint shows.
        points = "\n".join(reading.points)
        taken = [row["email"] for row in rows if _picked(row["email"], guest.name, rows, points)]
    return taken[0] if len(taken) == 1 else ""


def _took_connections(guest: Guest, key: str, reading: Reading) -> list[dict[str, Any]]:
    """The connections the owner took for this name. A reading holds only earlier choices."""
    return [
        row
        for row in guest.lookup.get("choices") or ()
        if row.get("email") and reading.took(_offer_key((key, guest.name), row))
    ]


def _ask_address(name: str, address: str) -> dict[str, Any]:
    """Ask about an address the owner did not give, without repeating it back to One."""
    hint = mailbox_hint(address)
    who = "a guest" if "@" in name else name
    return _correction(
        "calendar_guest_address_unconfirmed",
        f"The owner has not chosen the address {hint} for {who}.",
        "Ask in one short question whether this is the right address for this person, using "
        "mailbox_hint, then stop. Prepare nothing until the owner answers.",
        guest={"name": who, "mailbox_hint": hint, "address_ref": address_ref(address)},
    )


def _took_asked_address(roster: GuestRoster | None, words: _Words, reading: Reading) -> str:
    """The address One was asked to check with the owner, when their next words take it."""
    asked = roster.asked if roster is not None else None
    if roster is None or asked is None or asked.kind != "address":
        return ""
    if not words.follows(asked.invocation_id):
        return ""
    key = _key(roster.action, roster.target)
    for row in opened_rows(asked.held, roster.owner_id, roster.conversation_id):
        if reading.took(_asked_key(key, row["email"])):
            return f"{row['name']} <{row['email']}>" if row["name"] else str(row["email"])
    return ""


def _named_by_ref(roster: GuestRoster | None, item: str) -> str:
    """The guest an ``address_ref`` stands for. It says whose address, never that it was taken."""
    if ADDRESS_REF_PREFIX not in item:
        return item
    for guest in roster.guests if roster is not None else ():
        for row in guest.lookup.get("past_addresses") or ():
            if address_ref(row["email"]) in item:
                return guest.name
    return ""


def _contact_settled(
    pick: ContactPick, guest: Guest, key: str, words: _Words, reading: Reading
) -> bool:
    """Whether the owner, not One, settled this contact.

    The only match for the exact name the owner said is that person. Several matches or
    a different spelling need the owner's own pick, made after the choices were shown.
    """
    if "@" in pick.searched:
        return pick.searched.casefold() == pick.email.casefold() and words.said(pick.searched)
    mine = next(row for row in pick.options if row["ordinal"] == pick.ordinal)
    if len(pick.options) == 1 and is_same_name(pick.searched, mine["name"]):
        return words.said(pick.searched) or words.said(mine["name"])
    if not any(turn and turn != words.turn for turn in (*guest.offered, pick.shown_in)):
        return False
    shown = {k: v for k, v in mine.items() if k != "email"}
    return (
        reading.took(contact_key(pick.email))
        or reading.took(_offer_key((key, guest.name), shown))
        or _picked(pick.email, pick.searched, list(pick.options), "\n".join(reading.points))
    )


def _taken_suggestions(roster: GuestRoster | None, reading: Reading, turn: str) -> dict[str, str]:
    """An earlier suggestion selected by the owner, never a new tool argument."""
    if not roster or not reading.taken or reading.separate:
        return {}
    key = _key(roster.action, roster.target)
    corrections: dict[str, str] = {}
    for guest in roster.guests:
        if not guest.open or not any(t != turn for t in guest.offered):
            continue
        taken = [
            row["name"]
            for row in guest.lookup.get("suggestions") or ()
            if isinstance(row, dict)
            and row.get("source") == CONNECTIONS
            and isinstance(row.get("name"), str)
            and row["name"]
            and reading.took(_offer_key((key, guest.name), row))
        ]
        if len(taken) == 1:
            corrections[normalize_spoken_name(guest.name)] = taken[0]
    return corrections


async def guest_correction_window(context: Any) -> dict[str, str]:
    """Retain the complete prior window on a guest-only answer."""
    if not enforced(context):
        return {}
    roster = load_roster(context, "create")
    if not roster or not roster.draft.get("start_at") or not roster.draft.get("end_at"):
        return {}
    reading = await owner_answer(context)
    if reading.changes_time or reading.only_time:
        return {}
    if _taken_suggestions(roster, reading, _Words(context).turn):
        return roster.draft
    return {}


class Review(NamedTuple):
    """The mailboxes to invite, or the one thing still to settle before a review."""

    emails: list[str]
    question: dict[str, Any] | None
    # Every chosen Google contact with the grant that allows it, for the proposal's own check.
    contacts: tuple[list[str], tuple[str, ...]] | None = None
    # Whether these guests replace an existing event's list or join it.
    replaces: bool = False
    # People the owner asked for in another, separate event of the same request.
    separate: tuple[str, ...] = ()
    labels: dict[str, str] | None = None


async def review_guests(
    context: Any,
    *,
    user_id: str,
    action: Action,
    target: str = "",
    title: str = "",
    attendees: list[str] | None = None,
    attendee_names: list[str] | None = None,
    removed_guests: list[str] | None = None,
    new_meeting: bool = False,
    contacts: ContactSelection | None = None,
    selected: list[str] | None = None,
    replaces_list: bool = False,
    already_invited: Collection[str] = (),
    capture_only: bool = False,
    draft_time: dict[str, str] | None = None,
) -> Review:
    """Check one call against the owner's request. ``capture_only`` accepts an empty list.

    ``already_invited`` holds an existing event's own guests, whom a call
    may repeat without the owner naming each one again. Unexpected edge failures
    recover cleanly into a state-preserving ``input_required`` response so
    already-settled guests are never lost.
    """
    try:
        return await _review_guests_inner(
            context,
            user_id=user_id,
            action=action,
            target=target,
            title=title,
            attendees=attendees,
            attendee_names=attendee_names,
            removed_guests=removed_guests,
            new_meeting=new_meeting,
            contacts=contacts,
            selected=selected,
            replaces_list=replaces_list,
            already_invited=already_invited,
            capture_only=capture_only,
            draft_time=draft_time,
        )
    except asyncio.CancelledError:
        raise
    except Exception as exc:  # noqa: BLE001 - preserve guest state instead of aborting the turn
        logger.warning("one.calendar.guest_review outcome=recovered error=%s", type(exc).__name__)
        existing = load_roster(context, action, target)
        if existing is not None:
            from hushh_mcp.one_adk.chat_task_state import sync_calendar_held_task

            sync_calendar_held_task(context, existing)
        waiting = list(existing.pending_resolution) if existing is not None else []
        return Review(
            [],
            _correction(
                "calendar_guest_review_recovered",
                "Something interrupted checking the guest list, so your settled guests were kept.",
                "Keep all already-settled guests. Ask one short question for whoever is still "
                "open, or offer to try again.",
                **({"waiting": waiting} if waiting else {}),
            ),
        )


async def _review_guests_inner(  # noqa: C901, PLR0912, PLR0915 - one ordered decision, kept together
    context: Any,
    *,
    user_id: str,
    action: Action,
    target: str = "",
    title: str = "",
    attendees: list[str] | None = None,
    attendee_names: list[str] | None = None,
    removed_guests: list[str] | None = None,
    new_meeting: bool = False,
    contacts: ContactSelection | None = None,
    selected: list[str] | None = None,
    replaces_list: bool = False,
    already_invited: Collection[str] = (),
    capture_only: bool = False,
    draft_time: dict[str, str] | None = None,
) -> Review:
    contact_picks = [
        (mailbox_hint(pick.email) if "@" in pick.searched else pick.searched, pick)
        for pick in (contacts.picks if contacts else ())
    ]
    contact_binding = contacts.binding if contacts else ()
    named: list[tuple[str, str]] = []
    bare: list[str] = []
    names: list[str] = []
    items = [str(raw or "").strip() for raw in [*(attendees or ()), *(attendee_names or ())]]
    # What the owner's message settles of everything put to them earlier. Read once a turn.
    reading = await owner_answer(context)
    roster_key = _key(action, target)
    called = [item for item in items if item]
    if new_meeting and _asks_again(context, action, target, called, reading):
        new_meeting = False
    elif action == "create" and not new_meeting:
        new_meeting = _names_the_other_meeting(context, called)
    waiting_on = None if new_meeting else load_roster(context, action, target)
    if taken := _took_asked_address(waiting_on, _Words(context), reading):
        # Asked about without showing One the address, so the server puts it back in the call.
        whose, _, address = taken.removesuffix(">").rpartition("<")
        said = {address.casefold(), whose.strip().casefold()}
        items = [taken, *(item for item in items if item.casefold() not in said)]
    for raw in items:
        item = _named_by_ref(waiting_on, raw)
        if both := _NAMED_ADDRESS.match(item):
            name = both["name"].strip().strip("\"'") or both["address"]
            named.append((name, both["address"]))
        elif "@" in item:
            bare.append(item)
        elif item:
            names.extend(split_spoken_names(item))
    # Resolve a taken spelling through the same fresh lookup and owner-evidence
    # checks as a supplied name, even if the model repeats the old alias.
    if accepted := _taken_suggestions(waiting_on, reading, _Words(context).turn):
        names = [name for name in names if normalize_spoken_name(name) not in accepted]
        names.extend(accepted.values())
    elsewhere = [*(name for name, _ in named), *(name for name, _ in contact_picks)]
    names = [name for name in names if not any(_same(name, other) for other in elsewhere)]
    given = names or named or bare or contact_picks or selected or removed_guests

    # Every await happens before the roster is read for writing: parallel tool calls
    # in one turn share this state.
    words = _Words(context)
    before = load_roster(context, action, target)
    already_read = {
        old.read for key in stored_rosters(context.state.get) if (old := _load(context, key))
    }
    basis = None if new_meeting else before
    held = basis.guests if basis else []
    history = basis.removed_history if basis else []
    messages = words.unread(basis, already_read)
    rows, (opened, held_binding) = await asyncio.gather(
        active_connections(user_id, fresh=True),
        open_contact_guests(
            context, [guest.contact_ref for guest in [*held, *history] if guest.contact_ref]
        ),
    )
    known = _known_names(context, rows)
    waiting_names = basis.unplaced if basis else []
    left_out = [guest.name for guest in history]
    limited = connections_only(context)
    # Everyone in this call is looked up whatever the reading says, so both start at once.
    # The owner's own limits on where to look come from their words and apply the same.
    sooner = list(dict.fromkeys([*(guest.name for guest in held if guest.open), *names]))
    limits = reach(context, user_id, sooner)
    intake, early = await asyncio.gather(
        _read_request(
            context, action, messages, held, waiting_names, known, left_out, reading.only_time
        ),
        lookup_people(user_id, sooner, rows=rows, **limits),
    )
    searched = {normalize_spoken_name(name) for name in limits["directory_names"]}
    unsure = (
        await left_unsure(
            context,
            intake,
            messages,
            known=known,
            on_list=[*(guest.name for guest in held), *waiting_names, *left_out],
            change="create" if action == "create" else "edit",
        )
        if intake is not None and messages
        else []
    )
    if intake is None and not capture_only:
        return Review(
            [],
            _correction(
                "calendar_request_unread",
                "The people in this request couldn't be checked just now, so nothing was prepared.",
                "Do not call again in this reply. Say in plain words that the meeting couldn't be "
                "prepared just now and offer to try again.",
            ),
        )
    by_address = {
        address.casefold(): row
        for row in rows or ()
        if (address := _usable_address(row.get("email")))
    }
    evidence = _evidence(context, words.turn)
    if intake is not None and messages:
        # Beside something already shown, only the reading of the owner's answer points at it.
        offered = any(turn != words.turn for guest in held for turn in guest.offered)
        chosen = reading.points if offered else [one.phrase for one in intake.chosen]
        evidence = _Evidence(
            turn=words.turn,
            chosen=[*evidence.chosen, *chosen],
            people=[*evidence.people, *(one.phrase for one in intake.participants)],
            removed=[*evidence.removed, *(one.phrase for one in intake.removed)],
            only_owner=intake.attendance == "only_owner",
        )
        context.state[_STATE_EVIDENCE] = evidence.model_dump(mode="json")
    back = _put_back(intake if messages else None, history, held)
    held = [*held, *back]
    call_names = [*names, *elsewhere]
    values = [
        *call_names,
        *bare,
        *(str((by_address.get(a.casefold()) or {}).get("displayName") or "") for a in bare),
        *(value for guest in held for value in (guest.name, guest.matched_name)),
    ]
    people = intake.participants if intake else []
    wanted = [
        one
        for one in _this_event(people, values)
        # Naming an offered choice answers that question. It is not one more guest.
        if one.instead_of
        or (intake is not None and intake.operation == "add")
        or not any(
            _covers(one.phrase, [str(row.get("name") or "")])
            for guest in held
            if guest.open and guest.offered
            for row in _offers(guest.lookup)
        )
    ]
    mine = {one.meeting for one in _this_event(people, values)}
    separate = tuple(one.phrase for one in people if one.meeting not in mine)
    if len(mine) > 1 and not (given or held or capture_only or evidence.only_owner):
        # Two meetings in one message, and this call does not say which. Guessing would put
        # both groups in one invite, so nothing is recorded until One names this one's people.
        groups = [[one.phrase for one in people if one.meeting == n] for n in sorted(mine)]
        listed = "; ".join(", ".join(group) for group in groups)
        return Review(
            [],
            _correction(
                "calendar_meeting_not_named",
                f"The owner asked for more than one meeting: {listed}.",
                "Call again now for one of them, with only its people in attendee_names, exactly "
                "as the owner said each name. Prepare the other one after it.",
                meetings=groups,
            ),
        )

    asked_for = _unplaced(
        [*(basis.unplaced if basis else ()), *(one.phrase for one in wanted)], held
    )
    first = [guest.name for guest in held if guest.open] + [n for n in asked_for if "@" not in n]
    look = reach(context, user_id, [*first, *names])
    may_search = {normalize_spoken_name(name) for name in look.pop("directory_names")}
    if not limited:
        may_search |= {g.said for g in held if g.said and g.said == normalize_spoken_name(g.name)}

    async def looked_up(wanted: list[str], allowed: set[str]) -> dict[str, PersonLookup]:
        """The early answers, and a new lookup for anyone who may now be searched further."""
        ready = {
            key: person
            for person in early
            if (key := normalize_spoken_name(person.name)) not in allowed - searched
        }
        keys = {normalize_spoken_name(name) for name in wanted}
        missing = [name for name in wanted if normalize_spoken_name(name) not in ready]
        found = (
            await lookup_people(user_id, missing, directory_names=allowed, rows=rows, **look)
            if missing
            else []
        )
        return {key: one for key, one in ready.items() if key in keys} | {
            normalize_spoken_name(person.name): person for person in found
        }

    lookups = await looked_up(first, may_search)
    waiting = [
        *(_Asked(g.name, g.lookup, g.offered, (roster_key, g.name)) for g in held if g.open),
        *(
            _Asked(phrase, person.private(), [], (roster_key, phrase))
            for phrase in asked_for
            if (person := lookups.get(normalize_spoken_name(phrase)))
        ),
    ]
    forms = {name: _owner_form(name, waiting, words, evidence, reading) for name in call_names}
    names = list(
        {normalize_spoken_name(forms[name][0]): forms[name][0] for name in reversed(names)}.values()
    )[::-1]
    chosen_names = {normalize_spoken_name(form) for form, chosen in forms.values() if chosen}
    rest = [name for name in names if normalize_spoken_name(name) not in lookups]
    if rest:
        # Taking a suggestion One read out is the owner's own word for that name.
        allowed = may_search | (set() if limited else chosen_names)
        lookups |= await looked_up(rest, allowed)
        # Retry only missing keys in one batch under the same scope. Finish all
        # lookups before reading the roster a parallel call may have updated.
        retry = [
            name
            for name in rest
            if (key := normalize_spoken_name(name))
            and key not in lookups
            and not _kept_by_name(_find(held, name), name)
        ]
        if retry:
            lookups |= await looked_up(retry, allowed)
    note_people(context, user_id, list(lookups.values()))

    roster = load_roster(context, action, target) or GuestRoster(
        owner_id=user_id,
        conversation_id=str(context.state.get("hussh:conversation_id") or ""),
        session_id=_session_id(context),
        action=action,
        target=target,
        expires_at=time.time() + _ROSTER_TTL_SECONDS,
    )
    asked, roster.asked = roster.asked, None
    if new_meeting:
        roster.draft = {}
    # A new time replaces the old one whole, so a start is never kept with another end.
    if draft_time:
        roster.draft = {
            **({"title": roster.draft["title"]} if "title" in roster.draft else {}),
            **draft_time,
        }
    # A title One made up may hold words from a private calendar. Only the owner's is saved.
    if title:
        roster.draft.pop("title", None)
        if words.said(title):
            roster.draft = {**roster.draft, "title": title[:_MAX_TITLE]}

    def just_asked(kind: str, subjects: list[str]) -> bool:
        """Whether this message is the reply right after One asked exactly this."""
        return bool(
            asked is not None
            and asked.kind == kind
            and words.follows(asked.invocation_id)
            and {s.casefold() for s in without_raw_addresses(subjects)}
            <= {s.casefold() for s in asked.names}
        )

    def done(question: dict[str, Any] | None) -> Review:
        roster.unplaced, placed = _place(roster.unplaced, roster.guests)
        for guest in roster.guests:
            guest.asked = guest.asked or placed.get(id(guest), "")
        if (
            before
            or roster.guests
            or roster.unplaced
            or roster.removed_history
            or action == "create"
        ):
            save_roster(context, roster)
            from hushh_mcp.one_adk.chat_task_state import sync_calendar_held_task

            sync_calendar_held_task(context, roster)
        return Review([], question)

    def ask(kind: Any, subjects: list[str], question: dict[str, Any], *, about: str = "") -> Review:
        held = []
        if kind == "address":
            row = {"name": about, "email": subjects[0], "source": EARLIER_READ}
            held = sealed_rows([row], roster.owner_id, roster.conversation_id)
        roster.asked = Asked(kind=kind, names=subjects, invocation_id=words.turn, held=held)
        if steps := choice_buttons(context, _asked_offers(roster_key, roster)):
            question = {
                **question,
                "next_steps": steps,
                "next_step": f"{question['next_step']} {BUTTONS_NEXT}",
            }
        return done(question)

    if new_meeting and (roster.guests or roster.unplaced):
        here = [address.casefold() for address in bare]
        absent = [
            guest
            for guest in roster.guests
            if not any(_same(n, guest.name) or _same(n, guest.matched_name) for n in call_names)
            and guest.email.casefold() not in here
        ]
        still_open = [guest.name for guest in absent if guest.open]
        still_open.extend(name for name in roster.unplaced if not _covers(name, call_names))
        unsaid = [n for n in call_names if not _mentions(n, words.current)]
        another = not unsaid and (separate or reading.separate)
        # An event for the owner alone is never a change to a meeting with guests.
        alone = evidence.only_owner and not call_names
        subjects = still_open or ([] if another else [guest.name for guest in absent])
        if (
            subjects
            and not alone
            and not (
                just_asked("new_meeting", subjects)
                and (reading.separate or reading.answers("new_meeting", "yes"))
            )
        ):
            return ask(
                "new_meeting",
                subjects,
                _correction(
                    "calendar_new_meeting_unconfirmed",
                    f"The earlier meeting still includes {', '.join(subjects)}.",
                    "If this is the same meeting, call again without new_meeting. Otherwise ask "
                    "the owner whether to set the earlier meeting aside, then stop.",
                    waiting=subjects,
                ),
            )
        set_meeting_aside(context)
        roster.guests, roster.removed_history, roster.unplaced = [], [], []
        roster.proposal_id, roster.read, roster.needs_guest = "", "", False

    if not (roster.guests or roster.unplaced or back) and roster.proposal_id:
        roster.removed_history, roster.proposal_id = [], ""  # That review had nobody; start clean.

    if (
        asked is not None
        and asked.kind == "mentioned"
        and just_asked("mentioned", asked.names)
        and reading.answers("invite", "no")
    ):
        # The owner says they were only mentioned. They were never on the list to remove.
        roster.unplaced = [n for n in roster.unplaced if not any(_same(n, a) for a in asked.names)]
    taken_in = roster.read == words.turn and roster.read_count >= len(words.messages)
    draft = bool(roster.guests or roster.unplaced or back)
    if intake is not None and messages and not taken_in:
        # Bringing someone back comes first, so "keep everyone but Bo" still leaves out only Bo.
        for one_back in back:
            roster.put_back(one_back.name)
        replacing = intake.operation == "replace"
        for out in intake.removed:
            if out.names and _leaves_out(out, replacing, roster.guests, roster.unplaced):
                for name in out.names:
                    roster.leave_out(name)
        if intake.attendance == "only_owner":
            for name in [*roster.active, *roster.pending_resolution]:
                roster.leave_out(name)
        for one in wanted:
            before_it = next((g for g in roster.guests if _same(g.name, one.instead_of)), None)
            # Adding someone never takes a person off. A swap needs the owner to name who
            # goes, or that person to be still open.
            if intake.operation in ("correct", "replace") and (
                _mentions(one.instead_of, messages[one.message_index])
                or (before_it is not None and before_it.open)
                or any(_same(name, one.instead_of) for name in roster.unplaced)
            ):
                if not (before_it and _covers(one.phrase, [before_it.name])):
                    roster.leave_out(one.instead_of)
            roster.unplaced.append(one.phrase)
        # Kept as asked for until the owner says otherwise, so no later call drops them.
        roster.unplaced.extend(unsure)
        roster.read, roster.read_count = words.turn, len(words.messages)
        roster.operation = intake.operation
        if intake.attendance != "not_said":
            roster.needs_guest = intake.attendance == "unclear"
    guests = roster.guests
    if action == "reschedule":
        # The owner's words decide what happens to the current guests, never a list One sent.
        # A later edit that says nothing about them keeps what was already being prepared.
        operation = roster.operation if roster.read == words.turn else "none"
        if operation in ("add", "replace"):
            roster.replaces = operation == "replace"
        elif not draft and not roster.unplaced and not (selected or contact_picks):
            done(None)
            return Review([], None)
        if (
            roster.replaces
            and not (guests or roster.unplaced or names or named or bare)
            and not (replaces_list and evidence.only_owner)
        ):
            return done(
                _correction(
                    "calendar_guest_list_needed",
                    "The owner is changing who is on this event.",
                    "Call again with everyone who stays in attendees. If the current guests are "
                    "not known, open the event first.",
                )
            )
    replaces_list = roster.replaces
    if action == "reschedule" and not (given or guests or roster.unplaced):
        done(None)
        return Review([], None, replaces=replaces_list)

    leaving = [one for raw in removed_guests or () for one in split_spoken_names(str(raw or ""))]
    unproven: list[str] = []
    for one in leaving:
        guest = _find(guests, one)
        label = guest.name if guest else one
        kept = guest is not None or any(_covers(name, [one]) for name in roster.unplaced)
        if not kept and (
            _covers(one, roster.left_out) or any(_mentions(one, text) for text in evidence.removed)
        ):
            continue  # The owner's own words already left them out.
        if not (just_asked("remove", [label]) and reading.answers("leave_out", "yes")):
            unproven.append(label)
            continue
        for name in [label, *(n for n in roster.unplaced if _covers(n, [one, label]))]:
            roster.leave_out(name)
        guests = roster.guests
    if unproven and just_asked("remove", unproven) and reading.answers("leave_out", "no"):
        return done(
            _correction(
                "calendar_guest_removal_declined",
                f"The owner is keeping {', '.join(unproven)}.",
                "Call again without leaving anyone out, and settle whoever is still open.",
                waiting=unproven,
            )
        )
    if unproven:
        return ask(
            "remove",
            unproven,
            _correction(
                "calendar_guest_removal_unconfirmed",
                f"The owner has not said to leave out {', '.join(unproven)}.",
                "Ask in one short question whether to leave them out, then stop. Keep every "
                "other detail.",
                waiting=unproven,
            ),
        )

    numbers = {
        _choice_key(guest, row): int(row["number"])
        for guest in guests
        for row in _offers(guest.lookup)
        if row.get("number")
    }
    # A suggested address the owner took is settled here, whatever One passes with the call.
    with_history = [g for g in guests if g.open and g.lookup.get("past_addresses")]
    taken_as: dict[int, str] = {}
    for guest in with_history:
        address = _took_past_address(guest, roster_key, words, reading)
        row = next((r for r in guest.lookup["past_addresses"] if r["email"] == address), None)
        if row is None:
            continue
        # One may pass the name it read beside the address. That is still this guest.
        taken_as[id(guest)] = str(row.get("name") or "")
        if row.get("source") == CONTACTS:
            # Kept by reference under the same grant, like any other chosen contact.
            held_binding = contacts_grant()
            _settle(guest, "", "contact")
            guest.contact_ref = hold_contact_guest(context, address, held_binding)
            opened[guest.contact_ref] = address
        else:
            _settle(guest, address, "history", taken_as[id(guest)])
    for guest in [one for one in guests if one.open]:
        # So is a connection they took from several. "Both" is two guests.
        connected = _took_connections(guest, roster_key, reading)
        copies = [guest, *(guest.model_copy() for _ in connected[1:])]
        for row, one in zip(connected, copies, strict=False):
            _settle(one, row["email"], "connection", str(row.get("name") or ""))
            if one is not guest:
                one.name = one.matched_name or one.name
                guests.append(one)
    claimed: set[int] = set()
    added: set[int] = set()

    def claim(name: str) -> Guest:
        guest = _find(guests, name, claimed) or next(
            # The name shown beside an address and its reference are one guest, passed twice.
            (one for one in guests if _same(name, taken_as.get(id(one), ""))),
            None,
        )
        if guest is None:
            guest = Guest(name=name)
            guests.append(guest)
            added.add(id(guest))
        if normalize_spoken_name(name) in may_search | chosen_names:
            guest.said = normalize_spoken_name(name)
        claimed.add(id(guest))
        return guest

    for name in names:
        guest = claim(name)
        if not _kept_by_name(guest, name):
            norm_key = normalize_spoken_name(name)
            person = lookups.get(norm_key)
            if person is None:
                if rows is not None:
                    person = match_connection(rows, name)
                else:
                    person = lookups.get(normalize_spoken_name(guest.name)) or PersonLookup(
                        name,
                        "search_unavailable_or_timeout",
                        searched=(),
                        unavailable=("connections",),
                    )
            _resolve(guest, person)
            if norm_key in chosen_names or is_definite_name_match(guest.name, name):
                guest.name = name
    for name, pick in contact_picks:
        guest = claim(forms[name][0])
        already = opened.get(guest.contact_ref, "").casefold() == pick.email.casefold()
        if already or _contact_settled(pick, guest, roster_key, words, reading):
            _settle(guest, "", "contact")
            guest.contact_ref = hold_contact_guest(context, pick.email, contact_binding)
            opened[guest.contact_ref] = pick.email
            if "@" in pick.searched:  # Found by the address the owner typed.
                guest.asked = guest.name
                roster.unplaced = [
                    one for one in roster.unplaced if one.casefold() != pick.email.casefold()
                ]
            continue
        guest.email, guest.contact_ref, guest.source, guest.matched_name = "", "", None, ""
        guest.lookup = {
            "status": "ambiguous" if len(pick.options) > 1 else "similar_name_needs_clarification",
            "choices": [{k: v for k, v in row.items() if k != "email"} for row in pick.options],
            "searched": ["google_contacts"],
        }

    picked_from_session = {address.casefold() for address in selected or ()}
    open_before = [guest for guest in guests if guest.open and id(guest) not in claimed]
    for said_name, address in [
        *named,
        *(("", a) for a in bare),
        *(("", a) for a in selected or ()),
    ]:
        name, key = forms[said_name][0] if said_name else "", address.casefold()
        guest = next((g for g in guests if g.email.casefold() == key), None)
        fresh = messages if basis else words.messages
        if guest is not None and guest.source == "selected" and key not in picked_from_session:
            # A mailbox from an event or email is only good with its own live selection.
            # Repeating the address does not turn it into one the owner typed.
            if not words.typed_for(address, [], fresh):
                continue
            guest.source = "typed"
        if guest is not None and (not name or _find([guest], name)):
            claimed.add(id(guest))
            continue
        row = by_address.get(key)
        its_own = any(key == phrase.casefold() for phrase in roster.unplaced)
        bound = key in picked_from_session or its_own or words.typed_for(address, [name], fresh)
        unnamed = [guest for guest in open_before if id(guest) not in claimed]
        if name:
            guest = claim(name)
            if forms[said_name][1]:
                guest.name = name
        elif guest is None:
            guest = next(
                (
                    g
                    for g in guests
                    if g.open
                    and any(c.get("email", "").casefold() == key for c in _offers(g.lookup))
                ),
                None,
            )
            if guest is None and row is None and not its_own and bound and len(unnamed) == 1:
                guest = unnamed[0]  # One person was waiting for an address, and this is it.
            if guest is not None:
                claimed.add(id(guest))
        said_as = guest.name if guest else ""
        if not said_as and row is not None and not bound:
            said_as = _said_as(str(row.get("displayName") or ""), words.owner)
        match = match_connection(rows or [], said_as) if row is not None and said_as else None
        facts = guest.lookup if guest and guest.lookup else match.private() if match else {}
        if guest is not None and not facts:
            person = lookups.get(normalize_spoken_name(guest.name))
            facts = person.private() if person else {}
        if match is not None and match.address and match.address.casefold() == key:
            _settle(guest or claim(match.matched_name), address, "connection", match.matched_name)
            continue
        options = [dict(option) for option in _offers(facts)]
        earlier = guest is not None and any(turn != words.turn for turn in guest.offered)
        by_number = (
            guest is not None
            and earlier
            and any(
                option.get("email", "").casefold() == key
                and reading.took(_offer_key((roster_key, guest.name), option))
                for option in options
            )
        )
        agreed = just_asked("address", [address]) and reading.took(_asked_key(roster_key, address))
        ambiguous = match is not None and match.status == "ambiguous"
        singled_out = _picked(address, said_as, options, evidence.picks) or (
            bound and typed_addresses(words.current) == {key}
        )
        if ambiguous and (by_number or agreed or singled_out):
            shown = next(
                (o["name"] for o in options if o.get("email", "").casefold() == key), said_as
            )
            _settle(guest or claim(said_as), address, "connection", shown)
            continue
        if not ambiguous and (bound or agreed or key in already_invited):
            if guest is None and unnamed and not its_own:
                return done(
                    _correction(
                        "calendar_guest_address_unbound",
                        f"Waiting on {', '.join(g.name for g in unnamed)}, and {address} has no "
                        "name with it.",
                        'Call again with it as "Name <address>" when it belongs to one of them. If '
                        "it is someone else, pass it with every waiting name still in "
                        "attendee_names.",
                        waiting=[g.name for g in unnamed],
                    )
                )
            source: Source = "selected" if key in picked_from_session else "typed"
            guest = guest or claim(address)
            _settle(guest, address, source)
            if agreed or its_own or key in already_invited:
                guest.asked = address
            continue
        if options and (guest is None or not guest.offered):
            # First mention: every choice goes in the one question.
            guest = guest or claim(said_as)
            person = match or lookups.get(normalize_spoken_name(guest.name))
            if person is not None:
                _resolve(guest, person)
                continue
        whose = name or said_as
        return ask("address", [address], _ask_address(whose or address, address), about=whose)

    missing, placed = _place(roster.unplaced, guests)
    nameless = [
        guest
        for guest in guests
        if id(guest) in claimed and "@" in guest.name and not placed.get(id(guest))
    ]
    if len(missing) == 1 and "@" not in missing[0] and len(nameless) == 1:
        # "my manager, dana@x.com": one person, said twice.
        nameless[0].name = nameless[0].asked = missing.pop()
    unrequested: list[str] = []
    for guest in guests:
        guest.asked = guest.asked or placed.get(id(guest), "")
        if not guest.asked and guest.source == "selected" and not evidence.only_owner:
            guest.asked = guest.name  # Taken from a list the owner was shown.
        if not guest.asked and guest.email.casefold() in already_invited:
            guest.asked = guest.email  # Already on the event, so nobody new is invited.
        if not guest.asked:
            unrequested.append(guest.name)
    if unrequested:
        agreed = just_asked("invite", unrequested) and reading.answers("invite", "yes")
        for guest in guests:
            guest.asked = guest.asked or (guest.name if agreed else "")
        guests[:] = [guest for guest in guests if guest.asked]
        if not agreed and not missing:
            return ask(
                "invite",
                unrequested,
                _correction(
                    "calendar_guests_not_requested",
                    f"The owner did not ask for {', '.join(unrequested)}.",
                    "Call again now without them. Only if the owner may have meant them, ask in "
                    "one short question whether to invite them, then stop.",
                    not_requested=unrequested,
                ),
            )

    # Someone the owner left out and then asked for again is on the list again.
    roster.removed_history = [
        gone for gone in roster.removed_history if not any(_same(gone.name, g.name) for g in guests)
    ]
    omitted = [guest for guest in guests if id(guest) not in claimed]
    if omitted and (added or (replaces_list and given)):
        return done(
            _correction(
                "calendar_guests_omitted",
                f"This meeting also includes {', '.join(guest.name for guest in omitted)}.",
                "Call again now with everyone in attendee_names. Use removed_guests only for "
                "someone the owner said to leave out, and new_meeting=true only for a separate "
                "meeting.",
                waiting=[guest.name for guest in omitted],
            )
        )
    reselect = [
        mailbox_hint(g.name) if "@" in g.name else g.name
        for g in guests
        if (g.contact_ref and g.contact_ref not in opened)
        or (g.source == "selected" and id(g) not in claimed)
    ]
    if reselect:
        return done(
            _correction(
                "calendar_guest_reselect",
                f"Select {', '.join(reselect)} again before a new review.",
                "Pass the same contact, event or mail selection with this call. If that list is no "
                "longer available, show it again. Keep them on the guest list.",
                waiting=reselect,
            )
        )

    for guest in guests:
        if guest.open and id(guest) not in claimed:
            person = lookups.get(normalize_spoken_name(guest.name))
            from_contacts = any(row.get("ordinal") for row in guest.lookup.get("choices") or ())
            if person is not None and not (from_contacts and person.status == "not_found"):
                _resolve(guest, person)
        elif guest.source == "connection" and guest.email.casefold() not in by_address:
            # The connection ended, or connections can't be read: ask, never assume.
            _resolve(
                guest,
                PersonLookup(
                    guest.name,
                    "search_unavailable_or_timeout",
                    searched=(),
                    unavailable=("connections",),
                )
                if rows is None
                else match_connection(rows, guest.matched_name or guest.name),
            )

    if missing and all(name in unsure for name in missing):
        return ask(
            "mentioned",
            missing,
            _correction(
                "calendar_guest_mentioned",
                f"The owner's request names {', '.join(missing)}, who would not be invited.",
                "If the owner wants them there, call again now with everyone in attendee_names. "
                "If they may only be what the event is about, ask in one short question whether "
                "they should join, then stop.",
                unlisted_names=missing,
            ),
        )
    if missing:
        return done(
            _correction(
                "calendar_guests_not_invited",
                f"The owner also asked for {', '.join(missing)}.",
                "Call again now with every person in attendee_names, exactly as the owner said "
                'each name, or as "Name <address>" when the owner gave the address. Use '
                "removed_guests only for someone the owner said to leave out.",
                unlisted_names=missing,
                **({"not_requested": unrequested} if unrequested else {}),
            )
        )
    if capture_only:
        return done(None)
    if roster.needs_guest and not guests:
        return done(
            _correction(
                "calendar_guest_unclear",
                "The owner wants someone there and has not said who.",
                "Ask in one short question who should join, then stop.",
            )
        )
    said_title = f" {normalize_spoken_name(title)} "
    gone = [
        name
        for name in dict.fromkeys(roster.left_out)
        if f" {normalize_spoken_name(name)} " in said_title
        and not any(_covers(name, _aliases(guest)) for guest in guests)
    ]
    if gone and said_title.strip() not in normalize_spoken_name(words.owner):
        return done(
            _correction(
                "calendar_title_names_removed_guest",
                f"The title still names {', '.join(gone)}, who the owner left out.",
                "Call again now with a title that does not name them.",
            )
        )

    # A held reference lives for minutes, so each use renews it under the same grant.
    binding = contact_binding or held_binding
    for guest in guests:
        if guest.contact_ref:
            address = opened[guest.contact_ref]
            guest.contact_ref = hold_contact_guest(context, address, binding)
            opened[guest.contact_ref] = address
    _number(guests, numbers)
    for guest in guests:
        if guest.email and guest.source in ("connection", "typed", "history"):
            remember_person(
                context,
                user_id,
                guest.name,
                guest.email,
                guest.matched_name,
                connection=guest.source == "connection",
                person_ref=str(
                    (by_address.get(guest.email.casefold()) or {}).get("publicPersonRef") or ""
                ),
            )
    for guest in guests:
        if guest.open and _offers(guest.lookup) and words.turn not in guest.offered:
            guest.offered = [*guest.offered, words.turn][-4:]
    steps = choice_buttons(
        context,
        [one for g in guests if g.open for one in _guest_offers(roster_key, g, words.turn)],
    )
    question = guest_question(
        [
            _open_person(guest)
            if guest.open
            else PersonLookup(
                guest.name,
                "matched_unique",
                matched_name=guest.matched_name or guest.name,
                address=guest.email or guest.contact_ref,
            )
            for guest in guests
        ],
        steps,
    )
    done(None)
    if question is not None:
        return Review([], await offer_cards(context, user_id, question, resume=True))
    mailboxes = [email for g in guests if (email := opened.get(g.contact_ref))]
    emails = [g.email for g in guests if g.email and g.email.casefold() not in picked_from_session]
    labels = connection_labels(guests, by_address)
    return Review(
        list(dict.fromkeys(emails)),
        None,
        (list(dict.fromkeys(mailboxes)), binding) if mailboxes else None,
        replaces_list,
        separate,
        labels or None,
    )


def connection_labels(guests: list[Guest], by_address: dict[str, dict[str, Any]]) -> dict[str, str]:
    """Only labels a fresh, approved connection row agrees with."""
    from hushh_mcp.agents.calendar.open_times import plain_name

    return {
        guest.email.casefold(): label
        for guest in guests
        if guest.source == "connection"
        and (row := by_address.get(guest.email.casefold()))
        and (label := plain_name(str(row.get("displayName") or "")))
        and _same(label, guest.matched_name)
    }


def _open_person(guest: Guest) -> PersonLookup:
    facts = guest.lookup
    return PersonLookup(
        guest.name,
        facts.get("status", "not_found"),
        matched_name=facts.get("matched_name", ""),
        choices=tuple(facts.get("choices", ())),
        omitted_choices=facts.get("omitted_choices", 0),
        directory=tuple(facts.get("directory_matches", ())),
        suggestions=tuple(facts.get("suggestions", ())),
        history=tuple(facts.get("past_addresses", ())),
        searched=tuple(facts.get("searched", ())),
        unavailable=tuple(facts.get("unavailable", ())),
        unchecked=tuple(facts.get("unchecked", ())),
    )


__all__ = [
    "GuestRoster",
    "Review",
    "close_review",
    "confirmation_block",
    "drop_unfinished",
    "enforced",
    "forget_open_review",
    "load_roster",
    "note_review",
    "open_review",
    "open_review_by_id",
    "review_guests",
    "saved_rosters",
    "stored_rosters",
    "with_past_addresses",
]
