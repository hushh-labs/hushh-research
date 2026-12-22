"""Everyone the owner asked to invite, kept until each one is settled.

A Calendar review may appear only when every requested guest has a mailbox the
owner's request supports, or the owner removed them. The roster lives in the
owner's encrypted session, bound to one owner, conversation and session, so a
time-only follow-up or a model switch cannot drop anyone.

One stays the only interpreter of the owner's words: it says who is invited,
removed or part of a new meeting through typed arguments. This module checks
those arguments against facts (the roster, the owner's connections, the words
the owner typed) and returns what is missing. It never writes One's sentence.
"""

from __future__ import annotations

import json
import re
import time
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from hushh_mcp.agents.calendar.guest_resolution import guest_question
from hushh_mcp.agents.calendar.request_scope import (
    _extract_user_content_text,
    current_user_messages,
)
from hushh_mcp.one_adk.email_draft_recipients import _usable_address
from hushh_mcp.one_adk.person_lookup import (
    PersonLookup,
    active_connections,
    lookup_people,
    match_connection,
    owner_said,
)
from hushh_mcp.services.phonetic_person_matcher import is_definite_name_match
from hushh_mcp.services.spoken_name_resolver import normalize_spoken_name, split_spoken_names

STATE_GUEST_ROSTER = "hussh:calendar_guest_roster"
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
    source: Source | None = None
    # The last lookup's facts for an open guest, so a later turn can still see them.
    lookup: dict[str, Any] = Field(default_factory=dict)

    @property
    def open(self) -> bool:
        return not self.email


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
    target: str = ""
    guests: list[Guest] = Field(default_factory=list, max_length=_MAX_GUESTS)
    removed: list[str] = Field(default_factory=list, max_length=_MAX_GUESTS)
    revision: int = 0
    proposal_id: str = ""
    asked: Asked | None = None
    expires_at: float


def enforced(context: Any) -> bool:
    return bool(context.state.get("temp:one_execution_surface") == "typed_chat")


def _session_id(context: Any) -> str:
    return str(getattr(getattr(context, "session", None), "id", "") or "")


def load_roster(context: Any, action: str, target: str | None = None) -> GuestRoster | None:
    """This conversation's roster, or None when it is absent, expired or not this owner's."""
    held = context.state.get(STATE_GUEST_ROSTER)
    raw = held.get(action) if isinstance(held, dict) else None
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
        or (target is not None and roster.target != target)
    ):
        return None
    return roster


def _store(context: Any, action: str, value: dict[str, Any] | None) -> None:
    held = context.state.get(STATE_GUEST_ROSTER)
    kept = {k: v for k, v in held.items() if k != action} if isinstance(held, dict) else {}
    if value is not None:
        kept[action] = value
    if kept or held:
        context.state[STATE_GUEST_ROSTER] = kept or None


def save_roster(context: Any, roster: GuestRoster) -> None:
    roster.expires_at = time.time() + _ROSTER_TTL_SECONDS
    _store(context, roster.action, roster.model_dump(mode="json"))


def close_review(context: Any, proposal_id: str) -> None:
    """Forget the guest list whose review was carried out."""
    for action in ("create", "reschedule"):
        roster = load_roster(context, action)
        if roster is not None and roster.proposal_id == proposal_id:
            _store(context, action, None)


def note_review(context: Any, action: str, proposal_id: str) -> None:
    """Record the review that covers this exact roster."""
    roster = load_roster(context, action)
    if roster is not None:
        roster.proposal_id = proposal_id
        roster.revision += 1
        save_roster(context, roster)


def confirmation_block(context: Any, proposal_id: str) -> dict[str, Any] | None:
    """Refuse to confirm a review whose guest list the owner has since reopened."""
    if not enforced(context):
        return None
    for action in ("create", "reschedule"):
        roster = load_roster(context, action)
        waiting = [guest.name for guest in roster.guests if guest.open] if roster else []
        if roster is not None and roster.proposal_id == proposal_id and waiting:
            return _correction(
                "calendar_review_superseded",
                f"That Calendar review is out of date. Still to settle: {', '.join(waiting)}.",
                "Do not confirm it. Settle everyone still open, then prepare one fresh review.",
            )
    return None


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


