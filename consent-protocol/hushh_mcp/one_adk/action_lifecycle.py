"""Whether something One worked on really happened.

A meeting, email, connection request or location share goes through stages. It is talked
about, waits on a question, is drafted for review, is called off, or is done. Only a
receipt from the tool that carried it out makes it done. A draft that later looks like a
booking is how One once "remembered" a meeting nobody had confirmed.

The stage comes from tool calls and their results, never from what One said. Memory,
summaries and the owner's other chats ask here before they keep a turn:

- an unfinished action stays in its own chat. Other chats get only what the owner said about
  themselves beside it, labelled as an unfinished request;
- a card the owner tapped in the app is done once the pod's own log holds its receipt;
- inside its own chat it is summarised with its stage beside it;
- a done action keeps its receipt;
- anything One wrote that says an action happened is refused without a receipt, when memory
  is written and again when it is recalled (``recallable``). The tool calls that would prove
  it unfinished may be gone by then, so a missing receipt is enough to refuse.
"""

from __future__ import annotations

import logging
import re
from calendar import day_name, month_name
from collections.abc import Iterable
from typing import Any, Literal

logger = logging.getLogger(__name__)

Stage = Literal["discussed", "pending_clarification", "draft_prepared", "cancelled", "completed"]

# Tools that prepare an outside action for the owner to confirm, and the area they act in.
_AREAS = {
    "propose_calendar_event": "calendar",
    "propose_calendar_reschedule": "calendar",
    "propose_calendar_cancellation": "calendar",
    "propose_calendar_schedule": "calendar",
    "propose_calendar_booking_link": "calendar",
    "confirm_prepared_calendar_proposal": "calendar",
    "open_calendar_invitation": "calendar",
    "open_gmail_email_draft": "email",
    "open_gmail_reply_draft": "email",
    "open_gmail_forward_draft": "email",
    "open_gmail_information_request_reply": "email",
    "propose_scheduled_gmail_send": "email",
    "propose_location_action": "location",
    "propose_send_message": "message",
    "propose_send_circle_message": "message",
    "propose_information_request": "information_request",
    "propose_document_request": "information_request",
    "propose_drive_share": "sharing",
    "propose_drive_file_share": "sharing",
    "propose_drive_bulk_share": "sharing",
}
# The app's governed actions share one tool, so the action's own id says the area.
_APP_ACTION_TOOL = "propose_app_action"
_APP_AREAS = {"connect": "connections", "location": "location"}
# Opening a screen or looking someone up changes nothing outside the app.
_LOOKING = ("open", "search", "explore", "find", "refresh", "review", "setup", "chat")
# A preparing tool can never report one of these. Only the tool that acted does.
_DONE = frozenset({"confirmed", "executed", "sent", "completed", "created", "shared"})
_CANCELLED = frozenset({"cancelled", "canceled", "withdrawn", "expired"})
_ASKING = frozenset({"input_required", "clarification_required", "needs_clarification"})
_EXECUTORS = frozenset({"confirm_prepared_calendar_proposal"})

# On a tool's saved result: the proposals the pod's own log says the owner's tap carried out.
APP_RECEIPTS = "app_receipts"
# The web app's label for the same thing (use-chat-memory.ts). The memory manager knows it.
UNFINISHED_REQUEST_PREFIX = "[Unfinished request]"

_STAGE_NOTES = {
    "discussed": "talked about only; nothing was prepared or done",
    "pending_clarification": "waiting on a question; nothing was prepared or done",
    "draft_prepared": "prepared for review only; not booked, sent, shared or connected here",
    "cancelled": "called off; nothing was done",
    "completed": "done, with a receipt",
}


