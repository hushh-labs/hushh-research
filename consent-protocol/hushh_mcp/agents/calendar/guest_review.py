"""Everyone the owner asked to invite, kept until each one is settled.

A Calendar review may appear only when every requested guest has a mailbox the
owner's request supports, or the owner removed them. The roster lives in the
owner's encrypted session, bound to one owner, conversation and session, so a
time-only follow-up or a model switch cannot drop anyone.

One stays the only interpreter of the owner's words: it says who is invited,
removed or part of a new meeting through typed arguments. This module checks
those arguments against facts (the roster, the owner's connections, the words
the owner typed) and returns what is missing. It never writes One's sentence.

A call that leaves someone out is never proof that nobody was named. People the
owner's own request names are kept in ``unplaced`` from the first call, before
the time is settled, until One places each one or the owner leaves them out.
"""

from __future__ import annotations

import json
import re
import time
from typing import Any, Literal, NamedTuple
from zoneinfo import available_timezones

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from hushh_mcp.agents.calendar import owner_answer
from hushh_mcp.agents.calendar.guest_resolution import guest_question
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
    # Whether the owner used this name, so it may be looked up outside connections.
    said: bool = False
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
    # Named by the owner and not placed yet. True when it reads as a person, so
    # only the owner may say it is not a guest.
    unplaced: dict[str, bool] = Field(default_factory=dict)
    not_guests: list[str] = Field(default_factory=list, max_length=_MAX_GUESTS)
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


def close_review(context: Any, proposal_id: str) -> None:
    """Forget the guest list whose review was carried out or withdrawn."""
    roster = _reviewed_by(context, proposal_id)
    if roster is not None:
        _store(context, _key(roster.action, roster.target), None)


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
        "next_step": f"{next_step} Never show a status or reason code.",
    }


def _same(left: str, right: str) -> bool:
    return bool(left) and normalize_spoken_name(left) == normalize_spoken_name(right)


