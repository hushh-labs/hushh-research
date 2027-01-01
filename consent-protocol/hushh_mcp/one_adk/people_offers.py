"""The card for someone the owner found on Hussh and is not connected with yet.

Every surface that looks people up ends here, so a direct question, a meeting, an email and
an information request all show the same card in the same way:

- One person: their card appears with Send request and No thanks. A request already waiting
  is shown as waiting, with nothing to send again.
- Several people with the name: numbered choices first. The card appears only after the
  owner says which one.
- Someone the owner said No thanks to is not offered again while that chat's task goes on.
  Asking about them directly shows the card again.
- Someone found whose card could not be made: One is told there is no card, and the app
  offers to show it again. Nothing ever points at a card that is not there.

The card is the existing ``connect.send_request`` action. Nothing here sends anything: the
owner's tap or own words do, or their "Always allow" when they asked to connect. The hub
checks everything again (``request_from_ref``). The model sees names and public hints. The
sealed reference goes only to the card.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import time
from collections.abc import Hashable
from dataclasses import replace
from typing import Any

from hushh_mcp.one_adk.approval_policy import always_allowed
from hushh_mcp.one_adk.choice_answer import Offer, Open, choice_buttons, names_one, owner_answer
from hushh_mcp.one_adk.connector_continuation import STATE_CONNECTOR_CONTINUATION
from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.person_lookup import PersonLookup, search_scope
from hushh_mcp.one_adk.private_chat_state import read_private, write_private
from hushh_mcp.one_adk.state_keys import STATE_PENDING_DIRECTIVE, STATE_USER_ID
from hushh_mcp.services.connect_person_ref import TTL_SECONDS, is_connect_ref
from hushh_mcp.services.spoken_name_resolver import normalize_spoken_name

logger = logging.getLogger(__name__)

_OFFERED = "people_offered"
ACTION_ID = "connect.send_request"
CONNECT_DIRECTIVE = f"{STATE_PENDING_DIRECTIVE}:{ACTION_ID}"
_MAX_CARDS = 3
_MAX_NAMES = 10
_CARD_STATES = {"none", "pending_outgoing", "pending_incoming"}
_CARD_FACTS = {"name", "personRef", "relationship", "photoUrl", "role", "mutualConnections"}


def _binding(context: Any, owner: str) -> list[str]:
    return [owner, str(context.state.get("hussh:conversation_id") or "")]


def _held(context: Any, owner: str) -> dict[str, Any]:
    held = read_private(context.state.get, _OFFERED)
    if isinstance(held, dict) and held.get("binding") == _binding(context, owner):
        scope = search_scope(context)
        if scope == "anywhere":
            return held
        # A numbered directory choice must not outlive permission to use its source.
        found = {}
        if scope == "mutuals":
            for name, entry in held["found"].items():
                rows = [row for row in entry["rows"] if row.get("mutuals", 0) > 0]
                if rows:
                    found[name] = {**entry, "rows": rows}
        return {**held, "found": found}
    return {"binding": _binding(context, owner), "found": {}, "declined": []}


def note_people(context: Any, owner: str, people: list[PersonLookup]) -> None:
    """Remember who a lookup found, so the card can be built once the answer is known.

    Kept in the owner's private session state, with a digest where the account id was.
    """
    if context.state.get(STATE_EXECUTION_SURFACE) != "typed_chat":
        return
    held = _held(context, owner)
    found = dict(held["found"])
    for person in people:
        key = normalize_spoken_name(person.name)
        earlier = {row["id"]: row for row in found.pop(key, {}).get("rows", [])}
        if person.status == "discoverable_unconnected":
            rows = []
            for row in person.directory:
                same = hashlib.sha256(f"{owner}\x1f{row.get('person_ref')}".encode()).hexdigest()[
                    :16
                ]
                rows.append(
                    {
                        **earlier.get(same, {}),
                        "needs_review": person.needs_review,
                        "id": same,
                        "name": row["name"],
                        "relationship": row["relationship"],
                        "mutuals": int(row.get("mutual_connections") or 0),
                        "card": row.get("card") or {},
                    }
                )
            found[key] = {"until": time.time() + TTL_SECONDS, "rows": rows}
    found = dict(list(found.items())[-_MAX_NAMES:])
    write_private(context.state, _OFFERED, {**held, "found": found})


def asked_as(context: Any, owner: str, name: str) -> str:
    """The name the owner asked about, when ``name`` is one of the people shown for it.

    One may look up "Kushal Trivedi" after the owner answered "2" to a list for "Kushal".
    Only the owner's own word may be searched, and only their answer picks from the list.
    """
    key = normalize_spoken_name(name)
    found = _held(context, owner)["found"]
    if key in found:
        return name
    earlier = [
        said
        for said, one in found.items()
        if one["until"] > time.time()
        and any(
            row.get("number") and normalize_spoken_name(row["name"]) == key for row in one["rows"]
        )
    ]
    return earlier[0] if len(earlier) == 1 else name


def _words(row: dict[str, Any]) -> set[str]:
    return set(normalize_spoken_name(f"{row['name']} {row['card'].get('role') or ''}").split())


def _offer(row: dict[str, Any], said: str) -> Offer:
    return Offer(
        ("person", row["id"]),
        said,
        row["name"],
        str(row.get("turn") or ""),
        source="people on Hussh",
        number=int(row.get("number") or 0),
        role=str(row["card"].get("role") or ""),
    )


def open_choices(context: Any, owner: str) -> Open:
    """The people numbered for the owner earlier in this chat."""
    offers = [
        _offer(row, said)
        for said, one in _held(context, owner)["found"].items()
        if one["until"] > time.time()
        for row in one["rows"]
        if row.get("number")
    ]
    return Open(offers=tuple(offers), turns=tuple(one.turn for one in offers))


async def _taken(
    context: Any, owner: str, names: list[str], text: str, turn: str
) -> frozenset[Hashable]:
    """Everyone the owner's words take: from choices shown earlier, or named in this request."""
    reading = await owner_answer(context)
    said = set(normalize_spoken_name(text).split())
    found, fresh = _held(context, owner)["found"], []
    for name in names:
        rows = found.get(normalize_spoken_name(name), {}).get("rows", [])
        if len(rows) < 2 or any(row.get("number") and row.get("turn") != turn for row in rows):
            continue
        apart = [
            _words(row) - set().union(*(_words(other) for other in rows if other is not row))
            for row in rows
        ]
        if any(said & words for words in apart):  # "Kushal Trivedi", not only "Kushal".
            fresh.append([_offer(row, name) for row in rows])
    named = await asyncio.gather(*(names_one(context, offers) for offers in fresh))
    return reading.taken.union(*(one.taken for one in named))