# Words that say an outside action already happened. They only ever withhold something One or
# a memory provider wrote, never what the owner said, so a word too many loses a line of One's
# and a word too few is still covered by PAST_ACTIONS_RULE.
_DONE_VERB = (
    r"(?:book|schedule|reschedule|send|invite|share|cancel|confirm)"
    r" (?:ho ga?y[aei]|ho gai|ho chuk[aei]|kar di(?:y[ae]|a)?)"
)
_HAPPENED = re.compile(
    r"(?<!\w)(?:(?:re)?scheduled|(?:pre|re)?booked|(?:re)?sent|e-?mailed|(?:re)?invited"
    r"|completed|confirmed|shared|connected|cancell?ed|went out|set (?:up )?for"
    r"|(?:on|in|to) (?:the|your|their|his|her|my|our) calendar"
    rf"|{_DONE_VERB}|bhej di(?:y[ae]|a)?"
    r"|बुक (?:हो|कर)|शेड्यूल (?:हो|कर)|भेज दि?[यीए]ा?)(?!\w)",
    re.IGNORECASE,
)


def claims_action_happened(text: str) -> bool:
    """Whether these words say a meeting, email, request or share was already carried out."""
    return bool(_HAPPENED.search(" ".join(str(text or "").split())))


def recallable(text: str, *, author: str | None, receipt: bool) -> bool:
    """Whether another chat may be told this. The owner's own words always may.

    Everything else that claims an action happened needs the receipt saved with it. A line
    of unknown origin is treated as One's.
    """
    return receipt or author == "user" or not claims_action_happened(text)


def _parts(event: Any) -> Iterable[Any]:
    return getattr(getattr(event, "content", None), "parts", None) or ()


def _area(name: str, args: Any) -> str:
    if name != _APP_ACTION_TOOL:
        return _AREAS.get(name, "")
    action_id = str((args if isinstance(args, dict) else {}).get("action_id") or "")
    group, _, verb = action_id.partition(".")
    return "" if verb.startswith(_LOOKING) else _APP_AREAS.get(group, "")


def _stage(name: str, response: Any) -> Stage:
    status = str(response.get("status") or "") if isinstance(response, dict) else ""
    if name in _EXECUTORS and status in _DONE:
        return "completed"
    if status in _CANCELLED:
        return "cancelled"
    if status in _ASKING:
        return "pending_clarification"
    if status in {"failed", "refused", "blocked", "runtime_unavailable", "unavailable"}:
        return "discussed"
    return "draft_prepared"


def _area_stages(events: Iterable[Any]) -> dict[str, dict[str, Stage]]:
    """How far each area got in each turn, the most recently touched area last."""
    calls: dict[tuple[str, str], str] = {}
    found: dict[str, dict[str, Stage]] = {}
    for event in events:
        turn = str(getattr(event, "invocation_id", "") or "")
        if not turn:
            continue
        for part in _parts(event):
            if (call := getattr(part, "function_call", None)) is not None:
                name = str(getattr(call, "name", "") or "")
                if area := _area(name, getattr(call, "args", None)):
                    calls[(turn, name)] = area
                    found.setdefault(turn, {}).setdefault(area, "discussed")
            elif (answer := getattr(part, "function_response", None)) is not None:
                name = str(getattr(answer, "name", "") or "")
                area = calls.get((turn, name)) or _AREAS.get(name, "")
                if not area:
                    continue
                # The newest result stands: confirming a draft in the same turn finishes it.
                areas = found.setdefault(turn, {})
                areas.pop(area, None)
                response = getattr(answer, "response", None)
                tapped = (getattr(event, "custom_metadata", None) or {}).get(APP_RECEIPTS) or ()
                areas[area] = (
                    "completed" if _proposal(response) in tapped else _stage(name, response)
                )
    return found


def _proposal(response: Any) -> str:
    return str(response.get("proposal_id") or "") if isinstance(response, dict) else ""


