"""Whether something One worked on really happened.

A meeting, email, connection request or location share goes through stages. It is talked
about, waits on a question, is drafted for review, is called off, or is done. Only a
receipt from the tool that carried it out makes it done. A draft that later looks like a
booking is how One once "remembered" a meeting nobody had confirmed.

The stage comes from tool calls and their results, never from what One said. Memory,
summaries and the owner's other chats ask here before they keep a turn:

- an unfinished action stays in its own chat and is never saved for other chats;
- inside its own chat it is summarised with its stage beside it;
- a done action keeps its receipt;
- anything One wrote that says an action happened is refused without a receipt, when memory
  is written and again when it is recalled (``recallable``). The tool calls that would prove
  it unfinished may be gone by then, so a missing receipt is enough to refuse.
"""

from __future__ import annotations

import re
from collections.abc import Iterable
from typing import Any, Literal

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
                areas[area] = _stage(name, getattr(answer, "response", None))
    return found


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


def lasting_events(events: list[Any]) -> list[Any]:
    """The events other chats may remember: nothing about an action that never happened.

    A turn with an unfinished action is left out whole. So are One's own later replies until
    the action is done, because they still talk about the draft. The owner's other messages
    are always kept.

    Give it the whole chat, never only the newest turns: an earlier draft is what shows that a
    later "it's scheduled" is not true. When that draft is gone, the claim itself is refused.
    """
    stages = _area_stages(events)
    receipts = receipt_turns(events)
    kept: list[Any] = []
    unfinished = False
    for event in events:
        turn = str(getattr(event, "invocation_id", "") or "")
        author = getattr(event, "author", None)
        if turn in stages:
            unfinished = turn not in receipts
            if unfinished:
                continue
        elif unfinished and author != "user":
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
    "PAST_ACTIONS_RULE",
    "Stage",
    "claims_action_happened",
    "lasting_events",
    "recallable",
    "receipt_turns",
    "stage_note",
    "turn_stages",
]