def _picked(rows: list[dict[str, Any]], taken: frozenset[Hashable]) -> dict[str, Any] | None:
    """The one row the owner took, now or in an earlier message."""
    if len(rows) == 1:
        return rows[0]
    mine = [row for row in rows if ("person", row["id"]) in taken]
    if len(mine) == 1:
        for row in rows:
            row["picked"] = row is mine[0]
    return next((row for row in rows if row.get("picked")), None)


def _shown(row: dict[str, Any]) -> dict[str, Any]:
    card = row["card"]
    return {
        "name": row["name"],
        "personRef": card["ref"],
        "relationship": row["relationship"],
        **({"photoUrl": card["photo_url"]} if card.get("photo_url") else {}),
        **({"role": card["role"]} if card.get("role") else {}),
        **({"mutualConnections": row["mutuals"]} if row["mutuals"] else {}),
    }


def is_card(slots: Any) -> bool:
    """Whether these are the slots ``offer_cards`` writes. Anything else shows no card."""

    def shown(row: Any) -> bool:
        return (
            isinstance(row, dict)
            and set(row) <= _CARD_FACTS
            and isinstance(row.get("name"), str)
            and 0 < len(row["name"].strip()) <= 256
            and is_connect_ref(row.get("personRef"))
            and row.get("relationship") in _CARD_STATES
            and str(row.get("photoUrl", "https://")).startswith("https://")
        )

    return (
        isinstance(slots, dict)
        and set(slots) == {"person", "people", "resume", "otherQuestion"}
        and isinstance(slots["people"], list)
        and 0 < len(slots["people"]) <= _MAX_CARDS
        and all(shown(row) for row in slots["people"])
    )


