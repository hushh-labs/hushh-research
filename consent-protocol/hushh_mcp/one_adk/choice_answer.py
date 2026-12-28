"""What the owner's own words do to the people and addresses One offered them.

Words are read by meaning, by the ``one_choice_answer`` gene. Nothing here looks for a yes, a no
or any other word, so an answer works in any language, slang or spelling.

The code around it decides what an answer can do. Only something shown to the owner in an earlier
turn is an offer, the gene can only pick from those numbers, and it is given a hint of an address,
never the address. A reading that is late, unsure or contradicts itself settles nobody, and One
asks once more. What is taken opens a draft or a card. Sending still needs its own tap.

A message is read once, however many tools ask. When it follows something One just offered or
asked, the reading starts with the turn, beside One's own first step, so it adds no wait.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import time
from collections.abc import Hashable, Iterable
from pathlib import Path
from typing import Any, Literal, NamedTuple

from pydantic import BaseModel, ConfigDict, Field

from hushh_mcp.one_adk.connector_continuation import STATE_CONNECTOR_CONTINUATION
from hushh_mcp.one_adk.email_draft_recipients import _usable_address

logger = logging.getLogger(__name__)

GENE_ID = "one_choice_answer"
TIMEOUT_SECONDS = 15.0
# Most answers take two to five seconds. A rare call hangs, so a second one starts beside it.
SECOND_CALL_AFTER_SECONDS = 5.0
MAX_OFFERS = 40
_OFFERED = ("choices", "directory_matches", "suggestions", "past_addresses")
USE_ANOTHER = "Use a different address"
# Told to One beside the buttons, in place of the words about numbering.
ASK_WITH_BUTTONS = (
    "The app shows each choice in next_steps as a button under your reply. Ask which one in one "
    "short sentence, and do not number, list or repeat the choices or add a next steps line. "
)
_MAX_MESSAGE_CHARS = 4_000
_MAX_REPLY_CHARS = 1_200
_MAX_READINGS = 256

QuestionKind = Literal["leave_out", "new_meeting", "invite"]


class ChoiceAnswer(BaseModel):
    """One reading. No field has a default: an incomplete answer is not an answer."""

    model_config = ConfigDict(extra="forbid", strict=True)

    takes: list[int] = Field(max_length=MAX_OFFERS)
    points: list[str] = Field(max_length=MAX_OFFERS)
    question: Literal["yes", "no", "none"]
    only_time: bool
    separate: bool
    called_off: bool
    sure: bool


class Offer(NamedTuple):
    """One person or address the owner was shown. ``key`` is how the caller knows it again.

    ``address`` only tells whether two offers are one mailbox. The gene never gets it.
    """

    key: Hashable
    said: str  # The name the owner asked for.
    name: str
    turn: str
    mailbox: str = ""
    source: str = ""
    number: int = 0
    role: str = ""
    address: str = ""


class Question(NamedTuple):
    kind: QuestionKind
    names: tuple[str, ...]
    turn: str


class Open(NamedTuple):
    """Everything one place in the chat is waiting for the owner to settle."""

    offers: tuple[Offer, ...] = ()
    question: Question | None = None
    waiting: str = ""  # What is prepared and not confirmed, in plain words.
    turns: tuple[str, ...] = ()  # The turns that left something open.


class Reading(NamedTuple):
    """What one message settles. An empty reading settles nothing."""

    taken: frozenset[Hashable] = frozenset()
    points: tuple[str, ...] = ()
    question: Literal["yes", "no", "none"] = "none"
    asked: Question | None = None
    only_time: bool = False
    separate: bool = False
    called_off: bool = False

    def took(self, key: Hashable) -> bool:
        return key in self.taken

    def answers(self, kind: QuestionKind, answer: Literal["yes", "no"]) -> bool:
        return self.asked is not None and self.asked.kind == kind and self.question == answer


NOTHING = Reading()
# This process's readings by message, so every tool in a turn waits for the same one.
_READINGS: dict[str, asyncio.Task[Reading]] = {}


def last_reply(context: Any) -> str:
    """What One said in the turn before the owner's newest message."""
    events = getattr(getattr(context, "session", None), "events", None) or []
    turn = previous_turn(context)
    return "\n".join(
        str(getattr(part, "text", None) or "")
        for event in events
        if turn
        and getattr(event, "author", None) != "user"
        and getattr(event, "invocation_id", None) == turn
        and not getattr(event, "partial", False)
        for part in getattr(getattr(event, "content", None), "parts", None) or ()
        if not getattr(part, "thought", False)
    ).strip()


