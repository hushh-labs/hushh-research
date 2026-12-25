"""What the owner's own words do to the approval card waiting on their screen.

Words are read by meaning, by the ``one_card_answer`` gene. Nothing here looks for a yes, a no
or any other word, so a reply works in any language, slang or spelling.

Everything that decides whether a card may be answered in words is code, before and after the
gene runs. It has to be one card, of a kind in the smart-approval tier, shown in this chat, and
the message has to be the owner's own typed text. The gene can only pick from the numbers on
that card. When it is slow, unsure or contradicts itself, nothing happens and the button stays.

The gene never sees email, documents, tool results or older messages, so nothing the owner did
not write can answer for them. The app checks the card, the chat, the vault session and the
tier again before it acts, through the same path as a tap.
"""

from __future__ import annotations

import json
import logging
import re
import time
from difflib import get_close_matches
from pathlib import Path
from typing import Any, NamedTuple

from google.genai import types
from pydantic import BaseModel, ConfigDict, Field

from hushh_mcp.one_adk.approval_policy import SMART_APPROVAL_ACTIONS, wants_taps
from hushh_mcp.one_adk.connector_continuation import STATE_CONNECTOR_CONTINUATION
from hushh_mcp.one_adk.external_read_boundary import owner_typed_turn_untainted
from hushh_mcp.one_adk.state_keys import STATE_PENDING_DIRECTIVE, STATE_USER_ID

logger = logging.getLogger(__name__)

GENE_ID = "one_card_answer"
ACTION_ID = "chat.answer_card"
ANSWER_DIRECTIVE = f"{STATE_PENDING_DIRECTIVE}:{ACTION_ID}"
# Both live for one turn only and are never saved with the chat.
STATE_WAITING_CARD = "temp:hussh:waiting_card"
STATE_CARD_ANSWER = "temp:hussh:card_answer"
# The slowest model One uses can take ten seconds. The button works the whole time.
TIMEOUT_SECONDS = 12.0
MAX_OPTIONS = 10
_MAX_MESSAGE_CHARS = 2_000
_MAX_REPLY_CHARS = 600
# Results a reply can carry and still be only One's own words.
_OWN_WORDS_TOOLS = frozenset({"offer_file_download", "react_to_message", "suggest_follow_ups"})

# What each card does, and what One says once it is approved. Every smart-approval action has
# one, and an action without one cannot be answered in words.
_CARDS: dict[str, tuple[str, str]] = {
    "connect.send_request": (
        "Send a connection request",
        "Sending your connection request to {who}.",
    ),
    "people.profile.connect": (
        "Send a connection request",
        "Sending your connection request to {who}.",
    ),
    "connect.accept_request": (
        "Accept a connection request",
        "Accepting the connection request from {who}.",
    ),
    "messages.send_direct": ("Send a direct message", "Sending your message to {who}."),
    "circle_chat.send": ("Send a message to a circle", "Sending your message to {who}."),
    "advisor_reviews.create": ("Send a request to an advisor", "Sending your request to {who}."),
    "profile.support.submit_message": ("Send a message to support", "Sending your message."),
    "location.send_request": (
        "Ask to see someone's location",
        "Sending your location request to {who}.",
    ),
    "consent.request": ("Ask someone for information", "Sending your request to {who}."),
    "ria.client_workspace.request_access": (
        "Ask for access to a client workspace",
        "Sending your request to {who}.",
    ),
    "location.add_emergency_contact": (
        "Add an emergency contact",
        "Adding {who} to your emergency contacts.",
    ),
}


class CardAnswer(BaseModel):
    """One reading. No field has a default: an incomplete answer is not an answer."""

    model_config = ConfigDict(extra="forbid", strict=True)

    approve: list[int] = Field(max_length=MAX_OPTIONS)
    decline: list[int] = Field(max_length=MAX_OPTIONS)
    general_no: bool
    more: bool
    sure: bool


class Decision(NamedTuple):
    outcome: str  # "answered", "unclear" or "none"
    approve: tuple[int, ...] = ()
    decline: tuple[int, ...] = ()
    more: bool = False


def admit_waiting_card(forwarded: dict[str, Any]) -> dict[str, Any] | None:
    """The one card the app says is waiting, bounded, or nothing.

    Taken out of the screen context so it never becomes saved conversation state. What the app
    sends grants nothing: an action outside the smart-approval tier is dropped here.
    """
    screen = forwarded.get("screenContext")
    raw = screen.pop("waiting_card", None) if isinstance(screen, dict) else None
    if not isinstance(raw, dict):
        return None
    action_id, card_id, options = raw.get("action_id"), raw.get("card_id"), raw.get("options")
    if (
        not isinstance(action_id, str)
        or action_id not in SMART_APPROVAL_ACTIONS
        or action_id not in _CARDS
        or not isinstance(card_id, str)
        or not 0 < len(card_id) <= 256
        or not isinstance(options, list)
        or not 0 < len(options) <= MAX_OPTIONS
    ):
        return None
    names = []
    for option in options:
        name = " ".join(option.split())[:80] if isinstance(option, str) else ""
        # A name is all the gene needs. An address or a phone number never goes to it.
        private = "@" in name or sum(letter.isdigit() for letter in name) >= 7
        names.append("" if private else name)
    return {
        "card_id": card_id,
        "action_id": action_id,
        "options": names,
        "can_pick_some": raw.get("can_pick_some") is True,
        "fresh": raw.get("fresh") is True,
    }


