"""The cards that still wait on the owner, read back from this chat's encrypted events.

One's words and the card they point at live in the same stored turn, so a reload, a
relock or a dropped stream can always put the card back. The payload is the one the live
stream sent, projected by the same functions, and it restores a review, never a decision:
the owner still taps, and every action checks access again before it runs.

A card that was offered but cannot be read restores without a payload. That tells the app
to offer it again instead of leaving words that point at nothing.
"""

from __future__ import annotations

import json
import re
from typing import Any
from uuid import NAMESPACE_URL, uuid5

from hushh_mcp.one_adk.file_schedule_proposal import (
    FILE_SCHEDULE_TOOL,
    file_schedule_proposal_from_result,
)
from hushh_mcp.one_adk.goal_plan_proposal import (
    GOAL_PLAN_TOOL,
    SAVED_GOALS_TOOL,
    goal_plan_proposal_from_result,
)
from hushh_mcp.one_adk.pod_schedule_proposal import (
    POD_SCHEDULE_CONTROL_TOOL,
    POD_SCHEDULE_TOOL,
    pod_schedule_control_from_result,
    pod_schedule_proposal_from_result,
)

APP_ACTION_CARD = "app_action"
MAIL_DRAFT_CARD = "mail_draft"
CARD_UNAVAILABLE = "card_unavailable"
_CONNECT_ACTION = "connect.send_request"
_MESSAGE_ACTION = "messages.send_direct"
_OFFERED = frozenset({"proposal_ready", "workspace_requested", "review_requested"})
_CALL_ID = re.compile(r"[A-Za-z0-9_.:-]{1,200}")
_GOAL_TOOLS = frozenset({GOAL_PLAN_TOOL, SAVED_GOALS_TOOL})
_MAIL_DRAFT_TOOLS = frozenset(
    {
        "open_gmail_email_draft",
        "open_gmail_reply_draft",
        "open_gmail_forward_draft",
        "open_gmail_information_request_reply",
    }
)

_PROJECTIONS = {
    GOAL_PLAN_TOOL: goal_plan_proposal_from_result,
    SAVED_GOALS_TOOL: lambda result: goal_plan_proposal_from_result(result, workspace=True),
    POD_SCHEDULE_TOOL: pod_schedule_proposal_from_result,
    POD_SCHEDULE_CONTROL_TOOL: pod_schedule_control_from_result,
    FILE_SCHEDULE_TOOL: file_schedule_proposal_from_result,
}
ACTION_CARD_TOOLS = frozenset(_PROJECTIONS)