def note_declined(context: Any) -> None:
    """Keep a No thanks the app reported with this turn. Runs before the turn starts."""
    marker = context.state.get(STATE_CONNECTOR_CONTINUATION)
    refused = set(marker.get("declined") or ()) if isinstance(marker, dict) else set()
    owner = str(context.state.get(STATE_USER_ID) or "")
    if not refused or not owner:
        return
    held = _held(context, owner)
    ids = [
        row["id"]
        for one in held["found"].values()
        for row in one["rows"]
        if row.get("shown_ref") in refused
    ]
    declined = list(dict.fromkeys([*held["declined"], *ids]))[-20:]
    write_private(context.state, _OFFERED, {**held, "declined": declined})


async def offer_cards(
    context: Any,
    owner: str,
    result: dict[str, Any],
    *,
    resume: bool = False,
    asked: bool = False,
) -> dict[str, Any]:
    """``result`` with choices numbered, and the card for whoever is certain put on screen.

    ``asked`` says the owner asked to connect, not only who someone is or for a meeting. Only
    then can "Always allow connection requests" send without the card's question.

    ``result["people"]`` are the facts One reads. ``resume`` says a task is waiting for the
    answer. Any other surface than typed chat gets the facts unchanged.
    """
    from hushh_mcp.agents.calendar.request_scope import current_user_messages

    if context.state.get(STATE_EXECUTION_SURFACE) != "typed_chat":
        return result
    text = "\n".join(current_user_messages(context))
    turn = str(getattr(context, "invocation_id", "") or "")
    views = [dict(view) for view in result.get("people") or ()]
    # Every wait comes first: tools called side by side share what is read below.
    unconnected = [v["name"] for v in views if v["status"] == "discoverable_unconnected"]
    taken = await _taken(context, owner, unconnected, text, turn) if unconnected else frozenset()
    held = _held(context, owner)
    used = {
        int(row.get("number") or 0)
        for view in views
        for key in ("choices", "suggestions", "past_addresses")
        for row in view.get(key) or ()
    }
    cards, missing = [], []
    choices: list[Offer] = []
    needs_review = False
    for view in views:
        matches = view.get("directory_matches") or []
        known = held["found"].get(normalize_spoken_name(view["name"]), {})
        rows = known.get("rows", [])
        if view["status"] != "discoverable_unconnected" or len(rows) != len(matches):
            continue
        if known["until"] <= time.time():
            continue
        row = _picked(rows, taken)
        if row is None:
            for match, one in zip(matches, rows, strict=True):
                if not one.get("number") or one["number"] in used:
                    one["number"] = max(used, default=0) + 1
                    one["turn"] = turn
                used.add(one["number"])
                match["number"] = one["number"]
                choices.append(_offer(one, view["name"]))
                if one["card"].get("role"):
                    match["role"] = one["card"]["role"]
            continue
        if len(rows) > 1:
            view["directory_matches"] = [matches[rows.index(row)]]
        if resume and row["id"] in held["declined"]:
            view["connection_request_declined"] = True
        elif row["card"].get("ref") and row["relationship"] in _CARD_STATES:
            row["shown_ref"] = row["card"]["ref"]
            cards.append(_shown(row))
            needs_review |= bool(row.get("needs_review"))
        elif row["relationship"] in _CARD_STATES:
            missing.append(row["name"])
        if any(
            option.get("number")
            for key in ("choices", "suggestions", "past_addresses")
            for option in view.get(key) or ()
        ):
            # Beside other numbered options this one needs a number too, or One counts its own.
            if not row.get("number") or row["number"] in used:
                row["number"], row["turn"] = max(used) + 1, turn
            used.add(row["number"])
            view["directory_matches"] = [
                {**match, "number": row["number"]} for match in view["directory_matches"]
            ]
    write_private(context.state, _OFFERED, held)
    result = {**result, "people": views}
    if missing:
        logger.warning("one.connect_card outcome=not_shown count=%d", len(missing))
        result["no_card_for"] = {
            "names": missing,
            "note": "Their card could not be made, so there is none under your reply. Say so by "
            "name in one line, and that no request was sent. Never say you opened or showed it.",
        }
    if not cards:
        if (
            not resume
            and not missing
            and len(views) == 1
            and (steps := choice_buttons(context, choices))
        ):
            result["next_steps"] = steps
            result["next_step"] = (
                "Ask which person the owner means. Let the app list choices. "
                "On their answer, call list_my_connections again with the same query."
            )
        # Keep an existing numbered recipient question intact. Generic
        # connection recovery would displace the remaining person's choices.
        elif (missing and not (resume and used)) or (
            asked
            and not resume
            and any(
                v.get("status") not in {"matched_unique", "discoverable_unconnected"} for v in views
            )
        ):
            from hushh_mcp.one_adk.address_review import DIRECTIVE

            if not context.state.get(DIRECTIVE):
                from hushh_mcp.one_adk.follow_up_suggestions import connection_retry_steps

                result["next_steps"] = connection_retry_steps()
        if missing:
            context.state[CONNECT_DIRECTIVE] = {
                "kind": "action",
                "payload": {"actionId": ACTION_ID, "needsConfirmation": True},
            }
        return result
    cards = cards[:_MAX_CARDS]
    # Something else is being asked too, so a typed yes may not be about the card.
    other_question = any(
        view.get(key) for view in views for key in ("choices", "suggestions", "past_addresses")
    ) or any(
        view["status"] == "discoverable_unconnected" and len(view["directory_matches"]) > 1
        for view in views
        if view.get("directory_matches")
    )
    sends_now = (
        asked
        and not resume
        and not other_question
        and not needs_review
        and not missing
        and any(card["relationship"] == "none" for card in cards)
        # A model can repeat an earlier lookup after a bare reply.
        and all(
            f" {normalize_spoken_name(view['name'])} " in f" {normalize_spoken_name(text)} "
            for view in views
            if view["status"] == "discoverable_unconnected"
        )
        and always_allowed(context, ACTION_ID)
    )
    context.state[CONNECT_DIRECTIVE] = {
        "kind": "action",
        "payload": {
            "actionId": ACTION_ID,
            "slots": {
                "person": ", ".join(card["name"] for card in cards),
                "people": cards,
                "resume": resume,
                "otherQuestion": other_question,
            },
            **({"alwaysAllowed": True} if sends_now else {}),
            "needsConfirmation": True,
            "trustedActivationRequired": False,
        },
    }
    return {
        **result,
        "profile_card": {
            "shown_for": [card["name"] for card in cards],
            "note": "For a new match your entire connection reply must be exactly "
            "'NAME is on Hussh.' Never mention a card, tap, sending or success. "
            "For pending requests state direction only. Answer other questions separately."
            + (
                " The owner can also type an email address or leave this person out, and the "
                "rest of the plan stays as it is."
                if resume
                else ""
            ),
        },
    }