def decide(answer: CardAnswer, count: int, *, can_pick_some: bool = True) -> Decision:
    """Turn one reading into something the app may act on, or into nothing.

    A reading that approves can only stand when it is certain, names options that exist, and
    does not also carry a general no. These rules compare fields; they never read the words.
    """
    approve, decline = tuple(sorted(set(answer.approve))), tuple(sorted(set(answer.decline)))
    if answer.general_no and not approve:
        decline = tuple(range(1, count + 1))  # Nobody was picked, so it is about everyone.
    if not approve and not decline:
        return Decision("none")
    if (
        not answer.sure
        or not all(1 <= number <= count for number in (*approve, *decline))
        or set(approve) & set(decline)
        or (approve and answer.general_no)
        # A card that is sent as a whole cannot be answered in part.
        or (not can_pick_some and count not in (len(approve), len(decline)))
    ):
        return Decision("unclear")
    return Decision("answered", approve, decline, answer.more)


def approves_only_by_leaving_out(message: str, options: list[str], decision: Decision) -> bool:
    """True when the people approved are just whoever was not named as left out.

    "No, skip Jhumma, connect" can mean everyone else, or nobody. A model picks one or the
    other from run to run, so this is settled here: naming only who to leave out is never
    enough to send to the rest. It compares the message with the names on the card and knows
    no other words. One then asks, and the answer to that settles it.
    """
    if not decision.approve or not decision.decline:
        return False
    names = [set(re.findall(r"\w{2,}", name.casefold())) for name in options]
    said = re.findall(r"\w{2,}", message.casefold())

    def named(number: int, *, only_theirs: bool) -> bool:
        words = names[number - 1]
        if only_theirs:  # A name two people share does not say which one is wanted.
            words = words.difference(*(other for n, other in enumerate(names, 1) if n != number))
        return any(get_close_matches(word, said, n=1, cutoff=0.75) for word in words)

    return any(named(number, only_theirs=False) for number in decision.decline) and not any(
        named(number, only_theirs=True) for number in decision.approve
    )


def _last_reply(context: Any) -> str | None:
    """One's previous reply, only when it was written without reading anything else.

    After a tool result the reply can repeat text from an email or a document, so it is left
    out and the gene is told that something else was said.
    """
    events = getattr(getattr(context, "session", None), "events", None) or []
    current = getattr(context, "invocation_id", None)
    earlier = [event for event in events if getattr(event, "invocation_id", None) != current]
    if not earlier:
        return ""
    said: list[str] = []
    for event in earlier:
        if event.invocation_id != earlier[-1].invocation_id:
            continue
        if any(call.name not in _OWN_WORDS_TOOLS for call in event.get_function_responses()):
            return None
        if event.author == "user" or getattr(event, "partial", False):
            continue
        said += [
            part.text
            for part in getattr(event.content, "parts", None) or ()
            if part.text and not part.thought
        ]
    return "".join(said).strip()[-_MAX_REPLY_CHARS:]


async def _ask(context: Any, request: dict[str, Any]) -> CardAnswer:
    """One reading by the gene, on the owner's own admitted model."""
    from hushh_mcp.hushh_adk.manifest import ManifestLoader
    from hushh_mcp.hushh_adk.single_turn import build_single_turn_agent, run_single_turn
    from hushh_mcp.one_adk.request_secrets import resolve_request_secret

    model = await context._invocation_context.agent.canonical_model_async(context)
    manifest = ManifestLoader.load(
        str(Path(__file__).resolve().parents[1] / "agents/one/agent.yaml")
    )
    gene = next(item for item in manifest.subagents if item.id == GENE_ID)
    result = await run_single_turn(
        build_single_turn_agent(gene, output_schema=CardAnswer, model=model),
        prompt_parts=json.dumps(request, ensure_ascii=False),
        user_id=str(context.state.get(STATE_USER_ID) or ""),
        consent_token=resolve_request_secret(context.state.get("hussh:consent_token")),
        timeout_seconds=TIMEOUT_SECONDS,
    )
    return CardAnswer.model_validate(result)


def _names(options: list[str], numbers: tuple[int, ...]) -> str:
    chosen = [options[number - 1] for number in numbers]
    if not all(chosen):
        return "them"
    return chosen[0] if len(chosen) == 1 else f"{', '.join(chosen[:-1])} and {chosen[-1]}"