def previous_turn(context: Any) -> str:
    """The turn of the owner's message before this one."""
    from hushh_mcp.agents.calendar.request_scope import _extract_user_content_text

    current = getattr(context, "invocation_id", None)
    for event in reversed(getattr(getattr(context, "session", None), "events", None) or []):
        if (
            getattr(event, "author", None) == "user"
            and getattr(event, "invocation_id", None) != current
            and _extract_user_content_text(getattr(event, "content", None))
        ):
            return str(getattr(event, "invocation_id", "") or "")
    return ""


def request_for(
    owner: str,
    last_reply: str | None,
    offers: list[dict[str, Any]],
    question: dict[str, Any] | None = None,
    waiting: str | None = None,
) -> dict[str, Any]:
    """What the gene reads: the owner's words, and only names and hints of what was offered."""
    return {
        "owner": owner[:_MAX_MESSAGE_CHARS],
        "last_reply": None if last_reply is None else last_reply[-_MAX_REPLY_CHARS:],
        "offers": {str(number): offer for number, offer in enumerate(offers, 1)},
        "question": question,
        "waiting": waiting,
    }


async def _ask(context: Any, request: dict[str, Any]) -> ChoiceAnswer:
    """One reading. The gene has no tools, so asking a slow or failed call again changes nothing."""
    started = time.monotonic()
    calls = [asyncio.create_task(_call(context, request, TIMEOUT_SECONDS))]
    try:
        await asyncio.wait(calls, timeout=SECOND_CALL_AFTER_SECONDS)
        if not calls[0].done() or calls[0].exception() is not None:
            left = max(1.0, TIMEOUT_SECONDS - (time.monotonic() - started))
            calls.append(asyncio.create_task(_call(context, request, left)))
        failure: Exception | None = None
        for answer in asyncio.as_completed(calls):
            try:
                return await answer
            except Exception as error:  # noqa: BLE001 - the other call may still answer
                failure = error
        raise failure or RuntimeError("no reading")
    finally:
        for call in calls:
            call.cancel()


async def _call(context: Any, request: dict[str, Any], timeout_seconds: float) -> ChoiceAnswer:
    """One call to the gene, on the owner's own admitted model."""
    from hushh_mcp.hushh_adk.manifest import ManifestLoader
    from hushh_mcp.hushh_adk.single_turn import build_single_turn_agent, run_single_turn
    from hushh_mcp.one_adk.request_secrets import resolve_request_secret

    model = await context._invocation_context.agent.canonical_model_async(context)
    manifest = ManifestLoader.load(
        str(Path(__file__).resolve().parents[1] / "agents/one/agent.yaml")
    )
    gene = next(item for item in manifest.subagents if item.id == GENE_ID)
    result = await run_single_turn(
        build_single_turn_agent(gene, output_schema=ChoiceAnswer, model=model),
        prompt_parts=json.dumps(request, ensure_ascii=False),
        user_id=str(context.state.get("hussh:user_id") or ""),
        consent_token=resolve_request_secret(context.state.get("hussh:consent_token")),
        timeout_seconds=timeout_seconds,
    )
    return ChoiceAnswer.model_validate(result)


def _grouped(offers: Iterable[Offer]) -> list[tuple[dict[str, Any], set[Hashable]]]:
    """Each choice once. One mailbox can be a suggestion and also what One just asked about."""
    rows: dict[tuple[str, ...], tuple[dict[str, Any], set[Hashable]]] = {}
    for one in offers:
        whose = (one.address,) if one.address else (one.name, one.mailbox)
        same = tuple(part.casefold() for part in (one.said, *whose))
        view, keys = rows.setdefault(same, ({"for": one.said, "name": one.name}, set()))
        view["name"] = max(view["name"], one.name, key=len)
        keys.add(one.key)
        for field, value in (
            ("mailbox", one.mailbox),
            ("from", one.source),
            ("role", one.role),
            ("shown_as", one.number),
        ):
            if value:
                view.setdefault(field, value)
    # A contact search and a guest list can show the same contact, one without its address.
    seen: dict[tuple[Any, ...], tuple[dict[str, Any], set[Hashable]]] = {}
    for view, keys in rows.values():
        looks = tuple(
            str(view.get(field) or "").casefold()
            for field in ("for", "name", "mailbox", "shown_as")
        )
        first, held = seen.setdefault(looks, (view, keys))
        held |= keys
        first.update({field: value for field, value in view.items() if field not in first})
    return list(seen.values())[:MAX_OFFERS]


