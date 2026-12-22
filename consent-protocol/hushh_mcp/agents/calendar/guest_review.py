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
settled, until One places each one or the owner leaves them out.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
import time
from collections.abc import Collection
from typing import Any, Literal, NamedTuple

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from hushh_mcp.agents.calendar import owner_answer
from hushh_mcp.agents.calendar.guest_resolution import guest_question
from hushh_mcp.agents.calendar.participant_intake import (
    Participant,
    ParticipantIntake,
    read_participants,
    typed_addresses,
)
from hushh_mcp.agents.calendar.request_scope import (
    _extract_user_content_text,
    current_user_messages,
)
from hushh_mcp.one_adk.contacts_tool import hold_contact_guest, open_contact_guests
from hushh_mcp.one_adk.email_draft_recipients import _usable_address
from hushh_mcp.one_adk.person_lookup import (
    PersonLookup,
    active_connections,
    connections_only,
    lookup_people,
    match_connection,
    owner_said,
)
from hushh_mcp.one_adk.private_chat_state import read_private, write_private
from hushh_mcp.services.phonetic_person_matcher import is_definite_name_match
from hushh_mcp.services.spoken_name_resolver import normalize_spoken_name, split_spoken_names

_ROSTERS = "calendar_guest_rosters"
_LAST_REVIEW = "calendar_last_review_turn"
_STATE_INTAKE = "temp:hussh:calendar_participant_intake"
_MAX_PRIOR_MESSAGES = 6
_MAX_ROSTERS = 4
_ROSTER_TTL_SECONDS = 24 * 60 * 60
_MAX_GUESTS = 50
_NAMED_ADDRESS = re.compile(r"\A(?P<name>[^<>]*)<\s*(?P<address>[^<>\s]+@[^<>\s]+)\s*>\Z")

Source = Literal["connection", "typed", "contact", "selected"]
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
    kind: Literal["remove", "new_meeting", "address"]
    names: list[str]
    invocation_id: str


class GuestRoster(BaseModel):
    model_config = ConfigDict(extra="forbid")
    owner_id: str
    conversation_id: str
    session_id: str
    action: Action
    # The event being changed, by its own id. Empty for a new meeting.
    target: str = ""
    guests: list[Guest] = Field(default_factory=list, max_length=_MAX_GUESTS)
    removed: list[str] = Field(default_factory=list, max_length=_MAX_GUESTS)
    # Asked for by the owner, in the owner's words, and not placed by One yet.
    unplaced: list[str] = Field(default_factory=list, max_length=_MAX_GUESTS)
    # The last owner turn the intake read for this list, and how many of its messages.
    read: str = ""
    read_count: int = 0
    # What the owner asked of an existing event's guest list, and what One's calls do to it.
    operation: Literal["add", "replace", "none"] = "none"
    replaces: bool = False
    revision: int = 0
    proposal_id: str = ""
    asked: Asked | None = None
    expires_at: float


def enforced(context: Any) -> bool:
    return bool(context.state.get("temp:one_execution_surface") == "typed_chat")


def _session_id(context: Any) -> str:
    return str(getattr(getattr(context, "session", None), "id", "") or "")


def stored_rosters(get: Any) -> dict[str, Any]:
    held = read_private(get, _ROSTERS)
    return held if isinstance(held, dict) else {}


def _key(action: str, target: str) -> str:
    return f"{action}:{target}" if target else action


def _load(context: Any, key: str) -> GuestRoster | None:
    raw = stored_rosters(context.state.get).get(key)
    if not isinstance(raw, dict):
        return None
    try:
        roster = GuestRoster.model_validate(raw)
    except ValidationError:
        return None
    if (
        roster.owner_id != context.state.get("hussh:user_id")
        or roster.conversation_id != str(context.state.get("hussh:conversation_id") or "")
        or roster.session_id != _session_id(context)
        or roster.expires_at <= time.time()
        or _key(roster.action, roster.target) != key
    ):
        return None
    return roster


def load_roster(context: Any, action: str, target: str = "") -> GuestRoster | None:
    """This conversation's roster, or None when it is absent, expired or not this owner's."""
    return _load(context, _key(action, target))


def _store(context: Any, key: str, value: dict[str, Any] | None) -> None:
    kept = {k: v for k, v in stored_rosters(context.state.get).items() if k != key}
    if value is not None:
        kept[key] = value
    write_private(context.state, _ROSTERS, dict(list(kept.items())[-_MAX_ROSTERS:]) or None)