async def offer_connection(
    context: Any, owner: str, name: str, result: dict[str, Any], *, asked: str = ""
) -> dict[str, Any]:
    """``result`` for a task that needs a connection first, with that person's card.

    ``name`` is who the task found and ``asked`` is what was looked for. Only a name the
    owner typed is searched, so "Ros" finds the card of the Ros Menon the task found.
    """
    from hushh_mcp.one_adk.people_context import reach
    from hushh_mcp.one_adk.person_lookup import PLAIN_REPLY, lookup_people, owner_named

    if context.state.get(STATE_EXECUTION_SURFACE) != "typed_chat":
        return result
    typed = [*owner_named(context, [name, asked]), name][0]
    look = reach(context, owner, [typed], relationship=True)
    people = await lookup_people(owner, [typed], **{**look, "history": None})
    if typed != name:
        full = normalize_spoken_name(name)
        people = [
            replace(one, directory=same)
            if (same := tuple(r for r in one.directory if normalize_spoken_name(r["name"]) == full))
            else one
            for one in people
        ]
    note_people(context, owner, people)
    shown = [person.public() for person in people]
    return await offer_cards(
        context, owner, {**result, "people": shown, "next_step": PLAIN_REPLY}, resume=True
    )


__all__ = [
    "ACTION_ID",
    "CONNECT_DIRECTIVE",
    "asked_as",
    "is_card",
    "note_declined",
    "note_people",
    "offer_cards",
    "offer_connection",
]