async def with_app_receipts(events: list[Any], *, owner: str) -> list[Any]:
    """The same events, with the drafts the owner carried out by tapping their card marked done.

    A tap on Send or Add to Calendar never passes through the chat. Its receipt is in the pod's
    sealed log, and that is the only thing asked here, never the app or anything One said. When
    the log can't be read the draft stays unfinished.
    """
    prepared = {
        proposal
        for event in events
        for part in _parts(event)
        if (answer := getattr(part, "function_response", None)) is not None
        and getattr(answer, "name", None) in _AREAS
        and (proposal := _proposal(getattr(answer, "response", None)))
    }
    if not prepared:
        return events
    from hushh_mcp.services.pod_action_proposals import pod_action_proposals  # noqa: PLC0415

    try:
        done = await pod_action_proposals().carried_out(owner_id=owner, proposal_ids=prepared)
    except Exception as exc:  # noqa: BLE001 - without its receipt a draft is only a draft
        logger.warning("action_lifecycle.app_receipts_unread kind=%s", type(exc).__name__)
        return events

    def marked(event: Any) -> Any:
        mine = sorted(
            done
            & {
                _proposal(getattr(answer, "response", None))
                for part in _parts(event)
                if (answer := getattr(part, "function_response", None)) is not None
            }
        )
        if not mine:
            return event
        metadata = {**(event.custom_metadata or {}), APP_RECEIPTS: mine}
        return event.model_copy(update={"custom_metadata": metadata})

    return [marked(event) for event in events] if done else events


def turn_stages(events: Iterable[Any]) -> dict[str, tuple[str, Stage]]:
    """Each turn that touched an outside action, with its area and how far it got."""
    return {turn: list(areas.items())[-1] for turn, areas in _area_stages(events).items()}


def receipt_turns(events: Iterable[Any]) -> frozenset[str]:
    """The turns whose every outside action was carried out, each with its tool's receipt."""
    return frozenset(
        turn
        for turn, areas in _area_stages(events).items()
        if all(stage == "completed" for stage in areas.values())
    )


def _text(event: Any) -> str:
    return " ".join(str(text) for part in _parts(event) if (text := getattr(part, "text", None)))


def stage_note(stage: Stage, area: str) -> str:
    """The stage in words a summary can carry beside the turn."""
    return f"[{area.replace('_', ' ')} status: {_STAGE_NOTES[stage]}]"


# A plain statement by the owner about themselves, or an ask to remember. The web app has the
# same rule (statesLastingFact in chat-memory-runtime.ts).
_ABOUT_OWNER = re.compile(
    r"\bmy (?:[\w'’.-]+ ){0,4}(?:is|are|was|will be|moved to|changed to|lives? in|works? (?:at|in))\b"
    r"|\b(?:birthday|anniversary) is\b|\bfavou?rite [\w'’-]+ is\b"
    r"|\bi (?:live in|work (?:at|in)|moved to|prefer|love|hate)\b"
    r"|\bi(?:['’]?m| am) (?:\w+ )?(?:allergic|intolerant|vegetarian|vegan|diabetic|coeliac|celiac)\b"
    r"|\b(?:meri|mera|mere) (?:[\w'’.-]+ ){0,4}(?:hai|hain)\b"
    r"|\b(?:please |pls )?remember (?:that|my|i)\b|\byaad rakh",
    re.IGNORECASE,
)
_QUESTION = re.compile(
    r"^(?:what|who|when|where|why|how|which|is|are|do|does|did|can|could|would|should)\b",
    re.IGNORECASE,
)
_SENTENCE = re.compile(r"(?<=[.!?])\s+|\n+")

# Capitalised words that are nobody's name and no plan's title.
_NOT_NAMES = frozenset(
    """the and you your yours for with what which who when where how why can could would should
    that this these they their there here has have had will not yes sure okay done ready add added
    send sent book booked make set move change changed schedule scheduled meet meeting email mail
    invite share ask tell also please let want need got just still today tomorrow tonight morning
    afternoon evening noon calendar google gmail hussh one app tap draft review card all are was
    """.split()
) | {word.casefold() for word in (*day_name, *month_name) if word}


def _owner_facts(text: str) -> str:
    """What the owner said about themselves in a message that also asked for something."""
    return " ".join(
        sentence.strip()
        for sentence in _SENTENCE.split(text)
        if _ABOUT_OWNER.search(sentence)
        and not sentence.strip().endswith("?")
        and not _QUESTION.match(sentence.strip())
    )