def _label(view: dict[str, Any]) -> str:
    """One choice on a button, or nothing when its name could be read as more than a name.

    A tap sends these words as the owner's own, and a name can come from someone else's email.
    """
    from hushh_mcp.agents.calendar.open_times import plain_name

    name = plain_name(str(view["name"]))
    return ", ".join(part for part in (name, view.get("mailbox")) if part) if name else ""


def _use_label(view: dict[str, Any]) -> str:
    """The button that takes the only address found."""
    return f"Use {view['mailbox']}" if view.get("mailbox") else ""


def choice_buttons(context: Any, offers: Iterable[Offer]) -> list[dict[str, str]]:
    """These choices as buttons, or none when a button could not say which one it means."""
    from hushh_mcp.one_adk.follow_up_suggestions import MAX_NEXT_STEPS, normalize_next_steps

    if context.state.get("temp:one_execution_surface") != "typed_chat":
        return []
    offers = list(offers)
    views = [view for view, _ in _grouped(offers)]
    if len({(one.said, one.address) for one in offers if one.address}) > len(views):
        return []  # Two addresses that look the same became one choice.
    if len(views) == 1:
        labels = [_use_label(views[0]), USE_ANOTHER]
    else:
        labels = [_label(view) for view in views]
    if not 2 <= len(labels) <= MAX_NEXT_STEPS or not all(labels):
        return []
    steps = normalize_next_steps(labels, label_is_message=True)
    # Two choices that look the same, or one that cannot be shown, leave the whole list to One.
    return [{"label": s["label"]} for s in steps] if len(steps) == len(labels) else []


def without_numbers(person: dict[str, Any]) -> dict[str, Any]:
    """One person's facts for One when the choices are on buttons, so it has no number to say."""
    return {
        key: [
            {k: v for k, v in row.items() if k != "number"} if isinstance(row, dict) else row
            for row in value
        ]
        if key in _OFFERED and isinstance(value, list)
        else value
        for key, value in person.items()
    }


def _tapped(
    owner: str, grouped: list[tuple[dict[str, Any], set[Hashable]]]
) -> set[Hashable] | None:
    """The one choice whose button says exactly the owner's whole message."""
    said = " ".join(owner.split()).casefold()
    found = [
        keys
        for view, keys in grouped
        if said in {label.casefold() for label in (_label(view), _use_label(view)) if label}
    ]
    return found[0] if len(found) == 1 else None


def _settled(answer: ChoiceAnswer, keys: list[set[Hashable]], owner: str, asked: Any) -> Reading:
    """What one reading may settle. These rules compare fields; they never read the words."""
    takes = set(answer.takes)
    if (
        not answer.sure
        or not all(1 <= number <= len(keys) for number in takes)
        or (takes and (answer.only_time or answer.called_off))
    ):
        return NOTHING
    said = " ".join(owner.casefold().split())
    question = answer.question if asked is not None else "none"
    return Reading(
        taken=frozenset(key for number in takes for key in keys[number - 1]),
        points=tuple(p for p in answer.points if p and " ".join(p.casefold().split()) in said),
        question=question,
        asked=asked,
        only_time=answer.only_time,
        separate=answer.separate,
        # A no to what One just asked settles that question. The rest stays as it was.
        called_off=answer.called_off and question == "none",
    )


async def _read(
    context: Any,
    owner: str,
    reply: str | None,
    offers: Iterable[Offer],
    question: Question | None = None,
    waiting: str = "",
) -> Reading:
    grouped = _grouped(offers)
    views, keys = [view for view, _ in grouped], [keys for _, keys in grouped]
    reply_number = owner.strip(" #.")
    shown = (
        [
            found
            for view, found in grouped
            if view.get("shown_as") is not None and str(view.get("shown_as")) == reply_number
        ]
        if reply_number.isdecimal()
        else []
    )
    if len(shown) == 1:  # The whole reply is a number beside one choice.
        return Reading(taken=frozenset(shown[0]), points=(owner.strip(),))
    if (tapped := _tapped(owner, grouped)) is not None:
        return Reading(taken=frozenset(tapped), points=(owner.strip(),))
    if _usable_address(owner) == owner.casefold():  # Or one address, which speaks for itself.
        return Reading(points=(owner,))
    asked = {"asks": question.kind, "about": list(question.names)} if question else None
    started, reading, outcome = time.monotonic(), NOTHING, "read"
    try:
        answer = await _ask(context, request_for(owner, reply, views, asked, waiting or None))
        reading = _settled(answer, keys, owner, question)
        outcome = "read" if reading is not NOTHING else "unsure"
    except Exception as error:  # noqa: BLE001 - no reading settles nobody, and One asks again
        outcome = f"unread_{type(error).__name__}"
    logger.info(
        "one.choice_answer outcome=%s offers=%d taken=%d question=%s elapsed_ms=%d",
        outcome,
        len(views),
        len(reading.taken),
        reading.question,
        (time.monotonic() - started) * 1000,
    )
    return reading


