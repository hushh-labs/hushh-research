# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Card-grounded reply reconciliation for Agent One.

Enforces two deterministic output invariants across closing_line and
native_chat_output without relying on English intent heuristics:

1. No duplicate Next Steps or competing follow-up chips:
   - When a blocking approval or review card owns the turn, suppress
     ``suggest_follow_ups`` chips.
   - When ``suggest_follow_ups`` chips ARE emitted, strip redundant trailing
     prose ``Next Steps`` / ``Suggested actions`` / ``- [ ]`` blocks.
2. Zero ghost button instructions:
   - Strip or reconcile UI tap instructions (such as ``Tap Review address``,
     ``Tap Send``, ``Tap Undo``, ``Tap Create public link``) whenever that
     action is NOT present in the turn's emitted directives or
     :class:`CardAffordances.rendered_actions`.
"""

from __future__ import annotations

import re
from collections.abc import Collection, Mapping, Sequence
from typing import Any

from hushh_mcp.one_adk.capability_contract import CardAffordances
from hushh_mcp.one_adk.state_keys import STATE_PENDING_DIRECTIVE

_TRAILING_NEXT_STEPS_HEADING_RE = re.compile(
    r"\n{1,}[ \t]*(?:#{1,6}[ \t]+|\*{2}|__)?"
    r"(?:next\s+steps|suggested\s+(?:actions|next\s+steps|follow[- ]?ups)|recommended\s+next\s+steps)"
    r"[ \t]*:?(?:\*{2}|__)?[ \t]*\n+"
    r"(?:[ \t]*(?:[-*+](?:\s+\[[ xX]\])?|\d+[.)])\s+[^\n]+(?:\n+|$))+\Z",
    re.IGNORECASE,
)
_TRAILING_CHECKLIST_RE = re.compile(
    r"\n{1,}(?:[ \t]*[-*+]\s+\[[ ]\]\s+[^\n]+(?:\n+|$))+\Z",
)

# Canonical UI tap-instruction patterns mapped to the rendered action keys that authorize them.
_ACTION_BUTTON_PATTERNS: tuple[tuple[str, tuple[str, ...], re.Pattern[str]], ...] = (
    (
        "review_address",
        ("review_address",),
        re.compile(
            r"(?:(?<=[.!?\n])[ \t]*|\A)"
            r"(?:please\s+|you\s+can\s+)?(?:tap|click|press|hit|select|use)\s+"
            r"(?:the\s+)?(?:\*{1,2}|[\"'`])?review\s+address(?:\*{1,2}|[\"'`])?"
            r"(?:\s+(?:button|card|below|above))?(?:\s+to\s+[^.!?\n]+)?[.!]?",
            re.IGNORECASE,
        ),
    ),
    (
        "send_request",
        ("send_request",),
        re.compile(
            r"(?:(?<=[.!?\n])[ \t]*|\A)"
            r"(?:please\s+|you\s+can\s+)?(?:tap|click|press|hit|select|use)\s+"
            r"(?:the\s+)?(?:\*{1,2}|[\"'`])?send\s+request(?:\*{1,2}|[\"'`])?"
            r"(?:\s+(?:button|card|below|above))?(?:\s+to\s+[^.!?\n]+)?[.!]?",
            re.IGNORECASE,
        ),
    ),
    (
        "send",
        ("send",),
        re.compile(
            r"(?:(?<=[.!?\n])[ \t]*|\A)"
            r"(?:please\s+|you\s+can\s+)?(?:tap|click|press|hit|select|use)\s+"
            r"(?:the\s+)?(?:\*{1,2}|[\"'`])?send(?:\s+(?:email|message|now))?(?:\*{1,2}|[\"'`])?"
            r"(?:\s+(?:button|card|below|above))?(?:\s+to\s+[^.!?\n]+)?[.!]?",
            re.IGNORECASE,
        ),
    ),
    (
        "undo",
        ("undo",),
        re.compile(
            r"(?:(?<=[.!?\n])[ \t]*|\A)"
            r"(?:please\s+|you\s+can\s+)?(?:tap|click|press|hit|select|use)\s+"
            r"(?:the\s+)?(?:\*{1,2}|[\"'`])?undo(?:\*{1,2}|[\"'`])?"
            r"(?:\s+(?:button|below|above))?(?:\s+(?:if|to)\s+[^.!?\n]+)?[.!]?",
            re.IGNORECASE,
        ),
    ),
    (
        "create_public_link",
        ("create_public_link",),
        re.compile(
            r"(?:(?<=[.!?\n])[ \t]*|\A)"
            r"(?:please\s+|you\s+can\s+)?(?:tap|click|press|hit|select|use)\s+"
            r"(?:the\s+)?(?:\*{1,2}|[\"'`])?create\s+public\s+link(?:\*{1,2}|[\"'`])?"
            r"(?:\s+(?:button|card|below|above))?(?:\s+to\s+[^.!?\n]+)?[.!]?",
            re.IGNORECASE,
        ),
    ),
    (
        "save_draft",
        ("save_draft",),
        re.compile(
            r"(?:(?<=[.!?\n])[ \t]*|\A)"
            r"(?:please\s+|you\s+can\s+)?(?:tap|click|press|hit|select|use)\s+"
            r"(?:the\s+)?(?:\*{1,2}|[\"'`])?save\s+draft(?:\*{1,2}|[\"'`])?"
            r"(?:\s+(?:button|card|below|above))?(?:\s+to\s+[^.!?\n]+)?[.!]?",
            re.IGNORECASE,
        ),
    ),
    (
        "confirm",
        ("confirm", "send", "add_to_calendar", "move_event"),
        re.compile(
            r"(?:(?<=[.!?\n])[ \t]*|\A)"
            r"(?:please\s+|you\s+can\s+)?(?:tap|click|press|hit|select|use)\s+"
            r"(?:the\s+)?(?:\*{1,2}|[\"'`])?(?:confirm|add\s+to\s+calendar|move\s+event)"
            r"(?:\*{1,2}|[\"'`])?"
            r"(?:\s+(?:button|card|below|above))?(?:\s+to\s+[^.!?\n]+)?[.!]?",
            re.IGNORECASE,
        ),
    ),
)

_MAIL_DRAFT_TOOLS = frozenset(
    {
        "open_gmail_email_draft",
        "open_gmail_reply_draft",
        "open_gmail_forward_draft",
        "open_gmail_information_request_reply",
    }
)
_CALENDAR_PROPOSAL_TOOLS = frozenset(
    {
        "propose_calendar_event",
        "propose_calendar_reschedule",
        "propose_calendar_cancellation",
        "propose_calendar_booking_link",
    }
)
_STRUCTURED_REVIEW_TOOLS = frozenset(
    {
        "propose_document_request",
        "propose_information_request",
        "propose_drive_share",
        "propose_drive_bulk_share",
        "propose_send_message",
        "propose_send_circle_message",
        "propose_core_file_edit",
    }
)


def _unwrap_response(raw: Any) -> dict[str, Any] | None:
    if isinstance(raw, Mapping):
        inner = raw.get("result")
        if isinstance(inner, Mapping) and "status" in inner and "status" not in raw:
            return dict(inner)
        return dict(raw)
    return None


def _actions_from_directive_payload(payload: Mapping[str, Any]) -> set[str]:
    actions: set[str] = set()
    action_id = str(payload.get("actionId") or payload.get("type") or "").strip()
    if action_id == "connect.review_address":
        from hushh_mcp.one_adk.address_review import valid

        if payload.get("needsConfirmation") is True and valid(payload.get("slots")):
            actions.add("review_address")
    elif action_id == "connect.send_request":
        from hushh_mcp.one_adk.people_offers import is_card

        if is_card(payload.get("slots")):
            actions.add("send_request")
    elif action_id == "calendar.execute_proposal":
        actions.update({"confirm", "add_to_calendar", "move_event"})
    elif action_id == "location.create_public_link":
        actions.update({"confirm", "create_public_link"})
    elif payload.get("needsConfirmation") is True and action_id:
        actions.add("confirm")
    return actions


def _is_blocking_directive_payload(payload: Mapping[str, Any]) -> bool:
    if payload.get("autoExecute") is True or payload.get("alwaysAllowed") is True:
        return False
    if payload.get("needsConfirmation") is not True:
        return False
    action_id = str(payload.get("actionId") or payload.get("type") or "").strip()
    if not action_id:
        return False
    if action_id == "connect.review_address":
        from hushh_mcp.one_adk.address_review import valid

        return valid(payload.get("slots"))
    if action_id == "connect.send_request":
        from hushh_mcp.one_adk.people_offers import is_card

        return is_card(payload.get("slots"))
    return True


def _actions_and_blocking_from_tool_response(
    tool_name: str, raw_response: Any
) -> tuple[set[str], bool]:
    payload = _unwrap_response(raw_response)
    if payload is None:
        return set(), False

    actions: set[str] = set()
    blocking = False
    status = str(payload.get("status") or "").strip().lower()

    raw_aff = payload.get("card_affordances")
    if isinstance(raw_aff, CardAffordances):
        actions.update(raw_aff.rendered_actions)
        if raw_aff.requires_confirmation and raw_aff.rendered_actions:
            blocking = True
        return actions, blocking
    if isinstance(raw_aff, Mapping):
        rendered = raw_aff.get("rendered_actions")
        if isinstance(rendered, (list, tuple)):
            actions.update(str(a) for a in rendered if isinstance(a, str))
        if raw_aff.get("requires_confirmation") is True and actions:
            blocking = True
        return actions, blocking

    if tool_name == "adk_request_confirmation":
        return {"confirm"}, True

    if tool_name in _MAIL_DRAFT_TOOLS and status == "draft_opened":
        blocking = True
        primary = str(payload.get("primary_action") or "").strip().lower()
        if primary == "save_draft" or payload.get("draft_only_requested") is True:
            actions.add("save_draft")
        else:
            actions.update({"send", "save_draft"})
    elif tool_name in _CALENDAR_PROPOSAL_TOOLS and status == "confirmation_required":
        blocking = True
        if tool_name == "propose_calendar_booking_link":
            actions.update({"confirm", "create_public_link"})
        else:
            actions.update({"confirm", "add_to_calendar", "move_event"})
    elif tool_name == "propose_location_action" and status == "proposal_ready":
        blocking = True
        actions.add("confirm")
        if str(payload.get("action") or "").strip().lower() == "share_public":
            actions.add("create_public_link")
    elif tool_name in _STRUCTURED_REVIEW_TOOLS and status in {
        "confirmation_required",
        "proposal_ready",
    }:
        blocking = True
        actions.add("confirm")

    if (
        payload.get("executed") is True
        and payload.get("undoable") is True
        and str(payload.get("dispatch_state") or "").strip().lower() == "held"
    ):
        actions.add("undo")

    directive = payload.get("directive")
    if isinstance(directive, Mapping) and isinstance(directive.get("payload"), Mapping):
        actions.update(_actions_from_directive_payload(directive["payload"]))
        if _is_blocking_directive_payload(directive["payload"]):
            blocking = True

    return actions, blocking


def _current_invocation_tool_responses(callback_context: Any) -> list[tuple[str, Any]]:
    session = getattr(callback_context, "session", None)
    events = getattr(session, "events", None) or []
    invocation = str(getattr(callback_context, "invocation_id", "") or "")
    if not invocation:
        return []
    out: list[tuple[str, Any]] = []
    for event in events:
        if getattr(event, "invocation_id", None) != invocation:
            continue
        content = getattr(event, "content", None)
        for part in getattr(content, "parts", None) or []:
            if getattr(part, "thought", False):
                continue
            resp = getattr(part, "function_response", None)
            if resp is not None and getattr(resp, "name", None):
                out.append((str(resp.name), getattr(resp, "response", None)))
    return out


def _state_directives(state: Any) -> list[Mapping[str, Any]]:
    if state is None:
        return []
    to_dict = getattr(state, "to_dict", None)
    if callable(to_dict):
        raw_state = to_dict()
        items = raw_state.items() if isinstance(raw_state, Mapping) else ()
    elif isinstance(state, Mapping):
        items = state.items()
    else:
        return []
    found: list[Mapping[str, Any]] = []
    for key, val in items:
        if not isinstance(key, str):
            continue
        if key != STATE_PENDING_DIRECTIVE and not key.startswith(f"{STATE_PENDING_DIRECTIVE}:"):
            continue
        if isinstance(val, Mapping) and isinstance(val.get("payload"), Mapping):
            found.append(val["payload"])
    return found


def has_blocking_review_card_in_turn(callback_context: Any) -> bool:
    """Whether a blocking approval or review card owns the current turn."""
    state = getattr(callback_context, "state", None)
    for payload in _state_directives(state):
        if _is_blocking_directive_payload(payload):
            return True
    for tool_name, raw_resp in _current_invocation_tool_responses(callback_context):
        _, blocking = _actions_and_blocking_from_tool_response(tool_name, raw_resp)
        if blocking:
            return True
    return False


def collect_turn_emitted_actions(callback_context: Any) -> frozenset[str]:
    """Collect the ground-truth set of actions rendered by directives/cards this turn."""
    actions: set[str] = set()
    state = getattr(callback_context, "state", None)
    for payload in _state_directives(state):
        actions.update(_actions_from_directive_payload(payload))
    for tool_name, raw_resp in _current_invocation_tool_responses(callback_context):
        tool_actions, _ = _actions_and_blocking_from_tool_response(tool_name, raw_resp)
        actions.update(tool_actions)
    return frozenset(actions)


def has_blocking_review_card_in_event(
    event: Any, directives: Sequence[Mapping[str, Any]] = ()
) -> bool:
    """Whether this event itself emits a blocking approval or review card."""
    for directive in directives:
        payload = directive.get("payload") if isinstance(directive, Mapping) else None
        if isinstance(payload, Mapping) and _is_blocking_directive_payload(payload):
            return True
    content = getattr(event, "content", None)
    for part in getattr(content, "parts", None) or []:
        if getattr(part, "thought", False):
            continue
        resp = getattr(part, "function_response", None)
        if resp is not None and getattr(resp, "name", None):
            _, blocking = _actions_and_blocking_from_tool_response(
                str(resp.name), getattr(resp, "response", None)
            )
            if blocking:
                return True
    return False


def collect_event_emitted_actions(
    event: Any,
    directives: Sequence[Mapping[str, Any]] = (),
    affordances: Sequence[CardAffordances] = (),
) -> frozenset[str]:
    """Collect the ground-truth set of actions emitted on this single event."""
    actions: set[str] = set()
    for aff in affordances:
        if isinstance(aff, CardAffordances):
            actions.update(aff.rendered_actions)
    for directive in directives:
        payload = directive.get("payload") if isinstance(directive, Mapping) else None
        if isinstance(payload, Mapping):
            actions.update(_actions_from_directive_payload(payload))
    content = getattr(event, "content", None)
    for part in getattr(content, "parts", None) or []:
        if getattr(part, "thought", False):
            continue
        resp = getattr(part, "function_response", None)
        if resp is not None and getattr(resp, "name", None):
            tool_actions, _ = _actions_and_blocking_from_tool_response(
                str(resp.name), getattr(resp, "response", None)
            )
            actions.update(tool_actions)
    return frozenset(actions)


def strip_redundant_trailing_next_steps(text: str) -> str:
    """Remove trailing prose Next Steps / checkbox sections duplicated by follow-up chips."""
    if not text or not text.strip():
        return text
    candidate = _TRAILING_NEXT_STEPS_HEADING_RE.sub("", text)
    if candidate == text:
        candidate = _TRAILING_CHECKLIST_RE.sub("", text)
    candidate = candidate.rstrip()
    return candidate if candidate else text


def reconcile_unbacked_action_references(text: str, emitted_actions: Collection[str]) -> str:
    """Strip button tap instructions whose action is absent from emitted directives/affordances."""
    if not text or not text.strip():
        return text
    present = {str(a).strip().lower() for a in emitted_actions if str(a or "").strip()}
    updated = text
    changed = False
    for _name, required_any, pattern in _ACTION_BUTTON_PATTERNS:
        if any(key in present for key in required_any):
            continue
        next_text = pattern.sub("", updated)
        if next_text != updated:
            changed = True
            updated = next_text
    if not changed:
        return text
    updated = re.sub(r"[ \t]+\n", "\n", updated)
    updated = re.sub(r"\n{3,}", "\n\n", updated)
    updated = re.sub(r"[ \t]{2,}", " ", updated).strip()
    if not updated:
        return "That action card is not available right now."
    return updated


def reconcile_reply_text(
    text: str,
    *,
    emitted_actions: Collection[str] | None = None,
    has_follow_ups: bool = False,
) -> str:
    """Apply trailing Next Steps deduplication and card-grounded button reconciliation."""
    if not text:
        return text
    out = text
    if has_follow_ups:
        out = strip_redundant_trailing_next_steps(out)
    if emitted_actions is not None:
        out = reconcile_unbacked_action_references(out, emitted_actions)
    return out


__all__ = [
    "collect_event_emitted_actions",
    "collect_turn_emitted_actions",
    "has_blocking_review_card_in_event",
    "has_blocking_review_card_in_turn",
    "reconcile_reply_text",
    "reconcile_unbacked_action_references",
    "strip_redundant_trailing_next_steps",
]