def _resolve(guest: Guest, person: PersonLookup) -> None:
    guest.lookup = person.public()
    if person.status == "matched_unique" and person.address:
        guest.email, guest.matched_name = person.address, person.matched_name
        guest.source, guest.lookup = "connection", {}
    else:
        guest.email, guest.matched_name, guest.source = "", person.matched_name, None


def _settle(guest: Guest, address: str, source: Source, matched_name: str = "") -> None:
    guest.email, guest.source, guest.lookup = address, source, {}
    guest.matched_name = matched_name


def _ask_address(name: str, address: str) -> dict[str, Any]:
    return _correction(
        "calendar_guest_address_unconfirmed",
        f"The owner has not chosen {address} for {name}.",
        "Ask in one short question whether this is the right address for this person, then "
        "stop. Prepare nothing until the owner answers.",
        guest={"name": name, "email": address},
    )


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
) -> tuple[list[str], dict[str, Any] | None]:
    """The mailboxes to invite, or the one thing still to settle before a review."""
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
    if not (names or named or bare or contact_guests or selected or removed_guests or before):
        return [], None

    # Every await happens before the roster is read for writing: parallel tool calls
    # in one turn share this state.
    rows = await active_connections(user_id)
    waiting = [guest.name for guest in before.guests if guest.open] if before else []
    wanted = [*names, *(n for n in waiting if not any(_same(n, m) for m in names))]
    lookups = {
        normalize_spoken_name(person.name): person
        for person in await lookup_people(
            user_id,
            wanted,
            # A waiting guest was the owner's own request in this conversation.
            directory_names=[*owner_said(context, names), *waiting],
            rows=rows,
        )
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

    def confirmed(kind: str, subjects: list[str]) -> bool:
        return bool(
            asked is not None
            and asked.kind == kind
            and asked.invocation_id != invocation
            and {s.casefold() for s in subjects} <= {s.casefold() for s in asked.names}
        )

    def ask(kind: Any, subjects: list[str], question: dict[str, Any]) -> dict[str, Any]:
        roster.asked = Asked(kind=kind, names=subjects, invocation_id=invocation)
        save_roster(context, roster)
        return question

    call_names = [*names, *(name for name, _ in named), *(n for n, _ in contact_guests or ())]
    if new_meeting and roster.guests:
        still_open = [guest.name for guest in roster.guests if guest.open]
        dropped = [
            guest.name
            for guest in roster.guests
            if not any(_same(n, guest.name) or _same(n, guest.matched_name) for n in call_names)
            and guest.email.casefold() not in {address.casefold() for address in bare}
        ]
        unsaid = [n for n in call_names if not _mentions(n, words.current)]
        subjects = still_open or (dropped if unsaid else [])
        if subjects and not confirmed("new_meeting", subjects):
            return [], ask(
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
        roster.guests, roster.removed, roster.proposal_id = [], [], ""

    guests = roster.guests
    unproven: list[str] = []
    for name in removed_guests or ():
        for one in split_spoken_names(str(name or "")):
            guest = _find(guests, one, set())
            label = guest.name if guest else one
            if not (
                _mentions(one, words.current)
                or (guest and _mentions(f"{guest.name} {guest.matched_name}", words.current))
                or confirmed("remove", [label])
            ):
                unproven.append(label)
                continue
            if guest is not None:
                guests.remove(guest)
            roster.removed.append(label)
    if unproven:
        return [], ask(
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

    def claim(name: str) -> Guest:
        guest = _find(guests, name, claimed)
        if guest is None:
            guest = Guest(name=name)
            guests.append(guest)
            added.append(name)
            roster.removed = [r for r in roster.removed if not _same(r, name)]
        claimed.add(id(guest))
        return guest

    for name in names:
        guest = claim(name)
        kept = not guest.open and (
            _same(name, guest.name) or is_definite_name_match(name, guest.matched_name)
        )
        if not kept:
            _resolve(guest, lookups[normalize_spoken_name(name)])
            if not _same(name, guest.name) and is_definite_name_match(guest.name, name):
                guest.name = name
    for name, address in contact_guests or ():
        _settle(claim(name), address, "contact")

    by_address = {
        address.casefold(): row
        for row in rows or ()
        if (address := _usable_address(row.get("email")))
    }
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
        if match is not None and match.status == "ambiguous":
            offered = [dict(choice) for choice in match.choices]
            if guest is None:
                guest = claim(said_as)
            if not (
                _picked(address, said_as, offered, words.current) or confirmed("address", [address])
            ):
                _resolve(guest, match)
                if roster.revision == 0 and not open_before:
                    continue  # First mention: every choice goes in the one question.
                return [], ask("address", [address], _ask_address(guest.name, address))
            shown_name = next(
                (c["name"] for c in offered if c.get("email", "").casefold() == key), ""
            )
            _settle(guest, address, "connection", shown_name)
            continue
        if match is not None and match.address and match.address.casefold() == key:
            _settle(guest or claim(shown_name), address, "connection", shown_name)
            continue
        chosen = key in picked_from_session
        if not (
            chosen
            or words.typed(address)
            or words.shown(address)
            or confirmed("address", [address])
        ):
            roster.guests = guests
            return [], ask("address", [address], _ask_address(name or address, address))
        if guest is None:
            unbound = [g.name for g in guests if id(g) in open_before and id(g) not in claimed]
            if unbound:
                save_roster(context, roster)
                return [], _correction(
                    "calendar_guest_address_unbound",
                    f"Waiting on {', '.join(unbound)}, and {address} has no name with it.",
                    'Call again with it as "Name <address>" when it belongs to one of them. If it '
                    "is someone else, pass it with every waiting name still in attendee_names.",
                    waiting=unbound,
                )
            guest = claim(address)
        _settle(guest, address, "selected" if chosen else "typed")

    omitted = [guest for guest in guests if id(guest) not in claimed]
    if omitted and (added or replaces_list):
        for name in added:  # The corrected call will name them again.
            guests[:] = [g for g in guests if not (_same(g.name, name) and id(g) in claimed)]
        save_roster(context, roster)
        return [], _correction(
            "calendar_guests_omitted",
            f"This meeting also includes {', '.join(guest.name for guest in omitted)}.",
            "Call again now with everyone in attendee_names. Use removed_guests only for someone "
            "the owner said to leave out, and new_meeting=true only for a separate meeting.",
            waiting=[guest.name for guest in omitted],
        )
    reselect = [g.name for g in omitted if g.source in {"contact", "selected"}]
    if reselect:
        save_roster(context, roster)
        return [], _correction(
            "calendar_guest_reselect",
            f"Select {', '.join(reselect)} again before a new review.",
            "Pass the same contact, event or mail selection with this call. If that list is no "
            "longer available, show it again.",
            waiting=reselect,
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

    if action == "create":
        covered = [value for g in guests for value in (g.name, g.matched_name) if value]
        verbatim = normalize_spoken_name(title) in normalize_spoken_name(words.owner)
        in_title = unlisted_names(
            title, covered, rows or [], owner_text="" if verbatim else words.owner
        )
        in_request = [
            name
            for name in unlisted_names(words.current, covered, rows or [])
            if not any(_same(name, removed) for removed in roster.removed)
        ]
        if verbatim:
            in_title = [n for n in in_title if not any(_same(n, r) for r in roster.removed)]
        missing = list(dict.fromkeys([*in_request, *in_title]))
        if missing:
            save_roster(context, roster)
            return [], _correction(
                "calendar_guests_not_invited",
                f"Named beside the guests but not invited: {', '.join(missing)}.",
                "Call again now with everyone in attendee_names. If one of them is not a guest, "
                "put that name in removed_guests and leave it out of the title.",
                unlisted_names=missing,
            )

    save_roster(context, roster)
    question = guest_question(
        [
            _open_person(guest, lookups)
            if guest.open
            else PersonLookup(
                guest.name,
                "matched_unique",
                matched_name=guest.matched_name or guest.name,
                address=guest.email,
            )
            for guest in guests
        ]
    )
    if question is not None:
        return [], question
    emails = [guest.email for guest in guests if guest.source not in {"contact", "selected"}]
    return list(dict.fromkeys(emails)), None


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
    )


__all__ = [
    "STATE_GUEST_ROSTER",
    "GuestRoster",
    "close_review",
    "confirmation_block",
    "enforced",
    "load_roster",
    "note_review",
    "review_guests",
    "unlisted_names",
]