def save_roster(context: Any, roster: GuestRoster) -> None:
    roster.expires_at = time.time() + _ROSTER_TTL_SECONDS
    _store(context, _key(roster.action, roster.target), roster.model_dump(mode="json"))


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


def close_review(context: Any, proposal_id: str) -> None:
    """Forget the guest list whose review was carried out or withdrawn."""
    roster = _reviewed_by(context, proposal_id)
    if roster is not None:
        _close(context, roster)


def drop_unfinished(context: Any) -> bool:
    """Forget the list the owner was just being asked about, when they call it off."""
    words = _Words(context)
    for key in stored_rosters(context.state.get):
        roster = _load(context, key)
        if roster is not None and words.follows(roster.read):
            _close(context, roster)
            return True
    return False


def note_review(context: Any, action: str, proposal_id: str, target: str = "") -> None:
    """Record the review that covers this exact roster."""
    write_private(context.state, _LAST_REVIEW, str(getattr(context, "invocation_id", "") or ""))
    roster = load_roster(context, action, target)
    if roster is not None:
        roster.proposal_id = proposal_id
        roster.revision += 1
        save_roster(context, roster)


def confirmation_block(context: Any, proposal_id: str) -> dict[str, Any] | None:
    """Refuse to confirm a review whose guest list the owner has since reopened."""
    if not enforced(context):
        return None
    roster = _reviewed_by(context, proposal_id)
    waiting = (
        [*(guest.name for guest in roster.guests if guest.open), *roster.unplaced] if roster else []
    )
    if not waiting:
        return None
    return _correction(
        "calendar_review_superseded",
        f"That Calendar review is out of date. Still to settle: {', '.join(waiting)}.",
        "Do not confirm it. Settle everyone still open, then prepare one fresh review.",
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
        for key in ("choices", "directory_matches", "suggestions")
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
    if address.casefold() in typed_addresses(text):
        return True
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
        self._events = getattr(getattr(context, "session", None), "events", None) or []
        self._prior = [
            (str(getattr(event, "invocation_id", "") or ""), text)
            for event in self._events
            if getattr(event, "author", None) == "user"
            and getattr(event, "invocation_id", None) != self.turn
            and (text := _extract_user_content_text(getattr(event, "content", None)))
        ]
        self._last_review = str(read_private(context.state.get, _LAST_REVIEW) or "")
        self.owner = "\n".join([*(text for _, text in self._prior), self.current])
        self._addresses = typed_addresses(self.owner)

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

    def typed(self, address: str) -> bool:
        return address.casefold() in self._addresses

    def shown(self, address: str) -> bool:
        for event in self._events:
            for part in getattr(getattr(event, "content", None), "parts", None) or []:
                response = getattr(part, "function_response", None)
                if response is not None and address.casefold() in typed_addresses(
                    json.dumps(response.response, default=str, ensure_ascii=False)
                ):
                    return True
        return False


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


def _unplaced(phrases: list[str], guests: list[Guest]) -> list[str]:
    """The people asked for who are not on the list. One guest never stands for two of them."""
    taken: dict[int, set[str]] = {}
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
                break
        else:
            left.append(phrase)
    return [phrase for phrase in dict.fromkeys(phrases) if phrase in left]


def _this_event(people: list[Participant], values: list[str]) -> list[Participant]:
    """The people of the event this call is about, when the owner asked for several."""
    events = {one.meeting for one in people}
    mine = {one.meeting for one in people if _covers(one.phrase, values)} or events
    return [one for one in people if one.meeting in mine]


async def _read_request(
    context: Any, action: Action, messages: list[str], on_list: list[str]
) -> ParticipantIntake | None:
    """The intake for these messages, read once however many calls this turn makes."""
    if not messages:
        return ParticipantIntake()
    key = hashlib.sha256(json.dumps([action, messages, on_list]).encode()).hexdigest()
    held = context.state.get(_STATE_INTAKE)
    if isinstance(held, dict) and held.get("key") == key:
        return ParticipantIntake.model_validate(held["intake"])
    intake = await read_participants(
        context,
        change="create" if action == "create" else "edit",
        messages=messages,
        on_list=on_list,
    )
    if intake is not None:
        context.state[_STATE_INTAKE] = {"key": key, "intake": intake.model_dump(mode="json")}
    return intake


def _chose(name: str, label: str, facts: dict[str, Any], offered: list[str], words: _Words) -> bool:
    """Whether the owner, in a later message, took this name for the one they said first.

    A second call in the same turn is One's action, never the owner's answer.
    """
    earlier = [turn for turn in offered if turn != words.turn]
    if not earlier:
        return False
    extra = set(normalize_spoken_name(name).split()) - set(normalize_spoken_name(label).split())
    current = normalize_spoken_name(words.current)
    if any(word in current.split() and f"not {word}" not in current for word in extra):
        return True
    rows = _offers(facts)
    if any(
        _same(name, str(row.get("name") or ""))
        and owner_answer.picks(words.current, int(row.get("number") or 0))
        for row in rows
    ):
        return True
    names = {normalize_spoken_name(str(row.get("name") or "")) for row in rows}
    return (
        len(names) == 1
        and any(words.follows(turn) for turn in earlier)
        and owner_answer.accepts(words.current)
    )


class _Asked(NamedTuple):
    """Someone the owner asked for who is not settled, and what was found for them."""

    label: str
    facts: dict[str, Any]
    offered: list[str]


def _owner_form(name: str, waiting: list[_Asked], words: _Words) -> tuple[str, bool]:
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
            chosen = _chose(name, one.label, one.facts, one.offered, words)
            return (name, True) if chosen else (one.label, False)
    return name, False


def _number(guests: list[Guest], earlier: dict[tuple[str, str], int]) -> None:
    """Number every choice once across all guests, so a reply like "2" means one of them."""
    used = max(earlier.values(), default=0)
    for guest in guests:
        if not guest.open:
            continue
        for key in ("choices", "suggestions"):
            rows = guest.lookup.get(key) or []
            if key == "suggestions" and len(rows) < 2:
                continue
            numbered = []
            for row in rows:
                number = earlier.get((guest.name, str(row.get("email") or row.get("name"))))
                if number is None:
                    used = number = used + 1
                numbered.append({**row, "number": number})
            if numbered:
                guest.lookup = {**guest.lookup, key: numbered}


def _resolve(guest: Guest, person: PersonLookup) -> None:
    guest.lookup = person.public()
    if person.status == "matched_unique" and person.address:
        guest.email, guest.matched_name = person.address, person.matched_name
        guest.source, guest.lookup = "connection", {}
    else:
        guest.email, guest.matched_name, guest.source = "", person.matched_name, None
    guest.contact_ref = ""


def _settle(guest: Guest, address: str, source: Source, matched_name: str = "") -> None:
    guest.email, guest.contact_ref, guest.source, guest.lookup = address, "", source, {}
    guest.matched_name = matched_name


def _ask_address(name: str, address: str) -> dict[str, Any]:
    return _correction(
        "calendar_guest_address_unconfirmed",
        f"The owner has not chosen {address} for {name}.",
        "Ask in one short question whether this is the right address for this person, then "
        "stop. Prepare nothing until the owner answers.",
        guest={"name": name, "email": address},
    )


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


async def review_guests(  # noqa: C901, PLR0912, PLR0915 - one ordered decision, kept together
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
    contact_guests: list[tuple[str, str]] | None = None,
    selected: list[str] | None = None,
    replaces_list: bool = False,
    contact_binding: tuple[str, ...] = (),
    capture_only: bool = False,
) -> Review:
    """Check one call against the owner's request. ``capture_only`` accepts an empty list."""
    named: list[tuple[str, str]] = []
    bare: list[str] = []
    names: list[str] = []
    for raw in [*(attendees or ()), *(attendee_names or ())]:
        item = str(raw or "").strip()
        if bound := _NAMED_ADDRESS.match(item):
            name = bound["name"].strip().strip("\"'") or bound["address"]
            named.append((name, bound["address"]))
        elif "@" in item:
            bare.append(item)
        else:
            names.extend(split_spoken_names(item))
    names = [name for name in names if not any(_same(name, other) for other, _ in named)]
    given = names or named or bare or contact_guests or selected or removed_guests

    # Every await happens before the roster is read for writing: parallel tool calls
    # in one turn share this state.
    words = _Words(context)
    before = load_roster(context, action, target)
    already_read = {
        held.read for key in stored_rosters(context.state.get) if (held := _load(context, key))
    }
    basis = None if new_meeting else before
    held = basis.guests if basis else []
    messages = words.unread(basis, already_read)
    rows, (opened, held_binding), intake = await asyncio.gather(
        active_connections(user_id),
        open_contact_guests(context, [guest.contact_ref for guest in held if guest.contact_ref]),
        _read_request(context, action, messages, [guest.name for guest in held]),
    )
    if intake is None and not capture_only:
        return Review(
            [],
            _correction(
                "calendar_request_unread",
                "The people in this request couldn't be checked just now, so nothing was prepared.",
                "Call again once with the same details. If this repeats, say in plain words that "
                "the meeting couldn't be prepared just now and offer to try again.",
            ),
        )
    by_address = {
        address.casefold(): row
        for row in rows or ()
        if (address := _usable_address(row.get("email")))
    }
    call_names = [*names, *(name for name, _ in named), *(n for n, _ in contact_guests or ())]
    values = [
        *call_names,
        *bare,
        *(str((by_address.get(a.casefold()) or {}).get("displayName") or "") for a in bare),
        *(value for guest in held for value in (guest.name, guest.matched_name)),
    ]
    people = intake.participants if intake else []
    wanted = _this_event(people, values)
    separate = tuple(one.phrase for one in people if one not in wanted)

    asked_for = _unplaced(
        [*(basis.unplaced if basis else ()), *(one.phrase for one in wanted)], held
    )
    first = [guest.name for guest in held if guest.open] + [n for n in asked_for if "@" not in n]
    limited = connections_only(context)
    may_search = {normalize_spoken_name(name) for name in owner_said(context, [*first, *names])}
    if not limited:
        may_search |= {g.said for g in held if g.said and g.said == normalize_spoken_name(g.name)}
    lookups = {
        normalize_spoken_name(person.name): person
        for person in await lookup_people(user_id, first, directory_names=may_search, rows=rows)
    }
    waiting = [
        *(_Asked(g.name, g.lookup, g.offered) for g in held if g.open),
        *(
            _Asked(phrase, person.public(), [])
            for phrase in asked_for
            if (person := lookups.get(normalize_spoken_name(phrase)))
        ),
    ]
    forms = {name: _owner_form(name, waiting, words) for name in call_names}
    names = list(
        {normalize_spoken_name(forms[name][0]): forms[name][0] for name in reversed(names)}.values()
    )[::-1]
    chosen_names = {normalize_spoken_name(form) for form, chosen in forms.values() if chosen}
    rest = [name for name in names if normalize_spoken_name(name) not in lookups]
    if rest:
        found = await lookup_people(
            user_id,
            rest,
            # Taking a suggestion One read out is the owner's own word for that name.
            directory_names=may_search | (set() if limited else chosen_names),
            rows=rows,
        )
        lookups |= {normalize_spoken_name(person.name): person for person in found}

    roster = load_roster(context, action, target) or GuestRoster(
        owner_id=user_id,
        conversation_id=str(context.state.get("hussh:conversation_id") or ""),
        session_id=_session_id(context),
        action=action,
        target=target,
        expires_at=time.time() + _ROSTER_TTL_SECONDS,
    )
    asked, roster.asked = roster.asked, None

    def just_asked(kind: str, subjects: list[str]) -> bool:
        """Whether this message is the reply right after One asked exactly this."""
        return bool(
            asked is not None
            and asked.kind == kind
            and words.follows(asked.invocation_id)
            and {s.casefold() for s in subjects} <= {s.casefold() for s in asked.names}
        )

    def done(question: dict[str, Any] | None) -> Review:
        roster.unplaced = _unplaced(roster.unplaced, roster.guests)
        if before or roster.guests or roster.unplaced or roster.removed or action == "create":
            save_roster(context, roster)
        return Review([], question)

    def ask(kind: Any, subjects: list[str], question: dict[str, Any]) -> Review:
        roster.asked = Asked(kind=kind, names=subjects, invocation_id=words.turn)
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
        another = not unsaid and (separate or owner_answer.starts_another(words.current))
        subjects = still_open or ([] if another else [guest.name for guest in absent])
        if subjects and not owner_answer.sets_aside(
            words.current, just_asked=just_asked("new_meeting", subjects)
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
        roster.guests, roster.removed, roster.unplaced = [], [], []
        roster.proposal_id, roster.read = "", ""

    guests = roster.guests
    if not (guests or roster.unplaced) and roster.proposal_id:
        roster.removed, roster.proposal_id = [], ""  # That review had nobody; start clean.

    taken_in = roster.read == words.turn and roster.read_count >= len(words.messages)
    if intake is not None and messages and not taken_in:
        for one in wanted:
            replaced = _find(guests, one.instead_of) if one.instead_of else None
            if replaced is not None and not _covers(one.phrase, [replaced.name]):
                guests.remove(replaced)
                roster.removed.append(replaced.name)
            roster.unplaced = [
                name
                for name in roster.unplaced
                if not _same(name, one.instead_of) or _same(name, one.phrase)
            ]
            roster.unplaced.append(one.phrase)
        roster.read, roster.read_count = words.turn, len(words.messages)
        roster.operation = intake.operation
    if action == "reschedule":
        # The owner's words decide what happens to the current guests. A later edit that says
        # nothing about them keeps what was already being prepared.
        operation = roster.operation if roster.read == words.turn else "none"
        if operation == "add" or (operation == "none" and guests and not roster.replaces):
            roster.replaces = False
        elif replaces_list:
            roster.replaces = True
    replaces_list = roster.replaces
    if action == "reschedule" and not (given or guests or roster.unplaced):
        done(None)
        return Review([], None, replaces=replaces_list)

    leaving = [one for raw in removed_guests or () for one in split_spoken_names(str(raw or ""))]
    unproven: list[str] = []
    for one in leaving:
        guest = _find(guests, one)
        label = guest.name if guest else one
        others = [f"{g.name} {g.matched_name}" for g in guests if g is not guest] + [
            name for name in roster.unplaced if not _covers(name, [one])
        ]
        consent = False
        for index, text in enumerate(words.request()):
            consent = owner_answer.removes(
                text,
                f"{one} {label} {guest.matched_name if guest else ''}",
                others,
                just_asked=index == 0 and just_asked("remove", [label]),
            )
            if consent or owner_answer.holds(text) or _mentions(one, text):
                break  # The owner's newest words about this win.
        if not consent:
            unproven.append(label)
            continue
        if guest is not None:
            guests.remove(guest)
        roster.removed.append(label)
        roster.unplaced = [name for name in roster.unplaced if not _covers(name, [one, label])]
    if unproven and just_asked("remove", unproven) and owner_answer.holds(words.current):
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
        (guest.name, str(row.get("email") or row.get("name"))): int(row["number"])
        for guest in guests
        for row in _offers(guest.lookup)
        if row.get("number")
    }
    claimed: set[int] = set()
    added: set[int] = set()

    def claim(name: str) -> Guest:
        guest = _find(guests, name, claimed)
        if guest is None:
            guest = Guest(name=name)
            guests.append(guest)
            added.add(id(guest))
            roster.removed = [r for r in roster.removed if not _same(r, name)]
        if normalize_spoken_name(name) in may_search | chosen_names:
            guest.said = normalize_spoken_name(name)
        claimed.add(id(guest))
        return guest

    for name in names:
        guest = claim(name)
        kept = not guest.open and (
            bool(guest.contact_ref)
            or _same(name, guest.name)
            or is_definite_name_match(name, guest.matched_name)
        )
        if not kept:
            _resolve(guest, lookups[normalize_spoken_name(name)])
            if normalize_spoken_name(name) in chosen_names or is_definite_name_match(
                guest.name, name
            ):
                guest.name = name
    for name, address in contact_guests or ():
        guest = claim(forms[name][0])
        _settle(guest, "", "contact")
        guest.contact_ref = hold_contact_guest(context, address, contact_binding)
        opened[guest.contact_ref] = address

    picked_from_session = {address.casefold() for address in selected or ()}
    open_before = [guest for guest in guests if guest.open and id(guest) not in claimed]
    for said_name, address in [
        *named,
        *(("", a) for a in bare),
        *(("", a) for a in selected or ()),
    ]:
        name, key = forms[said_name][0] if said_name else "", address.casefold()
        guest = next((g for g in guests if g.email.casefold() == key), None)
        if guest is not None and (not name or _find([guest], name)):
            claimed.add(id(guest))
            continue
        row = by_address.get(key)
        bound = key in picked_from_session or words.typed(address)
        unnamed = [guest for guest in open_before if id(guest) not in claimed]
        its_own = any(key == phrase.casefold() for phrase in roster.unplaced)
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
        if not said_as and row is not None and not words.typed(address):
            said_as = _said_as(str(row.get("displayName") or ""), words.owner)
        match = match_connection(rows or [], said_as) if row is not None and said_as else None
        facts = guest.lookup if guest and guest.lookup else match.public() if match else {}
        if guest is not None and not facts:
            person = lookups.get(normalize_spoken_name(guest.name))
            facts = person.public() if person else {}
        if match is not None and match.address and match.address.casefold() == key:
            _settle(guest or claim(match.matched_name), address, "connection", match.matched_name)
            continue
        options = [dict(option) for option in _offers(facts)]
        earlier = guest is not None and any(turn != words.turn for turn in guest.offered)
        # "The second one" needs one short list to count in, or the guest's own name.
        lists = sum(1 for g in guests if g.open and _offers(g.lookup))
        in_order = lists < 2 or _mentions(said_as, words.current)
        by_number = earlier and any(
            option.get("email", "").casefold() == key
            and owner_answer.picks(
                words.current,
                int(option.get("number") or 0),
                position=options.index(option) + 1 if in_order and len(options) > 1 else 0,
                last=option is options[-1],
            )
            for option in options
        )
        agreed = just_asked("address", [address]) and owner_answer.accepts(words.current)
        ambiguous = match is not None and match.status == "ambiguous"
        if ambiguous and (by_number or agreed or _picked(address, said_as, options, words.current)):
            shown = next(
                (o["name"] for o in options if o.get("email", "").casefold() == key), said_as
            )
            _settle(guest or claim(said_as), address, "connection", shown)
            continue
        if not ambiguous and (bound or agreed or (words.shown(address) and not options)):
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
            _settle(guest or claim(address), address, source)
            continue
        if options and (guest is None or not guest.offered):
            # First mention: every choice goes in the one question.
            guest = guest or claim(said_as)
            person = match or lookups.get(normalize_spoken_name(guest.name))
            if person is not None:
                _resolve(guest, person)
                continue
        return ask("address", [address], _ask_address(name or said_as or address, address))

    def forget_unasked() -> None:
        """Drop names only One used. The corrected call names everyone again."""
        guests[:] = [
            guest
            for guest in guests
            if id(guest) not in added
            or words.said(guest.name)
            or any(_covers(phrase, _aliases(guest)) for phrase in roster.unplaced)
        ]

    omitted = [guest for guest in guests if id(guest) not in claimed]
    if omitted and (added or (replaces_list and given)):
        forget_unasked()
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
        g.name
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
            if person is not None:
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

    missing = _unplaced(roster.unplaced, guests)
    nameless = [
        guest
        for guest in guests
        if id(guest) in claimed
        and "@" in guest.name
        and not any(phrase.casefold() == guest.email.casefold() for phrase in roster.unplaced)
    ]
    if len(missing) == 1 and "@" not in missing[0] and len(nameless) == 1:
        nameless[0].name = missing.pop()  # "my manager, dana@x.com": one person, said twice.
    if missing:
        forget_unasked()
        return done(
            _correction(
                "calendar_guests_not_invited",
                f"The owner also asked for {', '.join(missing)}.",
                "Call again now with every person in attendee_names, exactly as the owner said "
                'each name, or as "Name <address>" when the owner gave the address. Use '
                "removed_guests only for someone the owner said to leave out.",
                unlisted_names=missing,
            )
        )
    if capture_only:
        return done(None)
    said_title = f" {normalize_spoken_name(title)} "
    gone = [
        name
        for name in dict.fromkeys(roster.removed)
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
        if guest.open and _offers(guest.lookup) and words.turn not in guest.offered:
            guest.offered = [*guest.offered, words.turn][-4:]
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
        ]
    )
    done(None)
    if question is not None:
        return Review([], question)
    contacts = [email for g in guests if (email := opened.get(g.contact_ref))]
    emails = [g.email for g in guests if g.email and g.email.casefold() not in picked_from_session]
    return Review(
        list(dict.fromkeys(emails)),
        None,
        (list(dict.fromkeys(contacts)), binding) if contacts else None,
        replaces_list,
        separate,
    )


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
    "load_roster",
    "note_review",
    "review_guests",
    "stored_rosters",
]