def _result(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        return {}
    inner = raw.get("result")
    return inner if isinstance(inner, dict) else raw


def action_card_id(call_id: Any, event_id: Any, tool: str) -> str:
    """One stable id for a card, the same live and after every reload.

    The app saves a goal under this id, so a restored card can never save a second goal.
    """
    source = call_id if isinstance(call_id, str) and _CALL_ID.fullmatch(call_id) else event_id
    return str(uuid5(NAMESPACE_URL, f"hussh:chat-card:{tool}:{source}"))


def action_card(response: Any, event_id: Any) -> dict[str, Any] | None:
    """One proposal tool result as a card, or None when it never offered one."""
    project = _PROJECTIONS.get(getattr(response, "name", None) or "")
    if project is None:
        return None
    payload = project(response.response)
    if payload is None and _result(response.response).get("status") not in _OFFERED:
        return None
    return {
        "id": action_card_id(response.id, event_id, response.name),
        "tool": response.name,
        "payload": payload,
    }


def _replaces(held: dict[str, Any], card: dict[str, Any]) -> bool:
    """A turn shows one card of a kind. One may refine a goal draft after a lookup."""
    if held["payload"] is None:
        return True
    payload = card["payload"] or {}
    return held["tool"] == card["tool"] == GOAL_PLAN_TOOL and bool(
        payload.get("clarification") or payload.get("steps")
    )


def _app_card(directive: dict[str, Any]) -> tuple[str, dict[str, Any]] | None:
    """The card, and what makes it the same one: a reply shows each prepared action once."""
    payload = directive["payload"]
    action = payload.get("actionId")
    if not isinstance(action, str) or payload.get("needsConfirmation") is not True:
        return None
    # One connection card holds everyone the reply found, so a later lookup replaces it.
    asked = {} if action == _CONNECT_ACTION else {**payload}
    for prepared in ("proposalId", "clientMessageId"):
        asked.pop(prepared, None)
    # Safe to show live again only when doing it twice changes nothing: the same person is asked
    # once, and a message sent again under its own id returns the one already sent. Any other
    # action is prepared afresh when the owner asks for it.
    repeats = action == _CONNECT_ACTION or bool(
        action == _MESSAGE_ACTION and payload.get("clientMessageId")
    )
    return json.dumps([action, asked], sort_keys=True), {
        "id": directive["id"],
        "tool": APP_ACTION_CARD,
        "payload": directive if repeats else None,
    }


def _record(directive: dict[str, Any]) -> dict[str, Any]:
    """Retain display order for outcomes without restoring execution slots."""
    payload = directive["payload"]
    slots = payload.get("slots") if payload.get("actionId") == _CONNECT_ACTION else None
    people = slots.get("people") if isinstance(slots, dict) else None
    names = [
        row["name"] if isinstance(row, dict) and isinstance(row.get("name"), str) else ""
        for row in (people[:10] if isinstance(people, list) else [])
    ]
    return {"id": directive["id"], "tool": "app_record", "payload": {"names": names}}


def turn_action_cards(
    events: list[Any], *, latest: bool, include_records: bool = False
) -> list[dict[str, Any]]:
    """The cards one stored turn offered.

    A goal draft waits on its own reply for as long as the owner likes. Every other card
    comes back for the newest reply only, so an old button can never reach someone the
    owner has just left out.
    """
    from hushh_mcp.one_adk.native_chat_output import client_directives, unshown_card

    held: dict[str, dict[str, Any]] = {}
    prepared: dict[str, dict[str, Any]] = {}
    unshown: dict[str, Any] | None = None
    for event in events:
        if getattr(event, "partial", None) is True or getattr(event, "author", None) == "user":
            continue
        for part in getattr(getattr(event, "content", None), "parts", None) or []:
            response = getattr(part, "function_response", None)
            if response is None:
                continue
            if latest and response.name in _MAIL_DRAFT_TOOLS:
                if _result(response.response).get("status") == "draft_opened":
                    # Mail text never leaves the turn that wrote it, so only the fact returns.
                    call_id = response.id if isinstance(response.id, str) else ""
                    if _CALL_ID.fullmatch(call_id):
                        held[f"mail:{call_id}"] = {
                            "id": call_id,
                            "tool": MAIL_DRAFT_CARD,
                            "payload": None,
                        }
                continue
            card = action_card(response, getattr(event, "id", None))
            if card is None or (not latest and card["tool"] != GOAL_PLAN_TOOL):
                continue
            if card["tool"] == SAVED_GOALS_TOOL and card["payload"]:
                # What ran by itself ran in its own turn. History only shows the saved items.
                workspace = {**card["payload"]["workspace"]}
                workspace.pop("runs_now", None)
                card = {**card, "payload": {**card["payload"], "workspace": workspace}}
            kind = "goal" if card["tool"] in _GOAL_TOOLS else "schedule"
            if (card["payload"] or {}).get("status") == "save_requested":
                # Saved in that turn. Its receipt is the record, not another card.
                held.pop(kind, None)
            elif kind not in held or _replaces(held[kind], card):
                held[kind] = card
        if (latest or include_records) and getattr(event, "actions", None):
            for directive in client_directives(event):
                if app := _app_card(directive):
                    prepared.pop(app[0], None)
                    prepared[app[0]] = app[1] if latest else _record(directive)
            if latest and not prepared and unshown_card(event) == APP_ACTION_CARD:
                unshown = {
                    "id": action_card_id(None, getattr(event, "id", None), APP_ACTION_CARD),
                    "tool": APP_ACTION_CARD,
                    "payload": None,
                }
    return [*held.values(), *(prepared.values() or ([unshown] if unshown else []))]


__all__ = [
    "ACTION_CARD_TOOLS",
    "APP_ACTION_CARD",
    "CARD_UNAVAILABLE",
    "MAIL_DRAFT_CARD",
    "action_card",
    "action_card_id",
    "turn_action_cards",
]