def _names(text: str, *, openers: Iterable[str] | None = None) -> set[str]:
    """The capitalised words here, which is how a person or a plan is written.

    Any sentence opens with a capital, so its first word counts only when it is in ``openers``.
    """
    found: set[str] = set()
    for sentence in re.split(r"[.!?:;\n]+", re.sub(r"[*_\"“”()\[\]#>]+", " ", text)):
        for index, word in enumerate(re.findall(r"[^\W\d_]+", sentence)):
            name = word.casefold()
            if len(word) < 3 or not word[0].isupper() or name in _NOT_NAMES:
                continue
            if index or openers is None or name in openers:
                found.add(name)
    return found


def _drafted_names(turn: Iterable[Any]) -> set[str]:
    """Who and what an unfinished turn was about, from what the owner and One said in it."""
    lines = [(getattr(event, "author", None), _text(event)) for event in turn]
    owner = {
        word.casefold()
        for author, text in lines
        if author == "user"
        for word in re.findall(r"[^\W\d_]+", text)
    }
    return set().union(
        *(_names(text, openers=() if author == "user" else owner) for author, text in lines)
    )


def _unfinished_fact(event: Any) -> Any | None:
    """The owner's message cut down to its facts and labelled, or None when it holds none."""
    facts = _owner_facts(_text(event))
    if not facts:
        return None
    part = next(part for part in _parts(event) if getattr(part, "text", None))
    labelled = part.model_copy(update={"text": f"{UNFINISHED_REQUEST_PREFIX} {facts}"})
    content = event.content.model_copy(update={"parts": [labelled]})
    return event.model_copy(update={"content": content})


def lasting_events(events: list[Any]) -> list[Any]:
    """The events other chats may remember: nothing about an action that never happened.

    From a turn with an unfinished action only the owner's facts about themselves are kept,
    labelled. One's later replies are kept unless they name who or what the open draft is
    about. The owner's other messages are always kept.

    Give it the whole chat, never only the newest turns: an earlier draft is what shows that a
    later "it's scheduled" is not true. When that draft is gone, the claim itself is refused.
    """
    stages = _area_stages(events)
    receipts = receipt_turns(events)
    turns: dict[str, list[Any]] = {}
    for event in events:
        turns.setdefault(str(getattr(event, "invocation_id", "") or ""), []).append(event)
    kept: list[Any] = []
    drafts: dict[str, set[str]] = {}  # area -> the names in its open drafts
    read: set[str] = set()
    for event in events:
        turn = str(getattr(event, "invocation_id", "") or "")
        author = getattr(event, "author", None)
        if turn in stages:
            if turn not in read:
                read.add(turn)
                for area, stage in stages[turn].items():
                    if stage == "completed":
                        drafts.pop(area, None)
                    else:
                        drafts.setdefault(area, set()).update(_drafted_names(turns[turn]))
            if turn not in receipts:
                if author == "user" and (fact := _unfinished_fact(event)) is not None:
                    kept.append(fact)
                continue
        elif author != "user" and _names(_text(event)) & set().union(*drafts.values()):
            continue
        if recallable(_text(event), author=author, receipt=turn in receipts):
            kept.append(event)
    return kept if len(kept) < len(events) else events


# Beside saved memory, on every turn that has some. Memory written before this rule may
# already hold a draft as if it were booked, so reading it is guarded as well as writing it.
PAST_ACTIONS_RULE = (
    "\nPAST ACTIONS: saved memory and other chats never prove that anything was booked, "
    "scheduled, sent, shared or connected. Say it happened only from a receipt in this chat or a "
    "live read made now. Never bring up an earlier plan, draft or guest list the owner did not "
    "ask about, and never carry its people, title or time into a different request."
)


__all__ = [
    "APP_RECEIPTS",
    "PAST_ACTIONS_RULE",
    "UNFINISHED_REQUEST_PREFIX",
    "Stage",
    "claims_action_happened",
    "lasting_events",
    "recallable",
    "receipt_turns",
    "stage_note",
    "turn_stages",
    "with_app_receipts",
]