def _find(guests: list[Guest], name: str, claimed: set[int]) -> Guest | None:
    """The guest this name refers to: the same name, or a fuller form of it."""
    free = [guest for guest in guests if id(guest) not in claimed]
    exact = [g for g in free if _same(name, g.name) or _same(name, g.matched_name)]
    if exact:
        return exact[0]

    def offered(guest: Guest) -> bool:
        rows = [
            row
            for key in ("choices", "directory_matches", "suggestions")
            for row in guest.lookup.get(key) or ()
        ]
        return any(_same(name, str(row.get("name") or "")) for row in rows)

    fuller = [
        g
        for g in free
        if is_definite_name_match(g.name, name)
        or offered(g)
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


def _picked(address: str, name: str, choices: list[dict[str, str]], text: str) -> bool:
    """Whether the owner's current words single out this one offered mailbox."""
    if address.casefold() in text.casefold():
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
        self.current = "\n".join(current_user_messages(context))
        events = getattr(getattr(context, "session", None), "events", None) or []
        prior = [
            _extract_user_content_text(getattr(event, "content", None))
            for event in events
            if getattr(event, "author", None) == "user"
        ]
        self.owner = "\n".join([*(text for text in prior if text), self.current])
        self._events = events
        self._invocation = getattr(context, "invocation_id", None)
        self._last_review = read_private(context.state.get, _LAST_REVIEW)

    def follows(self, invocation_id: str) -> bool:
        """Whether the current message is the owner's very next one after that turn."""
        return self._owner_turns()[-1:] == [invocation_id]

    def _owner_turns(self) -> list[str]:
        turns = [
            getattr(event, "invocation_id", None)
            for event in self._events
            if getattr(event, "author", None) == "user"
            and _extract_user_content_text(getattr(event, "content", None))
        ]
        return [turn for turn in dict.fromkeys(turns) if turn and turn != self._invocation]

    def request(self) -> list[str]:
        """The current message, and the ones it answers back to the original request.

        "Meet Ari and Bo" can be followed by One asking for a time and the owner
        saying "5 PM". While One's reply in between was a question, the earlier
        message is still the request, up to the last review that was prepared.
        """
        texts = [self.current]
        for turn in reversed(self._owner_turns()[-6:]):
            if turn == self._last_review:
                break
            said, reply = [], []
            for event in self._events:
                if getattr(event, "invocation_id", None) != turn:
                    continue
                content = getattr(event, "content", None)
                if getattr(event, "author", None) == "user":
                    said.append(_extract_user_content_text(content))
                elif content is not None and not getattr(event, "partial", False):
                    reply.extend(
                        part.text
                        for part in getattr(content, "parts", None) or []
                        if getattr(part, "text", None) and not getattr(part, "thought", False)
                    )
            if not any(mark in "".join(reply) for mark in "?？"):
                break
            texts.append("\n".join(text for text in said if text))
        return texts

    def typed(self, address: str) -> bool:
        return address.casefold() in self.owner.casefold()

    def shown(self, address: str) -> bool:
        needle = address.casefold()
        for event in self._events:
            for part in getattr(getattr(event, "content", None), "parts", None) or []:
                response = getattr(part, "function_response", None)
                if response is not None and (
                    needle in json.dumps(response.response, default=str).casefold()
                ):
                    return True
        return False


def _said_as(row_name: str, text: str) -> str:
    """The longest wording the owner used for this connection, else its full name."""
    words = normalize_spoken_name(text).split()
    for size in (3, 2, 1):
        for start in range(len(words) - size + 1):
            phrase = " ".join(words[start : start + size])
            if len(phrase) >= 3 and is_definite_name_match(phrase, row_name):
                return phrase
    return row_name


def _capitalised(words: list[str]) -> str:
    run: list[str] = []
    for word in words[:3]:
        if not (word.isalpha() and word[0].isupper()):
            break
        run.append(word)
    return " ".join(run)


def unlisted_names(
    text: str,
    covered: list[str],
    connections: list[dict[str, Any]],
    *,
    owner_text: str = "",
) -> list[str]:
    """People listed beside an invited guest ("A, B and C") who are not invited.

    Another active connection always counts. With ``owner_text``, so does a
    capitalised name the owner also used. A name outside such a list is not read
    as a guest, so "Call with A about B" stays valid.
    """
    known = [str(row.get("displayName") or "") for row in connections]
    said = f" {normalize_spoken_name(owner_text)} "
    segments = [re.findall(r"[^\W_]+(?:['’-][^\W_]+)*", part) for part in split_spoken_names(text)]

    def names_one(phrase: str, whole: bool, people: list[str]) -> bool:
        if whole and len(phrase) >= 3:
            return any(is_definite_name_match(phrase, name) for name in people)
        # Inside a longer clause only full words count, so "the" is never "Theo".
        wanted = normalize_spoken_name(phrase).split()
        return bool(wanted) and any(
            all(word in normalize_spoken_name(name).split() for word in wanted) for name in people
        )

    def classify(words: list[str], *, leading: bool) -> tuple[str, str]:
        for size in range(min(3, len(words)), 0, -1):
            phrase = " ".join(words[:size] if leading else words[-size:])
            whole = size == len(words)
            if names_one(phrase, whole, covered):
                return "covered", phrase
            if names_one(phrase, whole, known):
                return "unlisted", phrase
        if not owner_text:
            return "other", ""
        if leading:
            name = _capitalised(words)
        else:
            tail = _capitalised([w for w in reversed(words)])
            size = len(tail.split())
            name = " ".join(words[-size:]) if tail and len(words) > size else ""
        if len(name) >= 2 and f" {normalize_spoken_name(name)} " in said:
            return "unlisted", name
        return "other", ""

    found: dict[str, str] = {}
    for index, words in enumerate(segments):
        if "covered" not in {classify(words, leading=side)[0] for side in (True, False)}:
            continue
        for step, leading in ((1, True), (-1, False)):
            at = index + step
            while 0 <= at < len(segments):
                kind, phrase = classify(segments[at], leading=leading)
                if kind == "other":
                    break
                if kind == "unlisted":
                    found.setdefault(normalize_spoken_name(phrase), phrase)
                at += step
    return list(found.values())


_WORD = re.compile(r"[^\W_]+(?:['’-][^\W_]+)*")
_JOIN = re.compile(
    r"\s*([,;+/\n—–]|(?<=\s)-(?=\s)|&|\band\b|\bplus\b|\baur\b|(?<!\S)और(?!\S))\s*", re.IGNORECASE
)
_DASHES = frozenset("—–-")
_SLASHED = re.compile(r"\b[A-Za-z]+(?:/[A-Za-z_]+)+\b")
# Words that put a person right after them, and words that put a topic there.
_INVITES = frozenset("meet with invite add include call".split())
_TOPICS = frozenset("about regarding re on for of".split())
# The owner, the apps, small words, days and time words are never guests.
_NEVER_GUESTS = frozenset(
    "i me myself us we you one hussh google meet zoom calendar gmail today tomorrow tonight "
    "next this on at in from until then also please am pm noon midnight monday tuesday wednesday "
    "him them it only just no not thanks but or so if when while for to of by after before about "
    "someone anyone nobody everyone everybody "
    "thursday friday saturday sunday mon tue tues wed thu thur thurs fri sat sun january february "
    "july september october november december jan feb mar apr jun jul aug "
    "sep sept oct nov dec".split()
)
_DETERMINERS = frozenset("the a an my your our his her their its that these those".split())
_NEVER_GUESTS |= _DETERMINERS


def _covers(label: str, covered: list[str]) -> bool:
    return any(
        _same(label, name)
        or is_definite_name_match(label, name)
        or is_definite_name_match(name, label)
        for name in covered
    )


def _name_run(words: list[str]) -> list[str]:
    """The capitalised words at the start of ``words``."""
    run: list[str] = []
    for word in words:
        if not word[0].isupper() or word.casefold() in _NEVER_GUESTS:
            break
        run.append(word)
    return run


def _ends_with(words: list[str]) -> str:
    """The name-shaped words closing a list item: "Meet Ros" closes with "Ros"."""
    run = _name_run(words[::-1])[::-1]
    if len(run) == len(words) > 1:
        run = run[1:]  # A sentence's first word is not part of the name.
    if run or not words or not words[-1][0].isalpha() or words[-1].casefold() in _NEVER_GUESTS:
        return " ".join(run)
    return words[-1]


def _starts_with(words: list[str], join: str) -> tuple[str, bool]:
    """The words opening a list item that may be a name, and whether they read as a person."""
    if run := _name_run(words):
        return " ".join(run), True
    said: list[str] = []
    for word in words:
        if word.casefold() in _DETERMINERS:
            return "", False  # "and discuss the budget": what comes before "the" is no name.
        if not word[0].isalpha() or word.casefold() in _NEVER_GUESTS | _INVITES | _TOPICS:
            break
        said.append(word)
    spoken_join = join.casefold() not in {",", ";", "\n", *_DASHES}
    if not spoken_join and len(words) != 1:
        return "", False
    # Not capitalised: "Ari and drew" is a list of people, "Ari, review only" is not.
    if not said or len(said) > 2:
        return "", False
    return " ".join(said), spoken_join and len(said) == 1


def requested_names(
    text: str, covered: list[str], connections: list[dict[str, Any]]
) -> dict[str, bool]:
    """Everyone this request may name who is not in ``covered``.

    The value says whether it reads as a person. This never decides who is
    invited: it finds words One has to account for before a review.
    """
    zones = available_timezones()
    text = _SLASHED.sub(lambda found: " " if found[0] in zones else found[0], text)
    found: dict[str, bool] = {}

    def add(label: str, person: bool) -> None:
        if label and not _covers(label, covered):
            held = next((name for name in found if _covers(label, [name])), label)
            found[held] = found.get(held, False) or person

    known = {
        first
        for row in connections
        for first in normalize_spoken_name(str(row.get("displayName") or "")).split()[:1]
    }
    pieces = _JOIN.split(text)
    items = [_WORD.findall(piece) for piece in pieces[::2]]
    for words in items:
        for index, word in enumerate(words):
            before = words[index - 1].casefold() if index else ""
            run = _name_run(words[index:])
            if not word[0].isalpha() or word.casefold() in _NEVER_GUESTS:
                continue
            beside = [one for one in (before, *words[index + 1 : index + 2]) if one]
            if before in _INVITES and run:
                add(" ".join(run), True)
            elif normalize_spoken_name(word) in known:
                if run:
                    add(" ".join(run), before not in _TOPICS)
                elif covered and any(_covers(one, covered) for one in beside):
                    add(word, True)  # "ari bo": two people with nothing between them.
                elif not covered and len(word) >= 3:
                    add(word, False)
            elif before in {"meet", "with", "invite"} and not covered:
                add(word, False)  # "lunch with mom" names someone, and nobody is invited.
    for left, join, right in zip(items, pieces[1::2], items[1:], strict=False):
        closing, (opening, person) = _ends_with(left), _starts_with(right, join)
        if closing and _covers(closing, covered):
            # After a dash it may be a title, so One settles it without asking the owner.
            add(opening, person and join not in _DASHES)
        elif closing in found:
            add(opening, person and found[closing])
        elif opening and _covers(opening, covered):
            add(closing, True)
        elif closing[:1].isupper() and opening[:1].isupper():
            add(closing, False)
            add(opening, False)
    return found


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
    not_guests: list[str] | None = None,
    contact_binding: tuple[str, ...] = (),
    capture_only: bool = False,
) -> Review:
    """Check one call against the roster. ``capture_only`` records who was named, no more."""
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
    before = load_roster(context, action, target)
    given = names or named or bare or contact_guests or selected or removed_guests or not_guests
    if action == "reschedule" and not (given or before):
        return Review([], None)

    # Every await happens before the roster is read for writing: parallel tool calls
    # in one turn share this state.
    rows = await active_connections(user_id)
    held = before.guests if before else []
    opened, held_binding = await open_contact_guests(
        context, [guest.contact_ref for guest in held if guest.contact_ref]
    )
    waiting = [guest.name for guest in held if guest.open]
    wanted = [*names, *(n for n in waiting if not any(_same(n, m) for m in names))]
    said = owner_said(context, wanted)
    if not connections_only(context):
        # Still waiting on someone the owner named earlier. A name only One used never qualifies.
        said.extend(guest.name for guest in held if guest.open and guest.said)
    lookups = {
        normalize_spoken_name(person.name): person
        for person in await lookup_people(user_id, wanted, directory_names=said, rows=rows)
    }

    words = _Words(context)
    invocation = str(getattr(context, "invocation_id", "") or "")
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

    def ask(kind: Any, subjects: list[str], question: dict[str, Any]) -> Review:
        roster.asked = Asked(kind=kind, names=subjects, invocation_id=invocation)
        save_roster(context, roster)
        return Review([], question)

    call_names = [*names, *(name for name, _ in named), *(n for n, _ in contact_guests or ())]
    if new_meeting and (roster.guests or roster.unplaced):
        still_open = [guest.name for guest in roster.guests if guest.open]
        still_open.extend(name for name in roster.unplaced if not _covers(name, call_names))
        dropped = [
            guest.name
            for guest in roster.guests
            if not any(_same(n, guest.name) or _same(n, guest.matched_name) for n in call_names)
            and guest.email.casefold() not in {address.casefold() for address in bare}
        ]
        unsaid = [n for n in call_names if not _mentions(n, words.current)]
        another = owner_answer.starts_another(words.current) and not unsaid
        subjects = still_open or ([] if another else dropped)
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
        roster.guests, roster.removed, roster.not_guests = [], [], []
        roster.unplaced, roster.proposal_id = {}, ""

    guests = roster.guests
    by_address = {
        address.casefold(): row
        for row in rows or ()
        if (address := _usable_address(row.get("email")))
    }

    def covered() -> list[str]:
        """Every wording this call or the roster already accounts for."""
        rows_named = [by_address.get(a.casefold()) or {} for a in [*bare, *(selected or ())]]
        found = [lookups.get(normalize_spoken_name(name)) for name in names]
        values = [
            *call_names,
            *(person.matched_name for person in found if person),
            *(value for guest in guests for value in (guest.name, guest.matched_name)),
            *(str(row.get("displayName") or "") for row in rows_named),
            *(" ".join(re.findall(r"[^\W\d_]+", a.split("@")[0])) for a in bare),
        ]
        return [value for value in values if value]

    if action == "create":
        fresh = not (guests or roster.unplaced)
        if fresh and roster.proposal_id:
            # The last review is done with its own words; a new request starts clean.
            roster.not_guests, roster.removed, roster.proposal_id = [], [], ""
        for text in words.request() if fresh else [words.current]:
            text = re.sub(r"\S+@\S+", " ", text)
            for label, person in requested_names(text, covered(), rows or []).items():
                roster.unplaced[label] = roster.unplaced.get(label, False) or person
        if (
            len(roster.unplaced) == 1
            and len(bare) == 1
            and not (names or named or waiting)
            and words.typed(bare[0])
        ):
            # The owner answered "who?" for one person with one address.
            named.append((next(iter(roster.unplaced)), bare.pop()))
            call_names.append(named[-1][0])
        settled = [*covered(), *roster.removed, *roster.not_guests]
        roster.unplaced = {k: v for k, v in roster.unplaced.items() if not _covers(k, settled)}

    def placed(label: str) -> None:
        roster.unplaced = {k: v for k, v in roster.unplaced.items() if not _covers(k, [label])}

    leaving = [one for raw in removed_guests or () for one in split_spoken_names(str(raw or ""))]
    for raw in not_guests or ():
        for one in split_spoken_names(str(raw or "")):
            person = any(v and _covers(k, [one]) for k, v in roster.unplaced.items())
            if person or _find(guests, one, set()):
                leaving.append(one)  # Someone the owner named: only the owner can say so.
            else:
                roster.not_guests.append(one)
                placed(one)
    unproven: list[str] = []
    for one in leaving:
        guest = _find(guests, one, set())
        label = guest.name if guest else one
        others = [f"{g.name} {g.matched_name}" for g in guests if g is not guest] + [
            k for k in roster.unplaced if not _covers(k, [one])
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
        placed(one)
    if unproven and just_asked("remove", unproven) and owner_answer.holds(words.current):
        save_roster(context, roster)
        return Review(
            [],
            _correction(
                "calendar_guest_removal_declined",
                f"The owner is keeping {', '.join(unproven)}.",
                "Call again without leaving anyone out, and settle whoever is still open.",
                waiting=unproven,
            ),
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

    claimed: set[int] = set()
    added: list[str] = []
    may_search = {normalize_spoken_name(name) for name in said}

    def claim(name: str) -> Guest:
        guest = _find(guests, name, claimed)
        if guest is None:
            guest = Guest(name=name)
            guests.append(guest)
            added.append(name)
            roster.removed = [r for r in roster.removed if not _same(r, name)]
        guest.said = guest.said or normalize_spoken_name(name) in may_search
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
            if not _same(name, guest.name) and is_definite_name_match(guest.name, name):
                guest.name = name
    for name, address in contact_guests or ():
        guest = claim(name)
        _settle(guest, "", "contact")
        guest.contact_ref = hold_contact_guest(context, address, contact_binding)
        opened[guest.contact_ref] = address

    picked_from_session = {address.casefold() for address in selected or ()}
    open_before = {id(guest) for guest in guests if guest.open and id(guest) not in claimed}
    for name, address in [*named, *(("", a) for a in bare), *(("", a) for a in selected or ())]:
        key = address.casefold()
        guest = next((g for g in guests if g.email.casefold() == key), None)
        if guest is not None and (not name or _find([guest], name, set())):
            claimed.add(id(guest))
            continue
        row = by_address.get(key)
        if name:
            guest = claim(name)
        elif guest is None:
            guest = next(
                (
                    g
                    for g in guests
                    if g.open
                    and any(
                        c.get("email", "").casefold() == key for c in g.lookup.get("choices", ())
                    )
                ),
                None,
            )
            if guest is not None:
                claimed.add(id(guest))
        said_as = guest.name if guest else ""
        if not said_as and row is not None and not words.typed(address):
            said_as = _said_as(str(row.get("displayName") or ""), words.owner)
        match = match_connection(rows or [], said_as) if row is not None and said_as else None
        shown_name = match.matched_name if match and match.address else ""
        agreed = just_asked("address", [address]) and owner_answer.accepts(words.current)
        if match is not None and match.status == "ambiguous":
            offered = [dict(choice) for choice in match.choices]
            if guest is None:
                guest = claim(said_as)
            if not (_picked(address, said_as, offered, words.current) or agreed):
                _resolve(guest, match)
                if roster.revision == 0 and not open_before:
                    continue  # First mention: every choice goes in the one question.
                return ask("address", [address], _ask_address(guest.name, address))
            shown_name = next(
                (c["name"] for c in offered if c.get("email", "").casefold() == key), ""
            )
            _settle(guest, address, "connection", shown_name)
            continue
        if match is not None and match.address and match.address.casefold() == key:
            _settle(guest or claim(shown_name), address, "connection", shown_name)
            continue
        chosen = key in picked_from_session
        if not (chosen or words.typed(address) or words.shown(address) or agreed):
            return ask("address", [address], _ask_address(name or address, address))
        if guest is None:
            unbound = [g.name for g in guests if id(g) in open_before and id(g) not in claimed]
            if unbound:
                save_roster(context, roster)
                return Review(
                    [],
                    _correction(
                        "calendar_guest_address_unbound",
                        f"Waiting on {', '.join(unbound)}, and {address} has no name with it.",
                        'Call again with it as "Name <address>" when it belongs to one of them. If '
                        "it is someone else, pass it with every waiting name still in "
                        "attendee_names.",
                        waiting=unbound,
                    ),
                )
            guest = claim(address)
        _settle(guest, address, "selected" if chosen else "typed")

    omitted = [guest for guest in guests if id(guest) not in claimed]
    if omitted and (added or replaces_list):
        for name in added:  # The corrected call will name them again.
            guests[:] = [g for g in guests if not (_same(g.name, name) and id(g) in claimed)]
        save_roster(context, roster)
        return Review(
            [],
            _correction(
                "calendar_guests_omitted",
                f"This meeting also includes {', '.join(guest.name for guest in omitted)}.",
                "Call again now with everyone in attendee_names. Use removed_guests only for "
                "someone the owner said to leave out, and new_meeting=true only for a separate "
                "meeting.",
                waiting=[guest.name for guest in omitted],
            ),
        )
    reselect = [
        g.name
        for g in guests
        if (g.contact_ref and g.contact_ref not in opened)
        or (g.source == "selected" and id(g) not in claimed)
    ]
    if reselect:
        save_roster(context, roster)
        return Review(
            [],
            _correction(
                "calendar_guest_reselect",
                f"Select {', '.join(reselect)} again before a new review.",
                "Pass the same contact, event or mail selection with this call. If that list is no "
                "longer available, show it again. Keep them on the guest list.",
                waiting=reselect,
            ),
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

    if capture_only:
        save_roster(context, roster)
        return Review([], None)
    if action == "create":
        invited = [value for g in guests for value in (g.name, g.matched_name) if value]
        verbatim = normalize_spoken_name(title) in normalize_spoken_name(words.owner)
        in_title = unlisted_names(
            title, invited, rows or [], owner_text="" if verbatim else words.owner
        )
        if verbatim:
            left = [*roster.removed, *roster.not_guests]
            in_title = [name for name in in_title if not _covers(name, left)]
        missing = list(dict.fromkeys([*roster.unplaced, *in_title]))
        if missing:
            save_roster(context, roster)
            return Review(
                [],
                _correction(
                    "calendar_guests_not_invited",
                    f"The owner's request also names {', '.join(missing)}.",
                    "Call again now with every person in attendee_names. If one of these words is "
                    "not a person joining, pass it in not_guests and leave it out of the title. "
                    "Use removed_guests only for someone the owner said to leave out.",
                    unlisted_names=missing,
                ),
            )

    # A held reference lives for minutes, so each use renews it under the same grant.
    binding = contact_binding or held_binding
    for guest in guests:
        if guest.contact_ref:
            address = opened[guest.contact_ref]
            guest.contact_ref = hold_contact_guest(context, address, binding)
            opened[guest.contact_ref] = address
    save_roster(context, roster)
    question = guest_question(
        [
            _open_person(guest, lookups)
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
    if question is not None:
        return Review([], question)
    contacts = [email for g in guests if (email := opened.get(g.contact_ref))]
    emails = [g.email for g in guests if g.email and g.email.casefold() not in picked_from_session]
    return Review(
        list(dict.fromkeys(emails)),
        None,
        (list(dict.fromkeys(contacts)), binding) if contacts else None,
    )


def _open_person(guest: Guest, lookups: dict[str, PersonLookup]) -> PersonLookup:
    known = lookups.get(normalize_spoken_name(guest.name))
    if known is not None and known.public() == guest.lookup:
        return known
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
    "enforced",
    "load_roster",
    "note_review",
    "requested_names",
    "review_guests",
    "stored_rosters",
    "unlisted_names",
]