def _open(context: Any) -> Open:
    """Everything the owner's newest message could be answering, from earlier turns only."""
    from hushh_mcp.agents.calendar.guest_review import open_choices as calendar
    from hushh_mcp.one_adk.email_recipient_offer import open_choices as mail
    from hushh_mcp.one_adk.people_offers import open_choices as people

    owner = str(context.state.get("hussh:user_id") or "")
    turn = str(getattr(context, "invocation_id", "") or "")
    found = [calendar(context), mail(context, owner), people(context, owner)]
    return Open(
        offers=tuple(one for part in found for one in part.offers if one.turn != turn),
        question=next((part.question for part in found if part.question), None),
        waiting=next((part.waiting for part in found if part.waiting), ""),
        turns=tuple(one for part in found for one in part.turns if one and one != turn),
    )


def _message(context: Any) -> str:
    from hushh_mcp.agents.calendar.request_scope import current_user_messages

    return "\n".join(current_user_messages(context)).strip()


def _key(context: Any, message: str) -> str:
    return hashlib.sha256(
        json.dumps(
            [
                str(context.state.get("hussh:user_id") or ""),
                str(context.state.get("hussh:conversation_id") or ""),
                str(getattr(getattr(context, "session", None), "id", "") or ""),
                str(getattr(context, "invocation_id", "") or ""),
                message,
            ]
        ).encode()
    ).hexdigest()


def _start(context: Any, *, only_if_just_asked: bool = False) -> asyncio.Task[Reading] | None:
    message = _message(context)
    state = context.state
    if (
        not message
        or state.get("temp:one_execution_surface") != "typed_chat"
        or state.get(STATE_CONNECTOR_CONTINUATION)
    ):
        return None
    key = _key(context, message)
    if (task := _READINGS.get(key)) is not None:
        return task
    held = _open(context)
    if not (held.offers or held.question or held.waiting):
        return None
    if only_if_just_asked and previous_turn(context) not in held.turns:
        return None
    question = held.question
    if question is not None and question.turn != previous_turn(context):
        question = None
    task = asyncio.create_task(
        _read(context, message, last_reply(context), held.offers, question, held.waiting)
    )
    while len(_READINGS) >= _MAX_READINGS:
        _READINGS.pop(next(iter(_READINGS)))
    _READINGS[key] = task
    return task


async def start_reading(callback_context: Any) -> None:
    """Before One runs: begin reading an answer to what One just offered or asked."""
    try:
        _start(callback_context, only_if_just_asked=True)
    except Exception as error:  # noqa: BLE001 - the tool that needs it starts it instead
        logger.info("one.choice_answer outcome=not_started error=%s", type(error).__name__)


async def owner_answer(context: Any) -> Reading:
    """What the owner's newest message settles of everything offered or asked before it."""
    task = _start(context)
    return NOTHING if task is None else await asyncio.shield(task)


async def names_one(context: Any, offers: list[Offer]) -> Reading:
    """Which of these the owner's own request already names, when they were not shown before."""
    return await _read(context, _message(context), None, offers)


async def end_reading(callback_context: Any) -> None:
    """After One answered: let go of this message's reading."""
    task = _READINGS.pop(_key(callback_context, _message(callback_context)), None)
    if task is not None and not task.done():
        task.cancel()


__all__ = [
    "ASK_WITH_BUTTONS",
    "GENE_ID",
    "NOTHING",
    "ChoiceAnswer",
    "Offer",
    "Open",
    "Question",
    "Reading",
    "choice_buttons",
    "end_reading",
    "last_reply",
    "names_one",
    "owner_answer",
    "previous_turn",
    "request_for",
    "start_reading",
    "without_numbers",
]