def _reading(options: list[str], decision: Decision) -> str:
    return (
        f" They may mean yes for {_names(options, decision.approve)}, leaving out "
        f"{_names(options, decision.decline)}. Ask exactly that, with those names."
    )


def _reply(card: dict[str, Any], decision: Decision) -> str:
    """One's whole reply when the message only answered the card. The app adds the result."""
    options, lines = card["options"], []
    if decision.approve:
        lines.append(_CARDS[card["action_id"]][1].format(who=_names(options, decision.approve)))
    if decision.decline:
        lines.append(
            f"Leaving {_names(options, decision.decline)} out."
            if len(decision.decline) < len(options)
            else "Okay, I won't."
        )
    return " ".join(lines)


async def answer_waiting_card(callback_context: Any) -> types.Content | None:
    """Before One runs: settle the waiting card if the owner's message answers it.

    A message that only answers the card ends the turn here, so it costs one small model call.
    With anything else in it, One runs as usual and is told what was already settled. With no
    card waiting this returns at once.
    """
    from hushh_mcp.agents.calendar.request_scope import current_user_messages

    state = callback_context.state
    card = state.get(STATE_WAITING_CARD)
    if (
        not isinstance(card, dict)
        or state.get(STATE_CONNECTOR_CONTINUATION)
        or wants_taps(callback_context)
        or not owner_typed_turn_untainted(callback_context)
    ):
        return None
    message = "\n".join(current_user_messages(callback_context)).strip()
    if not message or len(message) > _MAX_MESSAGE_CHARS:
        return None
    does = _CARDS[card["action_id"]][0]
    check = ""
    started = time.monotonic()
    try:
        reading = await _ask(
            callback_context,
            {
                "card": {
                    "does": does,
                    "options": {
                        str(n): name or f"Option {n}" for n, name in enumerate(card["options"], 1)
                    },
                    "came_with_last_reply": card["fresh"],
                },
                # None means the reply was about something the gene may not see.
                "last_reply": _last_reply(callback_context),
                "owner": message,
            },
        )
        decision = decide(reading, len(card["options"]), can_pick_some=card["can_pick_some"])
        if approves_only_by_leaving_out(message, card["options"], decision):
            check = _reading(card["options"], decision)
            decision = Decision("unclear")
    except Exception as error:  # noqa: BLE001 - any failure leaves the card for a tap
        logger.warning("one.card_answer outcome=failed error=%s", type(error).__name__)
        decision = Decision("failed")
    logger.info(
        "one.card_answer outcome=%s more=%s elapsed_ms=%d",
        decision.outcome,
        decision.more,
        (time.monotonic() - started) * 1000,
    )
    if decision.outcome != "answered":
        state[STATE_CARD_ANSWER] = {"outcome": decision.outcome, "does": does, "check": check}
        return None
    state[ANSWER_DIRECTIVE] = {
        "kind": "action",
        "payload": {
            "actionId": ACTION_ID,
            "slots": {
                "cardId": card["card_id"],
                "approve": list(decision.approve),
                "decline": list(decision.decline),
                "more": decision.more,
            },
        },
    }
    reply = _reply(card, decision)
    if decision.more:
        state[STATE_CARD_ANSWER] = {"outcome": "answered", "does": does, "reply": reply}
        return None
    return types.Content(role="model", parts=[types.Part(text=reply)])


_NOTES = {
    "answered": "The owner's message also answered it, and the app is acting on that now: "
    '"{reply}" Do not ask about it, propose it again, or say it is finished. Mention it in a '
    "few words, then do everything else their message asks. If an earlier request of theirs was "
    "waiting for this, carry on with that too.",
    "unclear": "The owner's message may be about it, but it was not clear enough to act on, so "
    "nothing was done. Ask one short question to settle it, or say they can use the button. "
    "Never say it was sent or cancelled.{check}",
    "failed": "It could not be told in time whether the owner's message answers it, so nothing "
    "was done. If it does, say so and ask them to tap the button. Do not propose it again.",
    "none": "It stays there. Answer the owner's message as usual. Do not propose the same thing "
    "again, and do not say it was sent or cancelled.",
}


def card_answer_instruction(state_getter: Any) -> str:
    """What One is told about the card this turn, or "" when none was waiting."""
    answer = state_getter(STATE_CARD_ANSWER) if callable(state_getter) else None
    if not isinstance(answer, dict) or answer.get("outcome") not in _NOTES:
        return ""
    note = _NOTES[answer["outcome"]].format(
        reply=answer.get("reply", ""), check=answer.get("check", "")
    )
    return f"\n\nCARD ON THE OWNER'S SCREEN ({answer['does']}): {note}"


__all__ = [
    "ACTION_ID",
    "ANSWER_DIRECTIVE",
    "GENE_ID",
    "STATE_CARD_ANSWER",
    "STATE_WAITING_CARD",
    "CardAnswer",
    "Decision",
    "admit_waiting_card",
    "answer_waiting_card",
    "card_answer_instruction",
    "decide",
]
