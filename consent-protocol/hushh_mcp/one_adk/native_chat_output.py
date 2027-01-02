"""Browser-visible fields from a native ADK chat event."""

from __future__ import annotations

import hashlib
import json
import logging
import math
import re
import time
import unicodedata
from collections.abc import Collection, Sequence
from dataclasses import dataclass
from typing import Any
from uuid import uuid4

from google.adk.events import Event
from pydantic import ValidationError

from hushh_mcp.adk_bridge.contract import SpecialistReadResult
from hushh_mcp.agents.calendar.schedule_view import schedule_rows
from hushh_mcp.one_adk.action_card_history import (
    ACTION_CARD_TOOLS,
    APP_ACTION_CARD,
    CARD_UNAVAILABLE,
    MAIL_DRAFT_CARD,
    action_card,
)
from hushh_mcp.one_adk.approval_policy import CHAT_CONNECTION_ACTIONS
from hushh_mcp.one_adk.capability_contract import CardAffordances
from hushh_mcp.one_adk.card_answer import ACTION_ID as CARD_ANSWER_ACTION
from hushh_mcp.one_adk.drive_result_privacy import extract_safe_adk_trace
from hushh_mcp.one_adk.file_offer import FILE_OFFER_TOOL_NAME, offers_file
from hushh_mcp.one_adk.follow_up_suggestions import (
    FOLLOW_UP_TOOL_NAME,
    shown_next_steps,
)
from hushh_mcp.one_adk.location_chat_proposal import PROPOSAL_READY as LOCATION_PROPOSAL_READY
from hushh_mcp.one_adk.location_chat_proposal import TOOL_NAME, location_chat_proposal_from_result
from hushh_mcp.one_adk.morphy_a2ui import (
    build_advisor_review_brief_surface,
    build_browser_live_preview_surface,
    build_calendar_proposal_surface,
    build_calendar_schedule_surface,
    build_compact_activity_receipt_surface,
    build_connector_status_surface,
    build_deliverable_preview_surface,
    build_drive_share_review_surface,
    build_finance_portfolio_surface,
    build_finance_share_surface,
    build_mail_brief_surface,
    build_mail_fact_surface,
    build_market_movers_surface,
    build_market_quotes_surface,
    build_next_meeting_surface,
    build_payment_preparation_surface,
    build_plaid_cashflow_surface,
    build_portfolio_optimizer_surface,
    build_portfolio_picker_surface,
    build_portfolio_upload_surface,
    build_sensitive_code_surface,
    build_stock_decision_surface,
    build_stock_preview_surface,
    build_vault_blob_release_surface,
    build_verified_advisors_surface,
    validate_surface_message,
)
from hushh_mcp.one_adk.reply_card_reconciler import (
    collect_event_emitted_actions,
    extract_follow_up_labels,
    has_blocking_review_card_in_event,
    reconcile_reply_text,
)
from hushh_mcp.one_adk.state_keys import STATE_GMAIL_TODO_REVIEW, STATE_PENDING_DIRECTIVE
from hushh_mcp.services.calendar_event_facts import clashes
from hushh_mcp.services.chat_key import current_chat_key_markers
from hushh_mcp.services.email_mail_brief import MailBrief
from hushh_mcp.services.mail_source_identity import SOURCE_ID_PATTERN

logger = logging.getLogger(__name__)

A2UI_TOOL_NAME = "send_a2ui_json_to_client"
STATE_NATIVE_VISUAL_CHAT = "temp:one_native_visual_chat"
_CATALOG = "hussh.ai:morphy-one/v1"
_VISUAL_UPDATES = ("updateComponents", "updateDataModel", "deleteSurface")
_CORRELATION_ID = re.compile(r"[A-Za-z0-9_.:-]{1,200}")
_BROWSER_TASK_ID = re.compile(r"browser_[a-f0-9]{32}")
_ACTIVITY_LABEL_TOOL = re.compile(r"[A-Za-z0-9_.-]{1,64}")
_HIDDEN_NATIVE_TOOLS = frozenset(
    {
        A2UI_TOOL_NAME,
        "adk_request_confirmation",
        "suggest_follow_ups",
        FILE_OFFER_TOOL_NAME,
        "react_to_message",
    }
)
_CLIENT_DIRECTIVE_KINDS = frozenset({"action", "confirm_action", "navigate"})
_CLIENT_DIRECTIVE_PREFIXES: tuple[str, ...] = (
    "preferences.",
    "chat.",
    "core_files.",
    "tasks.",
    "feed.",
    "wallet.",
    "route.",
    "messages.",
    "circle_chat.",
    "advisor_reviews.",
    "earnings.",
    "schedules.",
    "location.",
)
_CLIENT_DIRECTIVE_EXACT_IDS = frozenset(
    {
        "pkm.add",
        "gmail.connect",
        "calendar.connect",
        "calendar.execute_proposal",
        "calendar.invitations",
        "calendar.review_booking",
        "calendar.booking_requests",
        "drive.connect",
        "contacts.connect",
        "people.profile.connect",
        "consent.cancel_request",
        "consent.deny",
        "consent.revoke",
        "connect.send_request",
        "connect.review_address",
        *CHAT_CONNECTION_ACTIONS,
        "finance.review_portfolio_import",
        "finance.commit_portfolio_artifact",
    }
)
_CALENDAR_STATE_PROVENANCE_DIRECTIVES: dict[str, str] = {
    "calendar.execute_proposal": f"{STATE_PENDING_DIRECTIVE}:calendar",
    "calendar.invitations": f"{STATE_PENDING_DIRECTIVE}:calendar_invitations",
}
# The Calendar cards a turn can ask the app to show for the owner to act on.
_CALENDAR_READ_TOOLS = frozenset({"calendar_summary", "calendar_events"})
# Tools that prepare or follow an answer and never show the owner something of their own.
_HELPER_TOOLS = frozenset(
    {
        "calendar_calendars",
        "get_current_time",
        "list_skills",
        "load_skill",
        "load_skill_resource",
        "load_tools",
        "react_to_message",
        FOLLOW_UP_TOOL_NAME,
    }
)
_STATE_PROVENANCE_DIRECTIVE_ACTIONS = frozenset(
    {
        "people.profile.connect",
        "consent.deny",
        "consent.revoke",
        "connect.send_request",
        "connect.review_address",
        # Only the reading of the owner's own message answers a card, never a tool result.
        CARD_ANSWER_ACTION,
        *CHAT_CONNECTION_ACTIONS,
        "finance.review_portfolio_import",
        "finance.commit_portfolio_artifact",
    }
)
_CLIENT_DIRECTIVE_ACTION_ID_RE = re.compile(r"^[a-z][a-z0-9_.-]{1,127}$")
_CLIENT_DIRECTIVE_SECRET_KEY_RE = re.compile(
    r"(secret|token|passphrase|password|vault_?key|private_?key|api_?key|access_?key|credential|authorization|cookie)",
    re.IGNORECASE,
)
_CLIENT_DIRECTIVE_SECRET_VALUE_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----"),
    re.compile(r"\bsk-[A-Za-z0-9_-]{16,}\b"),
    re.compile(r"\bgh[pousr]_[A-Za-z0-9]{20,}\b"),
    re.compile(r"\bAIza[0-9A-Za-z_-]{30,}\b"),
    re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
)
_MAX_CLIENT_DIRECTIVE_BYTES = 32_768
_MAX_CLIENT_DIRECTIVE_DEPTH = 6
_MAX_CLIENT_DIRECTIVE_COLLECTION_ITEMS = 64
_MAX_CLIENT_DIRECTIVE_STRING_LEN = 32_000
_MAX_CLIENT_DIRECTIVES_PER_EVENT = 12


def _is_allowed_client_directive_action(action_id: str) -> bool:
    if not action_id or not _CLIENT_DIRECTIVE_ACTION_ID_RE.fullmatch(action_id):
        return False
    if action_id in _CLIENT_DIRECTIVE_EXACT_IDS:
        return True
    return any(
        action_id.startswith(prefix) and len(action_id) > len(prefix)
        for prefix in _CLIENT_DIRECTIVE_PREFIXES
    )


def _contains_directive_secret_value(text: str) -> bool:
    if "one_secret_ref:" in text:
        return True
    return any(
        pattern.search(text) is not None for pattern in _CLIENT_DIRECTIVE_SECRET_VALUE_PATTERNS
    )


def _sanitize_directive_value(value: Any, *, depth: int = 0) -> Any:
    if depth > _MAX_CLIENT_DIRECTIVE_DEPTH:
        raise ValueError("directive depth exceeded")
    if value is None or isinstance(value, bool):
        return value
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        if not math.isfinite(value):
            raise ValueError("directive float non-finite")
        return value
    if isinstance(value, str):
        if len(value) > _MAX_CLIENT_DIRECTIVE_STRING_LEN:
            raise ValueError("directive string too large")
        if _contains_directive_secret_value(value):
            raise ValueError("directive secret value refused")
        return value
    if isinstance(value, (list, tuple)):
        if len(value) > _MAX_CLIENT_DIRECTIVE_COLLECTION_ITEMS:
            raise ValueError("directive list too large")
        return [_sanitize_directive_value(item, depth=depth + 1) for item in value]
    if isinstance(value, dict):
        sanitized: dict[str, Any] = {}
        for raw_key, raw_val in value.items():
            if not isinstance(raw_key, str) or not raw_key or len(raw_key) > 128:
                continue
            if _CLIENT_DIRECTIVE_SECRET_KEY_RE.search(raw_key):
                continue
            if len(sanitized) >= _MAX_CLIENT_DIRECTIVE_COLLECTION_ITEMS:
                raise ValueError("directive object too large")
            sanitized[raw_key] = _sanitize_directive_value(raw_val, depth=depth + 1)
        return sanitized
    raise ValueError("directive unsupported value type")


def _extract_directive_action_key(payload: dict[str, Any]) -> str | None:
    raw_action_id = payload.get("actionId")
    if raw_action_id is not None:
        if not isinstance(raw_action_id, str):
            return None
        clean_action = raw_action_id.strip()
        if clean_action:
            return clean_action if _is_allowed_client_directive_action(clean_action) else None
    raw_type = payload.get("type")
    if isinstance(raw_type, str):
        clean_type = raw_type.strip()
        if clean_type and _is_allowed_client_directive_action(clean_type):
            return clean_type
    return None


def _visible_invitations(payload: dict[str, Any]) -> dict[str, Any] | None:
    """Keep all ordinals in private state, send only the rows the owner is answering."""
    review = payload.get("review")
    if not isinstance(review, dict) or not isinstance(review.get("rows"), list):
        return payload
    rows = review["rows"]
    asked = review.get("asked")
    if asked:
        if not isinstance(asked, list) or not all(isinstance(ref, str) for ref in asked):
            return None
        refs = set(asked)
        rows = [row for row in rows if isinstance(row, dict) and row.get("ref") in refs]
        if len(rows) != len(refs):
            return None
        review = {**review, "rows": rows, "total": len(rows)}
    elif not review.get("focus"):
        # Never turn advice into preselected decisions, including on older apps.
        fields = ("ref", "revision", "proof", "suggested_decision", "suggested_scope", "reason")
        rows = [
            {key: row[key] for key in fields if key in row} for row in rows if isinstance(row, dict)
        ]
        review = {**review, "rows": rows}
    return {**payload, "review": review}


def _validate_client_directive(
    raw: Any, *, state_key: str | None = None
) -> tuple[str, dict[str, Any]] | None:
    if not isinstance(raw, dict):
        return None
    kind = raw.get("kind")
    if not isinstance(kind, str) or kind not in _CLIENT_DIRECTIVE_KINDS:
        return None
    payload = raw.get("payload")
    if not isinstance(payload, dict):
        return None
    # Mail metadata belongs only to the private review staged by the tool. Never
    # accept this capability from an inline model result or a generic action.
    mail_review = payload.get("type") == "gmail.create_todos"
    mailbox = payload.get("type") == "gmail.execute_mailbox_proposal"
    raw_type = payload.get("type")
    calendar_state_type = (
        raw_type
        if isinstance(raw_type, str) and raw_type in _CALENDAR_STATE_PROVENANCE_DIRECTIVES
        else None
    )
    action_key: str | None = None
    if mailbox:
        from hushh_mcp.one_adk.email_review_contract import valid_gmail_review

        if (
            state_key != f"{STATE_PENDING_DIRECTIVE}:gmail_mailbox"
            or kind != "action"
            or raw.get("delegateAgentId") != "agent_email"
            or not valid_gmail_review(payload)
        ):
            return None
    elif mail_review:
        if (
            state_key != STATE_GMAIL_TODO_REVIEW
            or raw.get("delegateAgentId") != "agent_email"
            or kind != "action"
            or "actionId" in payload
        ):
            return None
    elif calendar_state_type is not None:
        # Calendar proposal execution and invitation directives must originate
        # strictly from server-authored session state_delta keys, never from
        # inline tool function_response payloads or arbitrary actionIds.
        if (
            state_key != _CALENDAR_STATE_PROVENANCE_DIRECTIVES[calendar_state_type]
            or raw.get("delegateAgentId") != "agent_calendar"
            or kind != "action"
            or "actionId" in payload
        ):
            return None
        if calendar_state_type == "calendar.invitations":
            visible = _visible_invitations(payload)
            if visible is None:
                return None
            payload = visible
        action_key = calendar_state_type
    else:
        action_key = _extract_directive_action_key(payload)
        if action_key is None or action_key in _CALENDAR_STATE_PROVENANCE_DIRECTIVES:
            return None
        # Finance statement review and commit directives, and connection requests, must
        # originate strictly from server-authored session state_delta keys, never from
        # inline MCP or tool function_response payloads.
        if action_key in _STATE_PROVENANCE_DIRECTIVE_ACTIONS:
            expected_state_key = f"{STATE_PENDING_DIRECTIVE}:{action_key}"
            if state_key != expected_state_key or kind != "action":
                return None
        if action_key == "connect.review_address":
            from hushh_mcp.one_adk.address_review import valid

            if (
                set(payload) != {"actionId", "slots", "needsConfirmation"}
                or payload["needsConfirmation"] is not True
                or not valid(payload["slots"])
            ):
                return None
        if action_key == "connect.send_request":
            from hushh_mcp.one_adk.people_offers import is_card  # noqa: PLC0415

            # No card the server resolved, no card on screen.
            if not is_card(payload.get("slots")):
                return None
    try:
        sanitized = _sanitize_directive_value(payload)
    except ValueError:
        return None
    if not isinstance(sanitized, dict) or (
        not (mail_review or mailbox) and _extract_directive_action_key(sanitized) is None
    ):
        return None
    return kind, sanitized


def client_directives(event: Event) -> list[dict[str, Any]]:
    """The reviewed actions this event asks the app to show, live or read back from history."""
    return _read_directives(event)[0]


@dataclass(frozen=True)
class HeldSchedule:
    """A schedule table waiting for the end of the turn, and the events it lists."""

    frame: bytes
    titles: tuple[str, ...]


def _is_schedule(message: dict[str, Any]) -> bool:
    model = message.get("createSurface", {}).get("dataModel") or {}
    return bool(model.get("surfaceKind") == "calendar_schedule")


def _letters(text: str) -> str:
    return "".join(ch for ch in unicodedata.normalize("NFKC", text).casefold() if ch.isalnum())


def schedule_to_show(
    held: Sequence[HeldSchedule], *, answer: str, tools: Collection[str]
) -> list[bytes]:
    """The one schedule table this answer still needs, if any.

    An answer shows the calendar once. A reply that names an event is already that view, and a
    turn that went on to do something else read the calendar only to prepare it.
    """
    said = _letters(answer)
    if (
        not held
        or set(tools) - _CALENDAR_READ_TOOLS - _HELPER_TOOLS
        or any((title := _letters(name)) and title in said for one in held for name in one.titles)
    ):
        return []
    return [max(reversed(held), key=lambda one: len(one.titles)).frame]


def unshown_card(event: Event) -> str | None:
    """Which card this event offered the owner that the app cannot show, if any.

    The reply may already point at it, so the app is told and offers it again.
    """
    if event.partial is True:
        return None
    for part in getattr(event.content, "parts", None) or []:
        response = None if part.thought else part.function_response
        if response is None:
            continue
        status = (_unwrap_tool_dict(response.response) or {}).get("status")
        if response.name in _MAIL_DRAFT_TOOLS:
            if (
                status == "draft_opened"
                and _mail_draft_tool_response(response.name, response.response) is None
            ):
                return MAIL_DRAFT_CARD
        elif response.name == TOOL_NAME:
            if (
                status == LOCATION_PROPOSAL_READY
                and location_chat_proposal_from_result(response.response) is None
            ):
                return APP_ACTION_CARD
        elif response.name in _STRUCTURED_REVIEW_TOOLS and status in _STRUCTURED_REVIEW_STATUSES:
            if _structured_review_response(response.name, response.response) is None:
                return APP_ACTION_CARD
    shown, lost = _read_directives(event)
    return APP_ACTION_CARD if lost and not shown else None


def _asks_owner(state_key: str | None, raw: Any) -> bool:
    """Whether the server prepared this review for the owner's tap. Only its own state can."""
    payload = raw.get("payload") if isinstance(raw, dict) else None
    return (
        state_key is not None
        and isinstance(payload, dict)
        and (
            payload.get("type") in ("gmail.execute_mailbox_proposal", "calendar.invitations")
            or (
                payload.get("needsConfirmation") is True
                and _extract_directive_action_key(payload) is not None
            )
        )
    )


def _encode_directive(
    event_prefix: str, kind: str, payload: dict[str, Any]
) -> tuple[str, dict[str, Any], str]:
    canonical = json.dumps(
        {"kind": kind, "payload": payload},
        sort_keys=True,
        allow_nan=False,
        separators=(",", ":"),
    )
    digest = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
    directive_id = f"{event_prefix}:{digest[:16]}" if event_prefix else f"dir_{digest[:24]}"
    directive = {"id": directive_id, "kind": kind, "payload": payload}
    encoded = json.dumps(directive, allow_nan=False, separators=(",", ":"))
    return canonical, directive, encoded


def _read_directives(event: Event) -> tuple[list[dict[str, Any]], bool]:
    """The reviews this event can show, and whether one it prepared cannot be shown."""
    if event.partial is True:
        return [], False
    candidates: list[tuple[str | None, Any]] = []
    actions = getattr(event, "actions", None)
    state_delta = getattr(actions, "state_delta", None)
    if isinstance(state_delta, dict):
        for key in sorted(state_delta):
            if isinstance(key, str) and (
                key == STATE_PENDING_DIRECTIVE or key.startswith(f"{STATE_PENDING_DIRECTIVE}:")
            ):
                candidates.append((key, state_delta[key]))
    content = getattr(event, "content", None)
    if content is not None:
        for part in content.parts or []:
            if part.thought:
                continue
            response = part.function_response
            if response is None:
                continue
            raw_resp = response.response
            if isinstance(raw_resp, dict):
                if "directive" in raw_resp:
                    candidates.append((None, raw_resp["directive"]))
                unwrapped = _unwrap_tool_dict(raw_resp)
                if unwrapped is not None and unwrapped is not raw_resp and "directive" in unwrapped:
                    candidates.append((None, unwrapped["directive"]))
    if not candidates:
        return [], False

    raw_event_id = getattr(event, "id", None)
    event_prefix = (
        raw_event_id
        if isinstance(raw_event_id, str)
        and len(raw_event_id) <= 160
        and _CORRELATION_ID.fullmatch(raw_event_id)
        else ""
    )
    markers = current_chat_key_markers()
    shown: dict[str, dict[str, Any]] = {}
    lost = False
    for state_key, raw_candidate in candidates:
        validated = _validate_client_directive(raw_candidate, state_key=state_key)
        if validated is None:
            lost = lost or _asks_owner(state_key, raw_candidate)
            continue
        kind, sanitized_payload = validated
        canonical, directive, encoded = _encode_directive(event_prefix, kind, sanitized_payload)
        if (
            len(encoded) > _MAX_CLIENT_DIRECTIVE_BYTES
            and sanitized_payload.get("type") == "calendar.invitations"
            and isinstance(review := sanitized_payload.get("review"), dict)
            and not review.get("asked")
            and not review.get("focus")
            and isinstance(review.get("rows"), list)
        ):
            # Long escaped explanations can crowd out all 50 signed rows. Omit
            # only those explanations on the sanitized copy, then recheck the cap.
            for row in review["rows"]:
                if isinstance(row, dict):
                    row.pop("reason", None)
            canonical, directive, encoded = _encode_directive(event_prefix, kind, sanitized_payload)
        if canonical in shown:
            # State keeps only the last call of a kind, so the results decide the order.
            if state_key is None:
                shown[canonical] = shown.pop(canonical)
            continue
        if len(encoded.encode("utf-8")) > _MAX_CLIENT_DIRECTIVE_BYTES or any(
            marker in encoded for marker in markers
        ):
            lost = lost or _asks_owner(state_key, raw_candidate)
            continue
        shown[canonical] = directive
        if len(shown) >= _MAX_CLIENT_DIRECTIVES_PER_EVENT:
            break
    return list(shown.values()), lost


def _client_directive_frames(event: Event) -> list[str]:
    return [
        "event: client_directive\ndata: "
        + json.dumps(directive, allow_nan=False, separators=(",", ":"))
        + "\n\n"
        for directive in client_directives(event)
    ]


def _browser_task_receipt(event: Event, response: Any) -> dict[str, Any] | None:
    """A discovery hint, never Browser execution or information authority."""
    result = response.response
    if not isinstance(result, dict) or result.get("status") != "accepted":
        return None
    binding = result.get("binding")
    if not isinstance(binding, dict):
        return None
    owner_id, task_id = binding.get("owner_id"), binding.get("task_id")
    if (
        not isinstance(owner_id, str)
        or not 0 < len(owner_id) <= 256
        or not isinstance(task_id, str)
        or not _BROWSER_TASK_ID.fullmatch(task_id)
        or not isinstance(event.invocation_id, str)
        or not _CORRELATION_ID.fullmatch(event.invocation_id)
        or not isinstance(response.id, str)
        or not _CORRELATION_ID.fullmatch(response.id)
    ):
        return None
    return {
        "invocationId": event.invocation_id,
        "toolCallId": response.id,
        "status": "accepted",
        "binding": {"owner_id": owner_id, "task_id": task_id},
    }


def _read_only_visual_message(value: Any) -> bool:
    if not isinstance(value, dict) or len(value) != 2 or value.get("version") != "1.0":
        return False
    if "createSurface" in value:
        surface = value["createSurface"]
        if (
            not isinstance(surface, dict)
            or surface.get("catalogId") != _CATALOG
            or surface.get("sendDataModel", False) is not False
        ):
            return False
        if "components" in surface:
            try:
                validate_surface_message(value)
            except ValueError:
                return False
        return True
    return any(isinstance(value.get(operation), dict) for operation in _VISUAL_UPDATES)


def _mail_brief_surface(result: Any) -> dict[str, Any] | None:
    """Compose cited, read-only rows from the specialist's owner-screen brief across all envs."""
    if not isinstance(result, dict):
        return None
    if result.get("status") != "ok" or result.get("is_complete") is not True:
        return None
    try:
        provenance = SpecialistReadResult.model_validate(result.get("structured"))
        brief = MailBrief.model_validate(result.get("mail_brief"))
    except ValidationError:
        return None
    if provenance.connector != "mail" or provenance.status != "ok" or provenance.metadata_only:
        return None
    refs = {source.source_ref for source in provenance.sources if source.kind == "message"}
    cited_brief_items = [item for item in brief.items if item.source_ref in refs]
    if not cited_brief_items:
        return None
    closed_states = {"completed", "cancelled"}
    open_brief_items = [item for item in cited_brief_items if item.state not in closed_states]
    closed_brief_items = [item for item in cited_brief_items if item.state in closed_states]
    if open_brief_items:
        visible_brief_items = open_brief_items
        open_noun = "item needs" if len(open_brief_items) == 1 else "items need"
        subtitle = f"{len(open_brief_items)} {open_noun} attention"
        if closed_brief_items:
            subtitle = f"{subtitle} · {len(closed_brief_items)} already handled"
    else:
        visible_brief_items = closed_brief_items
        subtitle = f"{len(closed_brief_items)} already handled"
    cited_items = [
        (item.subject or "Mail", item.detail or item.state) for item in visible_brief_items
    ]
    try:
        return build_mail_brief_surface(
            items=cited_items,
            subtitle=subtitle,
            surface_id=uuid4().hex,
        )
    except ValueError:
        return None


def _unwrap_tool_dict(raw: Any) -> dict[str, Any] | None:
    if isinstance(raw, dict):
        inner = raw.get("result")
        if isinstance(inner, dict) and "status" in inner and "status" not in raw:
            return inner
        return raw
    return None


_CONNECTOR_STATUS_TOOLS = frozenset(
    {
        "manage_connector",
        "discover_workspace_tools",
        "inspect_private_connectors",
        "probe_private_connector",
    }
)
_DIRECT_MAIL_READ_TOOLS = frozenset(
    {
        "gmail_search_mail",
        "gmail_list_needs_reply",
        "gmail_scan_receipts",
        "gmail_read_thread",
        "gmail_read_message",
    }
)
# Only explicit multi-message mail browse tools may project a compact "Matched mail"
# card. Receipt/spend scans, single-message reads, and thread reads never emit one.
_MAIL_LIST_CARD_TOOLS = frozenset({"gmail_search_mail", "gmail_list_needs_reply"})
_MAIL_LIST_PRESENTATION_INTENTS = frozenset({"show_list", "list", "browse"})
_MAX_MATCHED_MAIL_CARD_ROWS = 5
_MAIL_SUBJECT_PREFIX_RE = re.compile(r"^(?:(?:re|fwd|fw)\s*:\s*)+", re.IGNORECASE)
_TYPED_MAIL_SEND_TOOL = "gmail_manage_drafts"
_MAIL_DRAFT_TOOLS = frozenset(
    {
        "open_gmail_email_draft",
        "open_gmail_reply_draft",
        "open_gmail_forward_draft",
        "open_gmail_information_request_reply",
    }
)
_CALENDAR_PROPOSAL_TOOLS = frozenset(
    {"propose_calendar_event", "propose_calendar_reschedule", "propose_calendar_cancellation"}
)
_DRIVE_SHARE_PROPOSAL_TOOLS = frozenset(
    {
        "propose_drive_file_share",
        "propose_drive_share",
        "propose_drive_bulk_share",
        "propose_drive_trash",
        "trash_drive_file",
    }
)
_DELIVERABLE_STAGING_TOOLS = frozenset(
    {
        "generate_pod_file",
        "compile_drive_notes",
        "save_browser_download",
        "finish_browser_task",
        "stage_browser_deliverable",
    }
)
_PROVIDER_BY_TOOL_PREFIX: tuple[tuple[str, str], ...] = (
    ("gmail_", "gmail"),
    ("open_gmail_", "gmail"),
    ("propose_gmail_", "gmail"),
    ("ask_email_agent", "gmail"),
    ("calendar_", "calendar"),
    ("open_calendar_", "calendar"),
    ("propose_calendar_", "calendar"),
    ("confirm_prepared_calendar_", "calendar"),
    ("ask_documents_agent", "drive"),
    ("propose_drive_", "drive"),
    ("create_drive_", "drive"),
    ("copy_drive_", "drive"),
    ("move_drive_", "drive"),
    ("comment_on_drive_", "drive"),
    ("search_my_contacts", "contacts"),
    ("sync_plaid_", "plaid"),
    ("read_plaid_", "plaid"),
)


def _infer_provider_for_tool(tool_name: str, payload: dict[str, Any]) -> str | None:
    explicit = str(payload.get("provider") or payload.get("connector") or "").strip().lower()
    if explicit == "mail":
        return "gmail"
    if explicit == "stripe" and str(payload.get("purpose") or "").strip().lower() == "paying":
        return "stripe_paying"
    if explicit in {
        "gmail",
        "calendar",
        "drive",
        "contacts",
        "plaid",
        "stripe",
        "stripe_paying",
        "location",
        "custom",
    }:
        return explicit
    for prefix, mapped in _PROVIDER_BY_TOOL_PREFIX:
        if tool_name == prefix or tool_name.startswith(prefix):
            return mapped
    return None


def _should_emit_matched_mail_card(tool_name: str, payload: dict[str, Any]) -> bool:
    """Gate the Matched mail A2UI card to true multi-message mail list/browse turns."""
    if tool_name not in _MAIL_LIST_CARD_TOOLS:
        return False
    if "totals_by_currency" in payload or "scan_coverage" in payload:
        return False
    if payload.get("mail_rows"):
        return False  # The answer lists these emails itself, each with its own actions.
    raw_coverage = payload.get("coverage")
    coverage: dict[str, Any] = raw_coverage if isinstance(raw_coverage, dict) else {}
    raw_intent = payload.get("presentation_intent") or coverage.get("presentation_intent")
    if isinstance(raw_intent, str) and raw_intent.strip():
        return raw_intent.strip().lower() in _MAIL_LIST_PRESENTATION_INTENTS
    if tool_name == "gmail_list_needs_reply":
        return True
    raw_structured = payload.get("structured")
    structured: dict[str, Any] = raw_structured if isinstance(raw_structured, dict) else {}
    return structured.get("metadata_only") is True and payload.get("semantic_reranked") is not True


def _deduplicate_mail_card_sources(
    payload: dict[str, Any], live_sources: list[Any]
) -> tuple[list[tuple[str, str]], list[str]]:
    """Collapse duplicate threads and cap rows so Matched mail stays compact."""
    ref_to_thread: dict[str, str] = {}
    raw_items = payload.get("untrusted_external_content")
    if isinstance(raw_items, list):
        for item in raw_items:
            if not isinstance(item, dict):
                continue
            ref = str(item.get("source_ref") or "").strip()
            tid = str(
                item.get("thread_id") or item.get("threadId") or item.get("thread_ref") or ""
            ).strip()
            if ref and tid:
                ref_to_thread[ref] = tid

    rows: list[tuple[str, str]] = []
    accounts_seen: list[str] = []
    seen_threads: set[str] = set()
    for idx, src in enumerate(live_sources):
        if not isinstance(src, dict):
            continue
        subj = str(src.get("subject") or src.get("title") or f"Email {idx + 1}").strip()
        sender = str(src.get("from") or src.get("sender") or "").strip()
        snippet = str(src.get("snippet") or src.get("summary") or "").strip()
        acct = str(src.get("account_email") or "").strip()
        tid = str(
            src.get("thread_id")
            or src.get("threadId")
            or src.get("thread_ref")
            or ref_to_thread.get(str(src.get("source_ref") or "").strip())
            or ""
        ).strip()
        if tid:
            dedup_key = f"tid:{acct.casefold()}:{tid}"
        else:
            norm_subj = " ".join(_MAIL_SUBJECT_PREFIX_RE.sub("", subj).casefold().split())
            dedup_key = f"sig:{acct.casefold()}:{sender.casefold()}:{norm_subj}"
        if dedup_key in seen_threads:
            continue
        seen_threads.add(dedup_key)
        if acct and acct not in accounts_seen:
            accounts_seen.append(acct)
        summary_cell = (
            f"{sender} · {snippet}".strip(" ·") if (sender or snippet) else "Matched message"
        )
        rows.append((subj, summary_cell))
        if len(rows) >= _MAX_MATCHED_MAIL_CARD_ROWS:
            break
    return rows, accounts_seen


def _enriched_tool_a2ui_surfaces(tool_name: str, raw_response: Any) -> list[dict[str, Any]]:
    """Project deterministic Morphy-One A2UI v1.0 surfaces directly from tool completions."""
    payload = _unwrap_tool_dict(raw_response)
    if payload is None:
        return []
    status = str(payload.get("status") or "").strip().lower()

    try:
        if tool_name == "get_my_location" and status == "needs_location_permission":
            return [
                build_connector_status_surface(
                    provider="location",
                    status="needs_location_permission",
                    note="Allow device location so One can answer nearby or live-location requests.",
                )
            ]

        if tool_name in _CONNECTOR_STATUS_TOOLS:
            if tool_name == "manage_connector" and payload.get("card_already_shown") is True:
                return []
            if tool_name == "inspect_private_connectors" and status == "curated_setup":
                return []  # Curated OAuth lives in Connectors, never on a custom MCP card.
            if status in {"not_supported", "blocked"}:
                return []  # Nothing to connect, so no card may ask the owner to.
            provider = _infer_provider_for_tool(tool_name, payload) or (
                "custom"
                if tool_name in {"inspect_private_connectors", "probe_private_connector"}
                else None
            )
            if not provider:
                return []
            raw_accounts = payload.get("accounts")
            accounts: list[dict[str, Any]] = (
                [item for item in raw_accounts if isinstance(item, dict)]
                if isinstance(raw_accounts, list)
                else []
            )
            raw_saved = payload.get("saved")
            saved: list[dict[str, Any]] = (
                [item for item in raw_saved if isinstance(item, dict)]
                if isinstance(raw_saved, list)
                else []
            )
            conn_state = (
                "owner_cloud_required"
                if status in {"owner_cloud_required", "unsupported_custody"}
                else status
                if status in {"unavailable", "permission_required"}
                else "reconnect_required"
                if status in {"reconnect_required", "reconnect_needed"}
                else "connected"
                if (
                    payload.get("connected") is True
                    or status in {"ok", "api_available", "connected", "manage_available"}
                    or (status == "setup_available" and bool(saved))
                )
                else "connect_required"
            )
            note = str(payload.get("message") or "").strip() or None
            return [
                build_connector_status_surface(
                    provider=provider,
                    status=conn_state,
                    accounts=accounts,
                    saved_connectors=saved,
                    note=note,
                )
            ]

        # Any connector read that reports disconnected / expired / owner-cloud custody refusal:
        if status in {
            "connect_required",
            "connection_required",
            "not_connected",
            "permission_required",
            "reconnect_required",
            "reconnect_needed",
            "owner_cloud_required",
            "unsupported_custody",
        }:
            if (
                tool_name == "read_plaid_financial_posture"
                and status == "not_connected"
                and payload.get("explicit_connect_prompt") is False
            ):
                return []
            provider = _infer_provider_for_tool(tool_name, payload)
            if provider:
                normalized_status = (
                    "owner_cloud_required"
                    if status in {"owner_cloud_required", "unsupported_custody"}
                    else "reconnect_required"
                    if status in {"reconnect_required", "reconnect_needed"}
                    else "permission_required"
                    if status == "permission_required"
                    else "connect_required"
                )
                return [
                    build_connector_status_surface(
                        provider=provider,
                        status=normalized_status,
                        note=str(payload.get("message") or "").strip() or None,
                    )
                ]

        if tool_name in _DIRECT_MAIL_READ_TOOLS:
            surfaces: list[dict[str, Any]] = []
            otp = payload.get("sensitive_code_reveal")
            has_otp = False
            if isinstance(otp, dict) and isinstance(otp.get("secretRef"), str):
                has_otp = True
                surfaces.append(
                    build_sensitive_code_surface(
                        secret_ref=otp["secretRef"],
                        sender_label=str(
                            otp.get("sender") or otp.get("label") or "Verification email"
                        ),
                    )
                )
            live_sources = payload.get("live_sources")
            if (
                not has_otp
                and status == "ok"
                and isinstance(live_sources, list)
                and live_sources
                and _should_emit_matched_mail_card(tool_name, payload)
            ):
                rows, accounts_seen = _deduplicate_mail_card_sources(payload, live_sources)
                if len(rows) >= 2:
                    chips = [
                        {"label": "Read top thread", "prompt": "Read thread 1 in full"},
                        {"label": "Draft reply", "prompt": "Draft a reply to email 1"},
                        {
                            "label": "Extract tasks",
                            "prompt": "Turn action items from these emails into tasks",
                        },
                    ]
                    surfaces.append(
                        build_mail_brief_surface(
                            items=rows,
                            title="Matched mail",
                            subtitle=f"{len(rows)} threads shown",
                            preview_rows=len(rows),
                            account_labels=accounts_seen,
                            follow_up_chips=chips,
                        )
                    )
            return surfaces

        if tool_name in _MAIL_DRAFT_TOOLS and status in {
            "ok",
            "draft_opened",
            "draft_ready",
            "proposal_ready",
            "staged",
            "confirmation_required",
            "review_required",
        }:
            # Interactive mail draft tools open the live editable EmailDraftCard
            # via their dedicated native functionResponse frame; never emit a
            # static read-only A2UI draft summary card on top of it.
            return []

        if tool_name in _CALENDAR_PROPOSAL_TOOLS and status in {
            "ok",
            "confirmation_required",
            "review_required",
            "proposal_ready",
            "staged",
        }:
            from hushh_mcp.one_adk.morphy_a2ui import format_human_a2ui_datetime

            raw_directive = payload.get("directive")
            raw_directive_payload = (
                raw_directive.get("payload") if isinstance(raw_directive, dict) else None
            )
            directive_payload: dict[str, Any] = (
                raw_directive_payload if isinstance(raw_directive_payload, dict) else {}
            )
            if directive_payload.get("type") == "calendar.execute_proposal":
                # The confirmation directive already renders this review as the chat's
                # Calendar card; a second confirmable surface repeats it (R207-09).
                return []
            raw_proposal = payload.get("proposal") or payload.get("plan")
            proposal: dict[str, Any] = raw_proposal if isinstance(raw_proposal, dict) else {}
            raw_current_event = proposal.get("current_event")
            current_event: dict[str, Any] = (
                raw_current_event if isinstance(raw_current_event, dict) else {}
            )
            action: Any = (
                "cancel"
                if "cancellation" in tool_name
                else "reschedule"
                if "reschedule" in tool_name
                else "create"
            )
            ev_title = str(
                directive_payload.get("title")
                or proposal.get("title")
                or proposal.get("summary")
                or current_event.get("title")
                or current_event.get("summary")
                or "Calendar event"
            )
            start_source = (
                directive_payload.get("startAt")
                or proposal.get("start_at")
                or proposal.get("start_date")
                or proposal.get("start")
                or current_event.get("local_start_at")
                or current_event.get("start")
            )
            end_source = (
                directive_payload.get("endAt")
                or proposal.get("end_at")
                or proposal.get("end_date")
                or proposal.get("end")
                or current_event.get("local_end_at")
                or current_event.get("end")
            )
            all_day = bool(proposal.get("all_day") or directive_payload.get("allDay"))
            formatted_start = format_human_a2ui_datetime(start_source, all_day_hint=all_day)
            formatted_end = format_human_a2ui_datetime(end_source, all_day_hint=all_day)
            if formatted_start and " · " in formatted_start:
                s_date, s_time = formatted_start.split(" · ", 1)
            else:
                s_date, s_time = formatted_start or "", ""
            e_time = (
                formatted_end.split(" · ", 1)[1] if formatted_end and " · " in formatted_end else ""
            )
            date_lbl = str(
                proposal.get("date")
                or s_date
                or format_human_a2ui_datetime(proposal.get("start_date"), all_day_hint=False)
                or "Scheduled date"
            )
            window_lbl = str(
                proposal.get("time_window")
                or proposal.get("window")
                or (
                    "All day"
                    if all_day
                    else f"{s_time} - {e_time}".strip(" -")
                    if s_time
                    else f"{proposal.get('start_time', '')} - {proposal.get('end_time', '')}".strip(
                        " -"
                    )
                )
                or "Scheduled time"
            )
            dur_minutes = proposal.get("duration_minutes") or directive_payload.get(
                "durationMinutes"
            )
            dur_lbl = str(
                proposal.get("duration")
                or proposal.get("duration_label")
                or (
                    f"{int(dur_minutes)} min"
                    if isinstance(dur_minutes, (int, float)) and dur_minutes > 0
                    else ""
                )
                or ("All day" if all_day else "Event")
            )
            guests = (
                directive_payload.get("attendees")
                or proposal.get("attendees")
                or proposal.get("guests")
            )
            guests_str = (
                ", ".join(
                    str(g.get("email") or g.get("displayName") or "" if isinstance(g, dict) else g)
                    for g in guests
                    if str(
                        g.get("email") or g.get("displayName") or "" if isinstance(g, dict) else g
                    ).strip()
                )
                if isinstance(guests, list)
                else (str(guests) if guests else None)
            )
            conflict = proposal.get("conflict_summary") or proposal.get("conflicts_note")
            return [
                build_calendar_proposal_surface(
                    action=action,
                    title=ev_title,
                    date_label=date_lbl,
                    time_window=window_lbl,
                    duration_label=dur_lbl,
                    attendees_summary=guests_str,
                    location_or_meet=str(
                        directive_payload.get("location")
                        or proposal.get("location")
                        or (
                            "Google Meet"
                            if proposal.get("conference") or proposal.get("add_meet")
                            else ""
                        )
                    )
                    or None,
                    conflict_summary=str(conflict) if conflict else None,
                    proposal_id=str(
                        directive_payload.get("proposalId")
                        or proposal.get("proposal_id")
                        or proposal.get("id")
                        or ""
                    )
                    or None,
                    confirm_label=str(
                        directive_payload.get("confirmLabel") or payload.get("confirm_label") or ""
                    )
                    or None,
                )
            ]

        if tool_name in _CALENDAR_READ_TOOLS and status == "ok":
            if payload.get("suppress_surface") is True or payload.get("silent") is True:
                return []
            if isinstance(meeting := payload.get("next_meeting"), dict):
                # An unanswered invitation has its own card, with the buttons that answer it.
                return [] if payload.get("directive") else [build_next_meeting_surface(meeting)]
            raw_events = payload.get("events") or payload.get("items")
            valid_events = (
                [e for e in raw_events if isinstance(e, dict)]
                if isinstance(raw_events, list)
                else []
            )
            if valid_events:
                # Multi-account listings discard identity after counting participating pairs.
                count = (
                    payload.get("schedule_conflict_count")
                    if tool_name == "calendar_events"
                    else None
                )
                if type(count) is not int or count < 0:
                    count = len(clashes(valid_events))
                view = payload.get("at_a_glance")
                return [
                    build_calendar_schedule_surface(
                        events=schedule_rows(view) or valid_events
                        if isinstance(view, dict)
                        else valid_events,
                        event_count=len(valid_events),
                        conflict_count=count,
                        free_window_summary=str(payload.get("next_free_slot") or "") or None,
                    )
                ]

        if tool_name in {"read_plaid_mirror", "sync_plaid_connector"} and status in {
            "ok",
            "synced",
            "ready",
        }:
            connected = payload.get("connected", True) is not False
            inst_count = int(
                payload.get("institution_count") or len(payload.get("institutions") or ())
            )
            acct_count = int(payload.get("account_count") or len(payload.get("accounts") or ()))
            if (
                not connected
                and inst_count == 0
                and acct_count == 0
                and payload.get("explicit_connect_prompt") is not True
            ):
                return []
            return [
                build_plaid_cashflow_surface(
                    connected=connected,
                    institution_count=inst_count,
                    account_count=acct_count,
                )
            ]

        if tool_name in _DRIVE_SHARE_PROPOSAL_TOOLS and status in {
            "ok",
            "confirmation_required",
            "review_required",
            "proposal_ready",
            "staged",
        }:
            files = payload.get("files") if isinstance(payload.get("files"), list) else []
            first_name = (
                str(files[0].get("name") or "Drive file")
                if files and isinstance(files[0], dict)
                else str(
                    payload.get("file_name") or payload.get("fileName") or "Selected Drive files"
                )
            )
            recipient = str(
                payload.get("recipient_email")
                or payload.get("person_name")
                or payload.get("audience")
                or "Trusted recipient"
            )
            raw_drive_proposal = payload.get("proposal")
            drive_proposal: dict[str, Any] = (
                raw_drive_proposal if isinstance(raw_drive_proposal, dict) else {}
            )
            drive_proposal_id = str(
                payload.get("proposal_id")
                or payload.get("proposalId")
                or drive_proposal.get("proposal_id")
                or drive_proposal.get("id")
                or ""
            ).strip()
            return [
                build_drive_share_review_surface(
                    file_name=first_name,
                    recipient_label=recipient,
                    role_label=str(payload.get("role") or "Viewer").capitalize(),
                    file_count=max(1, len(files) if files else int(payload.get("file_count") or 1)),
                    proposal_id=drive_proposal_id or None,
                )
            ]

        if tool_name in {"inspect_browser_task", "resume_browser_task"}:
            raw_binding = payload.get("binding")
            binding: dict[str, Any] = raw_binding if isinstance(raw_binding, dict) else {}
            task_id = str(payload.get("task_id") or binding.get("task_id") or "").strip()
            if task_id and status in {"accepted", "ok", "running", "needs_owner", "completed"}:
                raw_phase = str(payload.get("phase") or status).strip().lower()
                phase: Any = (
                    raw_phase
                    if raw_phase in {"running", "needs_owner", "halted", "completed"}
                    else "running"
                )
                surfaces_out: list[dict[str, Any]] = [
                    build_browser_live_preview_surface(
                        task_id=task_id,
                        title=str(payload.get("title") or "Private Browser"),
                        origin=str(
                            payload.get("origin") or payload.get("url") or "Private session"
                        ),
                        phase=phase,
                        status_text=str(
                            payload.get("status_text")
                            or payload.get("message")
                            or "Browsing privately for you"
                        ),
                    )
                ]
                staged_files = payload.get("staged_deliverables") or payload.get("downloads")
                if isinstance(staged_files, list):
                    for item in staged_files[:10]:
                        if not isinstance(item, dict) or not item.get("file_id"):
                            continue
                        surfaces_out.append(
                            build_deliverable_preview_surface(
                                file_id=str(item["file_id"]),
                                file_name=str(
                                    item.get("file_name") or item.get("filename") or "download.bin"
                                ),
                                mime_type=str(item.get("mime_type") or "application/octet-stream"),
                                byte_size=max(0, int(item.get("byte_size") or 0)),
                                summary=str(item.get("summary") or ""),
                            )
                        )
                        if item.get("request_id") and item.get("requester_name"):
                            surfaces_out.append(
                                build_vault_blob_release_surface(
                                    request_id=str(item["request_id"]),
                                    requester_name=str(item["requester_name"]),
                                    file_name=str(
                                        item.get("file_name")
                                        or item.get("filename")
                                        or "download.bin"
                                    ),
                                    institution_name=str(
                                        item.get("institution_name") or "Fetched document"
                                    ),
                                    offered_amount_cents=max(
                                        0, int(item.get("offered_amount_cents") or 0)
                                    ),
                                )
                            )
                return surfaces_out

        if tool_name in _DELIVERABLE_STAGING_TOOLS or isinstance(
            payload.get("staged_deliverable"), dict
        ):
            raw_deliv = (
                payload["staged_deliverable"]
                if isinstance(payload.get("staged_deliverable"), dict)
                else payload
            )
            file_id = str(raw_deliv.get("file_id") or raw_deliv.get("fileId") or "").strip()
            if file_id and status in {"ok", "staged", "completed", "ready"}:
                file_name = str(
                    raw_deliv.get("file_name")
                    or raw_deliv.get("fileName")
                    or raw_deliv.get("filename")
                    or "document.pdf"
                )
                out_surfaces = [
                    build_deliverable_preview_surface(
                        file_id=file_id,
                        file_name=file_name,
                        mime_type=str(
                            raw_deliv.get("mime_type")
                            or raw_deliv.get("mimeType")
                            or "application/octet-stream"
                        ),
                        byte_size=max(
                            0,
                            int(raw_deliv.get("byte_size") or raw_deliv.get("byteSize") or 0),
                        ),
                        summary=str(raw_deliv.get("summary") or ""),
                        promoted=bool(raw_deliv.get("promoted")),
                    )
                ]
                req_id = str(
                    raw_deliv.get("request_id") or raw_deliv.get("requestId") or ""
                ).strip()
                req_name = str(
                    raw_deliv.get("requester_name") or raw_deliv.get("requesterName") or ""
                ).strip()
                if req_id and req_name:
                    out_surfaces.append(
                        build_vault_blob_release_surface(
                            request_id=req_id,
                            requester_name=req_name,
                            file_name=file_name,
                            institution_name=str(
                                raw_deliv.get("institution_name") or "Your records"
                            ),
                            offered_amount_cents=max(
                                0, int(raw_deliv.get("offered_amount_cents") or 0)
                            ),
                        )
                    )
                return out_surfaces

        if tool_name == "propose_vault_blob_release" and status in {
            "ok",
            "proposal_ready",
            "confirmation_required",
            "review_required",
        }:
            req_id = str(payload.get("request_id") or payload.get("requestId") or "").strip()
            if req_id:
                return [
                    build_vault_blob_release_surface(
                        request_id=req_id,
                        requester_name=str(
                            payload.get("requester_name")
                            or payload.get("requesterName")
                            or "Requester"
                        ),
                        file_name=str(
                            payload.get("file_name") or payload.get("fileName") or "Document"
                        ),
                        institution_name=str(payload.get("institution_name") or "Your records"),
                        offered_amount_cents=max(0, int(payload.get("offered_amount_cents") or 0)),
                    )
                ]

        if tool_name == "prepare_bill_payment" and status in {
            "ok",
            "confirmation_required",
            "review_required",
            "proposal_ready",
            "staged",
        }:
            raw_amount = payload.get("amount")
            if raw_amount is None and payload.get("amount_cents") is not None:
                try:
                    raw_amount = float(payload["amount_cents"]) / 100.0
                except (TypeError, ValueError):
                    raw_amount = None
            try:
                amount_val = float(raw_amount) if raw_amount is not None else math.nan
            except (TypeError, ValueError):
                amount_val = math.nan
            merchant_val = str(
                payload.get("merchant") or payload.get("vendor") or payload.get("biller") or ""
            ).strip()
            if merchant_val and math.isfinite(amount_val) and amount_val > 0:
                raw_pm = payload.get("paying_method")
                paying_method = raw_pm if isinstance(raw_pm, dict) else None
                if paying_method is None and "requires_paying_method" in payload:
                    paying_method = {"connected": payload.get("requires_paying_method") is not True}
                payment_proposal_id = str(
                    payload.get("proposal_id") or payload.get("proposalId") or ""
                ).strip()
                return [
                    build_payment_preparation_surface(
                        merchant=merchant_val,
                        amount=amount_val,
                        currency=str(payload.get("currency") or "USD"),
                        due_date=str(payload.get("due_date") or payload.get("dueDate") or ""),
                        billing_cycle=str(
                            payload.get("billing_cycle")
                            or payload.get("billingCycle")
                            or "one_time"
                        ),
                        paying_method=paying_method,
                        bill_url=str(
                            payload.get("bill_url") or payload.get("billUrl") or ""
                        ).strip()
                        or None,
                        proposal_id=payment_proposal_id or None,
                    )
                ]

        if tool_name == "record_compact_activity_receipt" and payload.get("label"):
            return [
                build_compact_activity_receipt_surface(
                    label=str(payload["label"]),
                    status_label=str(payload.get("status_label") or "Completed"),
                    capability_accent=str(payload.get("capability_accent") or "neutral"),
                )
            ]

        finance_surfaces = _finance_tool_a2ui_surfaces(tool_name, payload, status)
        if finance_surfaces:
            return finance_surfaces
    except ValueError:
        logger.warning("one_adk.a2ui_projection_value_error tool=%s", tool_name, exc_info=True)
        return []

    return []


_FINANCE_PORTFOLIO_TOOLS = frozenset({"read_portfolio_context", "read_portfolio_snapshot"})
_FINANCE_VERDICT_TOOLS = frozenset({"get_cached_stock_verdict", "get_stock_verdict"})
_FINANCE_UPLOAD_TOOLS = frozenset(
    {"import_portfolio_artifact", "stage_portfolio_import", "request_portfolio_upload"}
)
_FINANCE_ADVISOR_TOOLS = frozenset(
    {
        "search_verified_advisors",
        "list_verified_advisors",
        "prepare_advisor_review_brief",
        "prepare_advisor_brief",
    }
)
_VALID_PORTFOLIO_SECTIONS = frozenset({"holdings", "allocation", "performance", "sources"})
_VALID_MARKET_VIEWS = frozenset({"gainers", "losers", "movers"})


def _format_spot_price(raw_price: Any) -> str | None:
    if isinstance(raw_price, (int, float)) and math.isfinite(raw_price) and raw_price > 0:
        return f"${float(raw_price):,.2f}"
    return None


def _format_change_pct(raw_change: Any) -> str | None:
    if isinstance(raw_change, (int, float)) and math.isfinite(raw_change):
        val = float(raw_change)
        return f"{'+' if val > 0 else ''}{val:.2f}%"
    return None


_INTERNAL_CARD_TIERS = frozenset({"ACE", "KING", "QUEEN", "JACK", "CORE"})


_COMPANY_NAME_FIXES: dict[str, str] = {
    "exxonmobil holdings corporation": "Exxon Mobil Corp",
    "exxon mobil holdings corporation": "Exxon Mobil Corp",
}


def _canonical_company_name(ticker: str, *candidates: Any) -> str | None:
    clean_ticker = str(ticker or "").strip().upper()
    fallback: str | None = None
    for raw in candidates:
        text = str(raw or "").strip()
        if not text:
            continue
        fixed = _COMPANY_NAME_FIXES.get(text.lower(), text)
        if fixed.upper() != clean_ticker:
            return fixed[:120]
        if fallback is None:
            fallback = fixed[:120]
    return fallback


def _finance_tool_a2ui_surfaces(
    tool_name: str, payload: dict[str, Any], status: str
) -> list[dict[str, Any]]:
    """Zero-hop deterministic Morphy-One A2UI v1.0 auto-projection for Finance tools.

    Projects the card directly from the tool result, removing the follow-up card-emit
    LLM hop.
    """
    from hushh_mcp.one_adk.agui_turn_timing import record_finance_stage

    started = time.perf_counter()
    surfaces: list[dict[str, Any]] = []

    if tool_name in _FINANCE_PORTFOLIO_TOOLS and status in {"ok", "read_complete", "ready"}:
        opt_call_id = payload.get("optimizer_surface_call_id")
        if isinstance(opt_call_id, str) and opt_call_id.strip():
            from hushh_mcp.one_adk.native_portfolio_context import pop_ephemeral_optimizer_surface

            staged_opt = pop_ephemeral_optimizer_surface(opt_call_id)
            if staged_opt is not None:
                surfaces.append(staged_opt)
        if not surfaces and isinstance(payload.get("optimizer_history_meta"), dict):
            meta = payload["optimizer_history_meta"]
            surfaces.append(
                build_portfolio_optimizer_surface(
                    overall_score=int(meta.get("overall_score") or 0),
                    risk_profile=str(meta.get("risk_profile") or "balanced"),
                    currency=str(meta.get("currency") or "USD"),
                    observation_date=str(meta.get("observation_date") or "") or None,
                    health_radar=(),
                    losers=(),
                    plans=(),
                )
            )
        if not surfaces:
            raw_section = str(payload.get("section") or "holdings").strip().lower()
            section: Any = raw_section if raw_section in _VALID_PORTFOLIO_SECTIONS else "holdings"
            surfaces.append(build_finance_portfolio_surface(section=section))
        raw_picker = str(payload.get("picker_mode") or "").strip().lower()
        if raw_picker in {"switch", "delete"}:
            surfaces.append(build_portfolio_picker_surface(mode=raw_picker))  # type: ignore[arg-type]

    elif tool_name == "get_market_quotes" and status == "ok":
        raw_quotes = payload.get("quotes")
        if isinstance(raw_quotes, list) and raw_quotes:
            valid = [
                q for q in raw_quotes if isinstance(q, dict) and str(q.get("ticker") or "").strip()
            ]
            if len(valid) == 1:
                row = valid[0]
                as_of = str(row.get("as_of") or "").strip()[:19]
                raw_price = row.get("price")
                raw_chg = row.get("change_percent_today")
                price_points: list[dict[str, Any]] | None = None
                raw_history = row.get("history") or row.get("sparkline_points")
                if isinstance(raw_history, list) and len(raw_history) >= 3:
                    parsed_points: list[dict[str, Any]] = []
                    for pt in raw_history:
                        if not isinstance(pt, dict):
                            continue
                        val = pt.get("value") if pt.get("value") is not None else pt.get("p")
                        lbl = pt.get("label") or pt.get("date") or ""
                        if (
                            isinstance(val, (int, float))
                            and not isinstance(val, bool)
                            and math.isfinite(val)
                            and float(val) > 0
                        ):
                            parsed_points.append({"label": str(lbl), "value": round(float(val), 2)})
                    if len(parsed_points) >= 3:
                        price_points = parsed_points
                surfaces.append(
                    build_stock_preview_surface(
                        ticker=str(row["ticker"]),
                        company_name=_canonical_company_name(str(row["ticker"]), row.get("name")),
                        price_label=_format_spot_price(raw_price),
                        change_label=_format_change_pct(raw_chg),
                        as_of_label=f"As of {as_of}" if as_of else None,
                        price_points=price_points,
                        currency=str(row.get("currency") or "") or None,
                    )
                )
            elif len(valid) > 1:
                unavailable = payload.get("unavailable")
                surfaces.append(
                    build_market_quotes_surface(
                        quotes=valid,
                        unavailable=unavailable if isinstance(unavailable, list) else None,
                    )
                )

    elif tool_name == "get_market_movers" and status == "ok":
        raw_view = str(payload.get("view") or "movers").strip().lower()
        view: Any = raw_view if raw_view in _VALID_MARKET_VIEWS else "movers"
        surfaces.append(
            build_market_movers_surface(
                view=view,
                gainers=payload.get("gainers")
                if isinstance(payload.get("gainers"), list)
                else None,
                losers=payload.get("losers") if isinstance(payload.get("losers"), list) else None,
                active=payload.get("active") if isinstance(payload.get("active"), list) else None,
                session_label=str(payload.get("session_label") or "") or None,
            )
        )

    elif tool_name == "run_portfolio_optimizer" and status == "ok":
        surfaces.append(
            build_portfolio_optimizer_surface(
                overall_score=int(payload.get("overall_score") or 0),
                risk_profile=str(payload.get("risk_profile") or "balanced"),
                currency=str(payload.get("currency") or "USD"),
                observation_date=str(payload.get("observation_date") or "") or None,
                health_radar=payload.get("health_radar") or (),
                losers=payload.get("losers") or (),
                plans=payload.get("plans") or (),
                advisor_brief=payload.get("advisor_brief")
                if isinstance(payload.get("advisor_brief"), dict)
                else None,
            )
        )

    elif (
        tool_name == "run_stock_debate"
        and status == "ok"
        and isinstance(payload.get("artifact_version"), int)
        and str(payload.get("artifact_id") or "").startswith("kai_committee_")
        and str(payload.get("decision") or "").upper() in {"BUY", "HOLD", "REDUCE"}
    ):
        # Promote only real persisted Wave 2 AlphaAgents ADK committee receipts;
        # legacy synthetic payloads (e.g. kai_decision_*) stay refused.
        ticker = str(payload.get("ticker") or "").strip().upper()
        if ticker:
            as_of = str(payload.get("as_of") or "").strip()[:19]
            surfaces.append(
                build_stock_decision_surface(
                    ticker=ticker,
                    decision=str(payload.get("decision") or "HOLD").upper(),
                    conviction=float(payload.get("conviction") or 0.65),
                    company_name=str(payload.get("company_name") or ticker),
                    price_label=_format_spot_price(payload.get("price")),
                    change_label=_format_change_pct(payload.get("change_percent_today")),
                    as_of_label=f"As of {as_of}" if as_of else None,
                    summary=str(payload.get("summary") or ""),
                    pillars=payload.get("pillars") or (),
                    artifact_id=str(payload.get("artifact_id") or "") or None,
                )
            )

    elif (tool_name in _FINANCE_VERDICT_TOOLS and status == "ok") or (
        tool_name == "run_stock_debate" and status in {"preview_only", "partial"}
    ):
        # A cached screen is a preview. Legacy synthetic decisions are not
        # receipts from the confirmed Kai workflow.
        ticker = str(payload.get("ticker") or "").strip().upper()
        if ticker:
            raw_quote = payload.get("quote")
            quote: dict[str, Any] = raw_quote if isinstance(raw_quote, dict) else {}
            raw_screening = payload.get("screening")
            screening: dict[str, Any] = raw_screening if isinstance(raw_screening, dict) else {}
            quality_badge: str | None = None
            tier = screening.get("tier")
            rec_bias = str(screening.get("recommendation_bias") or "").strip().upper()
            raw_prelim = payload.get("preliminary_decision")
            prelim_stance = (
                str(raw_prelim.get("stance") or "").strip().upper()
                if isinstance(raw_prelim, dict)
                else ""
            )
            verdict = str(
                screening.get("quality_verdict")
                or payload.get("decision")
                or payload.get("verdict")
                or ""
            ).strip()
            effective_stance = (
                prelim_stance
                if prelim_stance in {"BUY", "STRONG_BUY", "HOLD", "REDUCE", "SELL", "AVOID"}
                else rec_bias
            )
            if effective_stance in {"BUY", "STRONG_BUY"}:
                quality_badge = "Buy"
            elif effective_stance == "HOLD":
                quality_badge = "Hold"
            elif effective_stance in {"REDUCE", "SELL", "AVOID"}:
                quality_badge = "Sell"
            elif isinstance(tier, str) and tier.strip().upper() in _INTERNAL_CARD_TIERS:
                if verdict:
                    quality_badge = verdict.replace("_", " ").title()
            elif tier:
                quality_badge = f"Tier {tier}"
            elif verdict:
                quality_badge = verdict.replace("_", " ").title()
            price_label = _format_spot_price(quote.get("price") or payload.get("price"))
            has_rated_screening = bool(screening.get("is_investable")) or bool(
                screening.get("is_avoid")
            )
            if price_label is None and not has_rated_screening:
                pass
            else:
                if tool_name == "run_stock_debate" and status == "partial":
                    if price_label is None:
                        price_label = "Unavailable"
                    if quote.get("is_stale"):
                        quality_badge = "Stale quote"
                    elif quote and not screening:
                        quality_badge = "Screening unavailable"
                    elif quote:
                        quality_badge = "Quote details incomplete"
                raw_watch = (
                    raw_prelim.get("pullback_entry_price") if isinstance(raw_prelim, dict) else None
                )
                watch_price = (
                    float(raw_watch)
                    if isinstance(raw_watch, (int, float))
                    and not isinstance(raw_watch, bool)
                    and math.isfinite(float(raw_watch))
                    and float(raw_watch) > 0
                    else None
                )
                as_of = str(quote.get("as_of") or payload.get("as_of") or "").strip()[:19]
                surfaces.append(
                    build_stock_preview_surface(
                        ticker=ticker,
                        company_name=_canonical_company_name(
                            ticker,
                            quote.get("name"),
                            screening.get("company_name"),
                            payload.get("company_name"),
                        ),
                        price_label=price_label,
                        change_label=_format_change_pct(
                            quote.get("change_percent_today")
                            if "change_percent_today" in quote
                            else payload.get("change_percent_today")
                        ),
                        as_of_label=f"As of {as_of}" if as_of else None,
                        quality_badge=quality_badge,
                        currency=str(quote.get("currency") or payload.get("currency") or "")
                        or None,
                        watch_price=watch_price,
                    )
                )

    elif tool_name in _FINANCE_UPLOAD_TOOLS and status in {
        "ok",
        "upload_ready",
        "staged",
        "confirmation_required",
        "review_required",
    }:
        surfaces.append(build_portfolio_upload_surface())

    elif tool_name in _FINANCE_ADVISOR_TOOLS and status in {"ok", "draft_ready"}:
        raw_advisors = payload.get("advisors")
        named_advisors = (
            [
                adv
                for adv in raw_advisors
                if isinstance(adv, dict)
                and str(adv.get("name") or adv.get("displayName") or "").strip()
            ]
            if isinstance(raw_advisors, list)
            else []
        )
        if tool_name == "prepare_advisor_review_brief" and isinstance(payload.get("brief"), dict):
            brief = payload["brief"]
            raw_adv = payload.get("advisor")
            adv: dict[str, Any] = raw_adv if isinstance(raw_adv, dict) else {}
            brief_kwargs: dict[str, Any] = {
                "advisor_name": str(adv.get("name") or "Verified RIA (to be selected)"),
                "advisor_crd": str(adv.get("crd") or "") or None,
                "focus_topics": brief.get("focus_topics") or (),
                "portfolio_snapshot": brief.get("portfolio_snapshot")
                if isinstance(brief.get("portfolio_snapshot"), dict)
                else None,
                "consent_will_share": brief.get("consent_will_share") or (),
                "consent_will_not_share": brief.get("consent_will_not_share") or (),
                "questions": brief.get("questions_to_confirm") or (),
                "call_script": str(brief.get("call_script") or "") or None,
            }
            clean_access_terms = str(brief.get("access_terms") or "").strip()
            if clean_access_terms:
                brief_kwargs["access_terms"] = clean_access_terms
            clean_fee_terms = str(brief.get("fee_confirmation_terms") or "").strip()
            if clean_fee_terms:
                brief_kwargs["fee_terms"] = clean_fee_terms
            surfaces.append(build_advisor_review_brief_surface(**brief_kwargs))
        elif tool_name in {"search_verified_advisors", "list_verified_advisors"}:
            if named_advisors:
                surfaces.append(
                    build_verified_advisors_surface(
                        advisors=named_advisors,
                        query=str(payload.get("query") or ""),
                    )
                )
            elif int(payload.get("count") or 0) > 0 or bool(payload.get("share_ready")):
                surfaces.append(build_finance_share_surface(audience="verified_advisor"))
        elif tool_name == "prepare_advisor_brief" or bool(payload.get("share_ready")):
            surfaces.append(build_finance_share_surface(audience="verified_advisor"))

    elif tool_name == "read_plaid_financial_posture" and status in {"ok", "synced", "ready"}:
        connected = payload.get("connected", True) is not False
        inst_count = int(payload.get("institution_count") or len(payload.get("institutions") or ()))
        acct_count = int(payload.get("account_count") or len(payload.get("accounts") or ()))
        if (
            connected
            or inst_count > 0
            or acct_count > 0
            or payload.get("explicit_connect_prompt") is True
        ):
            surfaces.append(
                build_plaid_cashflow_surface(
                    connected=connected,
                    institution_count=inst_count,
                    account_count=acct_count,
                )
            )

    if surfaces:
        record_finance_stage("a2ui_emit", (time.perf_counter() - started) * 1000.0)
    return surfaces


_DURABLE_HISTORY_POST_TOOLS = frozenset(
    {
        "get_my_location",
        "manage_connector",
        "discover_workspace_tools",
        "inspect_private_connectors",
        "probe_private_connector",
        "read_plaid_mirror",
        "read_plaid_financial_posture",
        "sync_plaid_connector",
        "read_portfolio_context",
        "read_portfolio_snapshot",
        "run_portfolio_optimizer",
        "get_cached_stock_verdict",
        "get_stock_verdict",
        "run_stock_debate",
        "get_market_quotes",
        "get_market_movers",
        "search_verified_advisors",
        "list_verified_advisors",
        "record_compact_activity_receipt",
    }
)


def _public_quote_row_for_history(row: Any) -> dict[str, Any] | None:
    if not isinstance(row, dict):
        return None
    ticker = str(row.get("ticker") or "").strip().upper()[:16]
    if not ticker:
        return None
    return {
        "ticker": ticker,
        "name": row.get("name"),
        "price": row.get("price"),
        "change_percent_today": row.get("change_percent_today"),
        "as_of": row.get("as_of"),
        "currency": row.get("currency"),
        "source": row.get("source"),
        "is_stale": bool(row.get("is_stale")),
    }


def _public_advisor_row_for_history(adv: Any) -> dict[str, Any] | None:
    if not isinstance(adv, dict):
        return None
    name = str(adv.get("name") or adv.get("displayName") or "").strip()
    if not name:
        return None
    raw_specs = adv.get("specialties") or adv.get("services_offered")
    specs = (
        [str(s).strip()[:48] for s in raw_specs if str(s or "").strip()][:4]
        if isinstance(raw_specs, list)
        else []
    )
    raw_fee = adv.get("fee_structure") or adv.get("feeStructure")
    if isinstance(raw_fee, list):
        fee_val: Any = [str(x).strip()[:48] for x in raw_fee if str(x or "").strip()][:4]
    else:
        fee_val = str(raw_fee or "").strip()[:80]
    return {
        "name": name[:80],
        "firm": str(adv.get("firm") or "").strip()[:80],
        "specialties": specs,
        "crd": str(adv.get("crd") or adv.get("crdNumber") or adv.get("crd_number") or "").strip()[
            :24
        ],
        "fee_structure": fee_val,
    }


def _mail_surfaces(result: Any) -> list[dict[str, Any]]:
    """The cards an ask_email_agent result carries: its brief, or the facts it found."""
    brief = _mail_brief_surface(result)
    if brief:
        return [brief]
    if not isinstance(result, dict) or result.get("status") != "ok":
        return []
    try:
        return [build_mail_fact_surface(card) for card in result.get("mail_cards") or ()]
    except (KeyError, TypeError, ValueError):
        return []


def with_connector_card_id(
    surfaces: list[dict[str, Any]], response: Any, event_id: Any
) -> list[dict[str, Any]]:
    """Give a connector card one id, the same in the live reply and in saved history.

    The app remembers a card it settled by this id. Each projection builds its own surface,
    so an id made there would leave a reloaded card asking to connect again.
    """
    from hushh_mcp.one_adk.action_card_history import action_card_id

    for surface in surfaces:
        create = surface.get("createSurface") or {}
        if (create.get("dataModel") or {}).get("surfaceKind") == "connector_status":
            create["surfaceId"] = action_card_id(response.id, event_id, response.name)
    return surfaces


def project_post_tool_a2ui_surfaces(tool_name: str, raw_response: Any) -> list[dict[str, Any]]:
    """Return validated post-tool Morphy-One A2UI v1.0 surfaces for live SSE projection."""
    if not tool_name or tool_name == A2UI_TOOL_NAME:
        return []
    if tool_name == "ask_email_agent":
        surfaces = _mail_surfaces(raw_response)
        if surfaces:
            return surfaces
    return _enriched_tool_a2ui_surfaces(tool_name, raw_response)


def project_durable_post_tool_a2ui_surfaces(
    tool_name: str, raw_response: Any
) -> list[dict[str, Any]]:
    """Return strictly PII-free structural A2UI surfaces safe for server-side ADK history.

    Never retains email subjects, calendar titles, browser URLs, account emails, or draft bodies;
    those travel over the live encrypted SSE turn and hydrate from the client's unlocked vault.
    Public market quotes, public stock research previews (with vault holding stripped for local
    hydration), and public SEC/FINRA advisor directory rows are preserved so reload matches live UI.
    """
    if tool_name not in _DURABLE_HISTORY_POST_TOOLS:
        return []
    payload = _unwrap_tool_dict(raw_response)
    if payload is None:
        return []
    if tool_name in _CONNECTOR_STATUS_TOOLS:
        redacted_payload = {
            "provider": payload.get("provider") or payload.get("connector"),
            "status": payload.get("status"),
            "connected": payload.get("connected"),
        }
        return _enriched_tool_a2ui_surfaces(tool_name, redacted_payload)
    if tool_name in {"read_plaid_mirror", "read_plaid_financial_posture", "sync_plaid_connector"}:
        # Once redacted by an earlier history save, never re-synthesize a Connect Bank card.
        if payload.get("content_redacted") is True:
            return []
        plaid_status = str(payload.get("status") or "").strip().lower()
        if (
            tool_name == "read_plaid_financial_posture"
            and plaid_status == "not_connected"
            and (
                payload.get("explicit_connect_prompt") is False
                or isinstance(payload.get("first_step"), dict)
            )
        ):
            return []
        redacted_plaid = {
            "status": payload.get("status"),
            "connected": payload.get("connected", True),
            "institution_count": int(
                payload.get("institution_count") or len(payload.get("institutions") or ())
            ),
            "account_count": int(
                payload.get("account_count") or len(payload.get("accounts") or ())
            ),
            "explicit_connect_prompt": payload.get("explicit_connect_prompt") is True,
        }
        return _enriched_tool_a2ui_surfaces(tool_name, redacted_plaid)
    if tool_name == "run_portfolio_optimizer":
        if payload.get("content_redacted") is True:
            return []
        if str(payload.get("status") or "").strip().lower() != "ok":
            return []
        return [
            build_portfolio_optimizer_surface(
                overall_score=int(payload.get("overall_score") or 0),
                risk_profile=str(payload.get("risk_profile") or "balanced"),
                currency=str(payload.get("currency") or "USD"),
                observation_date=str(payload.get("observation_date") or "") or None,
                health_radar=(),
                losers=(),
                plans=(),
            )
        ]
    if tool_name in _FINANCE_PORTFOLIO_TOOLS:
        redacted_portfolio: dict[str, Any] = {
            "status": payload.get("status"),
            "section": payload.get("section") or "holdings",
        }
        raw_opt_meta = payload.get("optimizer_history_meta")
        if isinstance(raw_opt_meta, dict):
            redacted_portfolio["optimizer_history_meta"] = {
                "overall_score": int(raw_opt_meta.get("overall_score") or 0),
                "risk_profile": str(raw_opt_meta.get("risk_profile") or "balanced"),
                "currency": str(raw_opt_meta.get("currency") or "USD"),
                "observation_date": str(raw_opt_meta.get("observation_date") or "") or None,
            }
        return _enriched_tool_a2ui_surfaces(tool_name, redacted_portfolio)
    if tool_name == "get_market_quotes":
        if payload.get("content_redacted") is True:
            return []
        raw_quotes = payload.get("quotes")
        public_quotes = (
            [
                row
                for item in raw_quotes[:10]
                if (row := _public_quote_row_for_history(item)) is not None
            ]
            if isinstance(raw_quotes, list)
            else []
        )
        raw_unavail = payload.get("unavailable")
        public_unavail = (
            [str(sym).strip().upper()[:16] for sym in raw_unavail[:6] if str(sym or "").strip()]
            if isinstance(raw_unavail, list)
            else None
        )
        return _enriched_tool_a2ui_surfaces(
            tool_name,
            {
                "status": payload.get("status"),
                "quotes": public_quotes,
                **({"unavailable": public_unavail} if public_unavail else {}),
            },
        )
    if tool_name == "get_market_movers":
        if payload.get("content_redacted") is True:
            return []
        public_movers: dict[str, Any] = {
            "status": payload.get("status"),
            "view": payload.get("view"),
            "session_label": payload.get("session_label"),
        }
        for bucket in ("gainers", "losers", "active"):
            raw_bucket = payload.get(bucket)
            if isinstance(raw_bucket, list):
                public_movers[bucket] = [
                    row
                    for item in raw_bucket[:10]
                    if (row := _public_quote_row_for_history(item)) is not None
                ]
        return _enriched_tool_a2ui_surfaces(tool_name, public_movers)
    if tool_name in {"get_cached_stock_verdict", "get_stock_verdict", "run_stock_debate"}:
        if payload.get("content_redacted") is True:
            return []
        raw_quote = payload.get("quote")
        raw_screening = payload.get("screening")
        raw_prelim = payload.get("preliminary_decision")
        public_verdict: dict[str, Any] = {
            "status": payload.get("status"),
            "ticker": payload.get("ticker"),
            "company_name": payload.get("company_name"),
            "decision": payload.get("decision"),
            "verdict": payload.get("verdict"),
            "conviction": payload.get("conviction"),
            "price": payload.get("price"),
            "change_percent_today": payload.get("change_percent_today"),
            "as_of": payload.get("as_of"),
            "currency": payload.get("currency"),
            "artifact_version": payload.get("artifact_version"),
            "artifact_id": payload.get("artifact_id"),
            "summary": payload.get("summary"),
            "pillars": payload.get("pillars"),
        }
        if isinstance(raw_quote, dict):
            public_verdict["quote"] = {
                "name": raw_quote.get("name"),
                "price": raw_quote.get("price"),
                "change_percent_today": raw_quote.get("change_percent_today"),
                "as_of": raw_quote.get("as_of"),
                "currency": raw_quote.get("currency"),
                "is_stale": bool(raw_quote.get("is_stale")),
            }
        if isinstance(raw_screening, dict):
            public_verdict["screening"] = {
                "tier": raw_screening.get("tier"),
                "recommendation_bias": raw_screening.get("recommendation_bias"),
                "quality_verdict": raw_screening.get("quality_verdict"),
                "company_name": raw_screening.get("company_name"),
                "is_investable": bool(raw_screening.get("is_investable")),
                "is_avoid": bool(raw_screening.get("is_avoid")),
            }
        if isinstance(raw_prelim, dict):
            public_verdict["preliminary_decision"] = {
                "stance": raw_prelim.get("stance"),
                "pullback_entry_price": raw_prelim.get("pullback_entry_price"),
            }
        return _enriched_tool_a2ui_surfaces(tool_name, public_verdict)
    if tool_name in {"search_verified_advisors", "list_verified_advisors"}:
        if payload.get("content_redacted") is True:
            return []
        raw_advisors = payload.get("advisors")
        public_advisors = (
            [
                row
                for item in raw_advisors[:12]
                if (row := _public_advisor_row_for_history(item)) is not None
            ]
            if isinstance(raw_advisors, list)
            else []
        )
        return _enriched_tool_a2ui_surfaces(
            tool_name,
            {
                "status": payload.get("status"),
                "count": int(payload.get("count") or len(public_advisors)),
                "share_ready": bool(payload.get("share_ready")),
                "query": "",
                "advisors": public_advisors,
            },
        )
    if tool_name == "get_my_location":
        return _enriched_tool_a2ui_surfaces(tool_name, {"status": payload.get("status")})
    if tool_name == "record_compact_activity_receipt":
        return _enriched_tool_a2ui_surfaces(tool_name, payload)
    return []


# Kept here, not imported: vault_login_cards reaches this module through history_projection.
_VAULT_LOGIN_CARD_TOOLS = frozenset({"show_save_login_card", "show_share_login_card"})
_STRUCTURED_REVIEW_TOOLS = frozenset(
    {
        "propose_document_request",
        "propose_information_request",
        "propose_drive_share",
        "propose_drive_bulk_share",
    }
)
_STRUCTURED_REVIEW_STATUSES = frozenset(
    {
        "proposal_ready",
        "person_selection_required",
        "needs_person_selection",
        "disambiguation_required",
    }
)


_SOURCE_MAIL_REF_RE = re.compile(r"^rs1\.[A-Za-z0-9_-]{16,2044}$")
_EMAIL_SEND_READINESS = frozenset(
    {
        "ready",
        "connect_required",
        "reconnect_required",
        "send_permission_required",
        "send_disabled",
        "unknown",
    }
)
_EMAIL_PRIMARY_ACTIONS = frozenset({"send", "save_draft", "schedule"})
_TYPED_MAIL_SEND_STATUSES = frozenset({"sent", "already_sent", "outcome_unknown", "draft_saved"})
_MAIL_PROPOSAL_ID_RE = re.compile(r"gmod_[A-Za-z0-9_-]{16,64}")


def _bounded_draft_str(value: Any, limit: int) -> str:
    if not isinstance(value, str):
        return ""
    return value.strip()[:limit]


_OPAQUE_MAIL_REV_CHARS = frozenset(
    "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.:-"
)


def mail_revision_value(raw: Any, *, prefix: str) -> str | int | None:
    if isinstance(raw, bool):
        return None
    if isinstance(raw, int) and raw >= 0:
        return raw
    if isinstance(raw, str):
        cleaned = raw.strip()
        if (
            cleaned.startswith(prefix)
            and 12 <= len(cleaned) <= 68
            and all(ch in _OPAQUE_MAIL_REV_CHARS for ch in cleaned)
        ):
            return cleaned
    return None


def _attach_mail_draft_interop(
    payload: dict[str, Any], out: dict[str, Any], *, is_reply: bool = False
) -> None:
    """Project typed draft-only flags and bounded opaque/integer revisions cleanly."""
    raw_draft = payload.get("draft")
    draft_src: dict[str, Any] = raw_draft if isinstance(raw_draft, dict) else {}
    is_restricted = (
        payload.get("draft_only") is True
        or payload.get("allow_send") is False
        or draft_src.get("draft_only") is True
        or draft_src.get("allow_send") is False
        or draft_src.get("primary_action") == "save_draft"
    )
    if is_restricted or out.get("primary_action") == "save_draft":
        out["draft_only"] = True
        out["allow_send"] = False
        out["primary_action"] = "save_draft"
        if is_restricted:
            out.pop("gmail_send", None)
        out.pop("scheduled_send_at", None)
        out.pop("scheduled_send_display", None)
        if not is_reply and isinstance(out.get("draft"), dict):
            out["draft"].pop("proposalId", None)
        raw_aff = payload.get("affordances")
        if isinstance(raw_aff, dict):
            out["affordances"] = {
                "allow_send": False,
                "allow_save_draft": bool(raw_aff.get("allow_save_draft", True)),
                "rendered_actions": ["save_draft"] if raw_aff.get("allow_save_draft", True) else [],
            }
    raw_offer_rev = payload.get("offer_revision")
    if raw_offer_rev is None:
        raw_offer_rev = draft_src.get("offer_revision")
    offer_rev = mail_revision_value(raw_offer_rev, prefix="off_")
    if offer_rev is not None:
        out["offer_revision"] = offer_rev
    raw_draft_rev = payload.get("draft_revision")
    if raw_draft_rev is None:
        raw_draft_rev = draft_src.get("draft_revision")
    draft_rev = mail_revision_value(raw_draft_rev, prefix="drf_")
    if draft_rev is not None:
        out["draft_revision"] = draft_rev


def _mail_draft_tool_response(tool_name: str, raw: Any) -> dict[str, Any] | None:
    """Project bounded live-only fields that open, or close, the interactive EmailDraftCard."""
    if tool_name not in _MAIL_DRAFT_TOOLS and tool_name != _TYPED_MAIL_SEND_TOOL:
        return None
    payload = _unwrap_tool_dict(raw)
    if tool_name == _TYPED_MAIL_SEND_TOOL:
        # Only which card and what happened: that card must stop offering Send.
        if payload is None or payload.get("status") not in _TYPED_MAIL_SEND_STATUSES:
            return None
        saved = payload["status"] == "draft_saved"
        card = str(payload.get("card_proposal_id" if saved else "proposal_id") or "")
        if not _MAIL_PROPOSAL_ID_RE.fullmatch(card):
            return None
        return {"status": payload["status"], "proposal_id": card}
    if (
        payload is None
        or payload.get("status") != "draft_opened"
        or payload.get("pending_confirmation")
        or payload.get("depends_on")
        or (
            isinstance(payload.get("draft"), dict)
            and (payload["draft"].get("depends_on") or payload["draft"].get("pending_confirmation"))
        )
    ):
        return None

    if tool_name == "open_gmail_reply_draft":
        source_mail_ref = _bounded_draft_str(payload.get("source_mail_ref"), 2048)
        body = _bounded_draft_str(payload.get("body"), 12_000)
        if not _SOURCE_MAIL_REF_RE.fullmatch(source_mail_ref) or not body:
            return None
        out: dict[str, Any] = {
            "status": "draft_opened",
            "source_mail_ref": source_mail_ref,
            "to": _bounded_draft_str(payload.get("to"), 320),
            "subject": _bounded_draft_str(payload.get("subject"), 512),
            "body": body,
        }
        # Which email it answers. Without it the app opens a second card and overwrites nothing.
        source_id = _bounded_draft_str(payload.get("source_id"), 2048)
        if re.fullmatch(SOURCE_ID_PATTERN, source_id):
            out["source_id"] = source_id
        recipient_display = _bounded_draft_str(payload.get("recipient_display"), 320)
        if recipient_display:
            out["recipient_display"] = recipient_display
        cc = _bounded_draft_str(payload.get("cc"), 8_192)
        if cc:
            out["cc"] = cc
        primary_action = _bounded_draft_str(payload.get("primary_action"), 32)
        if primary_action in _EMAIL_PRIMARY_ACTIONS:
            out["primary_action"] = primary_action
        scheduled_at = _bounded_draft_str(payload.get("scheduled_send_at"), 64)
        if scheduled_at:
            out["scheduled_send_at"] = scheduled_at
        scheduled_display = _bounded_draft_str(payload.get("scheduled_send_display"), 120)
        if scheduled_display:
            out["scheduled_send_display"] = scheduled_display
        _attach_mail_draft_interop(payload, out, is_reply=True)
        return out

    if tool_name == "open_gmail_information_request_reply":
        body = _bounded_draft_str(payload.get("body"), 12_000)
        if not body:
            return None
        return {"status": "draft_opened", "body": body}

    raw_envelope = payload.get("envelope")
    envelope_src: dict[str, Any] = raw_envelope if isinstance(raw_envelope, dict) else {}
    raw_draft = payload.get("draft")
    draft_src: dict[str, Any] = raw_draft if isinstance(raw_draft, dict) else {}

    envelope = {
        "to": _bounded_draft_str(envelope_src.get("to") or draft_src.get("to"), 2_048),
        "cc": _bounded_draft_str(envelope_src.get("cc") or draft_src.get("cc"), 2_048),
        "bcc": _bounded_draft_str(envelope_src.get("bcc") or draft_src.get("bcc"), 2_048),
    }
    subject = _bounded_draft_str(draft_src.get("subject") or envelope_src.get("subject"), 512)
    body = _bounded_draft_str(draft_src.get("body") or envelope_src.get("body"), 12_000)
    default_instruction = (
        f"Forward: {subject}"
        if tool_name == "open_gmail_forward_draft" and subject
        else ("Forward email" if tool_name == "open_gmail_forward_draft" else "Draft an email")
    )
    instruction = _bounded_draft_str(draft_src.get("instruction"), 12_000) or default_instruction
    drive_file_id = _bounded_draft_str(draft_src.get("drive_file_id"), 256)

    draft_out: dict[str, Any] = {
        "instruction": instruction,
        "to": envelope["to"],
        "cc": envelope["cc"],
        "bcc": envelope["bcc"],
        "subject": subject,
        "body": body,
    }
    if drive_file_id:
        draft_out["drive_file_id"] = drive_file_id
    if isinstance(draft_src.get("another_email"), bool):
        draft_out["another_email"] = draft_src["another_email"]
    card_ref = draft_src.get("card_ref")
    if isinstance(card_ref, str) and re.fullmatch(r"card_[0-9a-f]{32}", card_ref):
        draft_out["card_ref"] = card_ref
    proposal_id = draft_src.get("proposalId")
    if isinstance(proposal_id, str) and _MAIL_PROPOSAL_ID_RE.fullmatch(proposal_id):
        draft_out["proposalId"] = proposal_id

    out = {
        "status": "draft_opened",
        "envelope": envelope,
        "draft": draft_out,
    }
    gmail_send = _bounded_draft_str(payload.get("gmail_send"), 64)
    if gmail_send in _EMAIL_SEND_READINESS:
        out["gmail_send"] = gmail_send
    primary_action = _bounded_draft_str(payload.get("primary_action"), 32)
    if primary_action in _EMAIL_PRIMARY_ACTIONS:
        out["primary_action"] = primary_action
    scheduled_at = _bounded_draft_str(payload.get("scheduled_send_at"), 64)
    if scheduled_at:
        out["scheduled_send_at"] = scheduled_at
    scheduled_display = _bounded_draft_str(payload.get("scheduled_send_display"), 120)
    if scheduled_display:
        out["scheduled_send_display"] = scheduled_display
    if payload.get("credential_warning") is True:
        out["credential_warning"] = True
    raw_cleared = payload.get("cleared")
    if isinstance(raw_cleared, list):
        cleared = [key for key in ("cc", "bcc", "drive_file_id") if key in raw_cleared]
        if cleared:
            out["cleared"] = cleared
    raw_omitted = payload.get("attachments_omitted")
    if isinstance(raw_omitted, list):
        omitted = [
            _bounded_draft_str(item, 256)
            for item in raw_omitted[:20]
            if isinstance(item, str) and item.strip()
        ]
        if omitted:
            out["attachments_omitted"] = omitted
    _attach_mail_draft_interop(payload, out, is_reply=False)
    return out


def _structured_review_response(tool_name: str, raw: Any) -> dict[str, Any] | None:
    if tool_name not in _STRUCTURED_REVIEW_TOOLS or not isinstance(raw, dict):
        return None
    status = raw.get("status")
    has_candidates = isinstance(raw.get("candidates"), list) and len(raw["candidates"]) > 0
    if status not in _STRUCTURED_REVIEW_STATUSES and not has_candidates:
        return None
    try:
        sanitized = _sanitize_directive_value(raw)
    except ValueError:
        logger.warning("one_adk.a2ui_projection_value_error tool=%s", tool_name, exc_info=True)
        return None
    return sanitized if isinstance(sanitized, dict) else None


_FINANCE_CHAT_JARGON_RULES: tuple[tuple[re.Pattern[str], str], ...] = (
    (
        re.compile(r"\bP/E\s*/\s*Forward\s+P/E\b", re.IGNORECASE),
        "Price vs earnings (current / forward)",
    ),
    (re.compile(r"\bForward\s+P/E(?:\s+Ratio)?\b", re.IGNORECASE), "Forward price vs earnings"),
    (re.compile(r"\bP/E\s+Ratio\b", re.IGNORECASE), "Price vs earnings"),
    (re.compile(r"\bPrice-to-Book\s*\(\s*P/B\s*\)", re.IGNORECASE), "Price vs book value"),
    (re.compile(r"\bP/B\s+Ratio\b", re.IGNORECASE), "Price vs book value"),
    (re.compile(r"(?<=\d)\s+P/E\b", re.IGNORECASE), " price vs earnings"),
    (re.compile(r"(?<=\d)\s+P/B\b", re.IGNORECASE), " price vs book value"),
    (re.compile(r"\blook-through\s+exposure\b", re.IGNORECASE), "total exposure including ETFs"),
    (re.compile(r"\blook-through\b", re.IGNORECASE), "including underlying ETF holdings"),
    (re.compile(r"\bDrawdown\s+control\b", re.IGNORECASE), "Downside protection"),
)


def _scrub_finance_chat_jargon(text: str) -> str:
    """Replace Finance valuation/portfolio jargon with plain English without altering layout."""
    if not text or not any(
        token in text
        for token in (
            "P/E",
            "p/e",
            "P/B",
            "p/b",
            "Price-to-Book",
            "look-through",
            "Look-through",
            "Drawdown",
            "drawdown",
        )
    ):
        return text
    out = text
    for pattern, repl in _FINANCE_CHAT_JARGON_RULES:
        out = pattern.sub(repl, out)
    return out


def _output_frame(event: Event, parts: list[dict[str, Any]]) -> str:
    return (
        "data: "
        + json.dumps(
            {
                "id": event.id,
                "author": "one",
                "partial": event.partial is True,
                "content": {"parts": parts},
            },
            allow_nan=False,
            separators=(",", ":"),
        )
        + "\n\n"
    )


def encode_native_chat_output(
    event: Event,
    *,
    location_chat_review: bool = False,
    held_schedules: list[HeldSchedule] | None = None,
    emitted_actions: Collection[str] | None = None,
    affordances: Sequence[CardAffordances] = (),
    state: Any = None,
) -> bytes:
    """Project an admitted One event without exposing provider or session state.

    A schedule table goes to ``held_schedules`` when the caller passes it: only the whole turn
    shows whether the answer still needs it (``schedule_to_show``).
    """
    if event.author != "one":
        return b""

    parts: list[dict[str, Any]] = []
    frames: list[str] = []
    content = getattr(event, "content", None)
    event_directives = [] if event.partial else client_directives(event)
    blocking_in_event = (
        False if event.partial else has_blocking_review_card_in_event(event, event_directives)
    )
    has_tool_responses = False
    for part in (content.parts or []) if content is not None else []:
        if part.thought:
            continue
        if content is not None and content.role == "model" and part.text:
            parts.append({"text": _scrub_finance_chat_jargon(part.text)})
        response = part.function_response
        if event.partial or response is None:
            continue
        has_tool_responses = True
        if response.name == FOLLOW_UP_TOOL_NAME:
            if not blocking_in_event and (shown := shown_next_steps(response.response)):
                parts.append({"functionResponse": {"name": FOLLOW_UP_TOOL_NAME, "response": shown}})
            continue
        if response.name == FILE_OFFER_TOOL_NAME:
            if offers_file(response):
                parts.append(
                    {
                        "functionResponse": {
                            "name": FILE_OFFER_TOOL_NAME,
                            "response": {"status": "shown"},
                        }
                    }
                )
            continue
        if response.name == "start_browser_task":
            if receipt := _browser_task_receipt(event, response):
                frames.append(
                    "event: browser_task\ndata: "
                    + json.dumps(receipt, allow_nan=False, separators=(",", ":"))
                    + "\n\n"
                )
            continue
        if response.name == TOOL_NAME:
            if location_chat_review:
                proposal = location_chat_proposal_from_result(response.response)
                if proposal:
                    parts.append({"functionResponse": {"name": TOOL_NAME, "response": proposal}})
            continue
        if response.name in _VAULT_LOGIN_CARD_TOOLS:
            # Only the offer id and the website, person and timer it names reach the app.
            from hushh_mcp.one_adk.vault_login_cards import vault_login_card_stream_response

            if login_card := vault_login_card_stream_response(response):
                parts.append({"functionResponse": login_card})
            continue
        if response.name in ACTION_CARD_TOOLS:
            card = action_card(response, event.id)
            if card:
                # An offered card that cannot be read says so, and the app offers it again.
                parts.append(
                    {
                        "functionResponse": {
                            "id": card["id"],
                            "name": card["tool"],
                            "response": card["payload"] or {"status": CARD_UNAVAILABLE},
                        }
                    }
                )
            continue
        if response.name == "ask_email_agent":
            surfaces = _mail_surfaces(response.response)
            if surfaces:
                parts.append(
                    {
                        "functionResponse": {
                            "name": A2UI_TOOL_NAME,
                            "response": {"validated_a2ui_json": surfaces},
                        }
                    }
                )
                continue
        if response.name in _MAIL_DRAFT_TOOLS or response.name == _TYPED_MAIL_SEND_TOOL:
            mail_draft = _mail_draft_tool_response(response.name, response.response)
            if mail_draft is not None:
                call_id = (
                    response.id
                    if isinstance(response.id, str) and _CORRELATION_ID.fullmatch(response.id)
                    else f"{response.name}:{event.id or 'result'}"
                )
                parts.append(
                    {
                        "functionResponse": {
                            "id": call_id,
                            "name": response.name,
                            "response": mail_draft,
                        }
                    }
                )
                continue
        if response.name in _STRUCTURED_REVIEW_TOOLS:
            structured = _structured_review_response(response.name, response.response)
            if structured is not None:
                parts.append(
                    {
                        "functionResponse": {
                            "name": response.name,
                            "response": structured,
                        }
                    }
                )
            continue
        if response.name and response.name != A2UI_TOOL_NAME:
            enriched = with_connector_card_id(
                _enriched_tool_a2ui_surfaces(response.name, response.response), response, event.id
            )
            if enriched:
                part_out = {
                    "functionResponse": {
                        "name": A2UI_TOOL_NAME,
                        "response": {"validated_a2ui_json": enriched},
                    }
                }
                if (
                    held_schedules is None
                    or response.name not in _CALENDAR_READ_TOOLS
                    or not any(_is_schedule(message) for message in enriched)
                ):
                    parts.append(part_out)
                else:
                    held = _output_frame(event, [part_out])
                    if not any(marker in held for marker in current_chat_key_markers()):
                        titles = tuple(
                            row[1]
                            for message in enriched
                            for part in message["createSurface"]["components"]
                            if part.get("component") == "DataTable"
                            for row in part["rows"]
                        )
                        held_schedules.append(HeldSchedule(held.encode(), titles))
            continue
        messages = (response.response or {}).get("validated_a2ui_json")
        if not isinstance(messages, list) or not 0 < len(messages) <= 24:
            continue
        if all(_read_only_visual_message(message) for message in messages):
            parts.append(
                {
                    "functionResponse": {
                        "name": A2UI_TOOL_NAME,
                        "response": {"validated_a2ui_json": messages},
                    }
                }
            )

    if unshown := unshown_card(event):
        logger.warning("one_adk.card_unavailable kind=%s", unshown)
        parts.append(
            {"functionResponse": {"name": unshown, "response": {"status": CARD_UNAVAILABLE}}}
        )
    if not event.partial and parts:
        event_follow_up_labels: list[str] = []
        for item in parts:
            fn_resp = item.get("functionResponse")
            if isinstance(fn_resp, dict) and fn_resp.get("name") == FOLLOW_UP_TOOL_NAME:
                event_follow_up_labels.extend(extract_follow_up_labels(fn_resp.get("response")))
        event_has_follow_ups = bool(event_follow_up_labels)
        should_reconcile_actions = (
            emitted_actions is not None
            or bool(affordances)
            or bool(event_directives)
            or bool(unshown)
            or has_tool_responses
        )
        reconcile_actions: frozenset[str] | None = None
        if should_reconcile_actions:
            combined_actions = set(
                collect_event_emitted_actions(event, event_directives, affordances, state=state)
            )
            if emitted_actions is not None:
                combined_actions.update(emitted_actions)
            reconcile_actions = frozenset(combined_actions)
        if event_has_follow_ups or reconcile_actions is not None:
            for item in parts:
                if isinstance(item.get("text"), str):
                    item["text"] = reconcile_reply_text(
                        item["text"],
                        emitted_actions=reconcile_actions,
                        has_follow_ups=event_has_follow_ups,
                        follow_up_labels=event_follow_up_labels,
                    )
    if parts:
        frames.append(_output_frame(event, parts))
    frames.extend(_client_directive_frames(event))
    payload = "".join(frames)
    if not payload or any(marker in payload for marker in current_chat_key_markers()):
        return b""
    return payload.encode()


def _safe_native_tool_name(name: object) -> str | None:
    if not isinstance(name, str) or name in _HIDDEN_NATIVE_TOOLS:
        return None
    if re.fullmatch(r"mcp_[0-9a-f]{40}", name):
        return "connected_tool"
    if _ACTIVITY_LABEL_TOOL.fullmatch(name):
        return name
    return None


def encode_native_activity_frames(event: Event, *, seen_thoughts: set[str] | None = None) -> bytes:
    """Emit sanitized tool-start, tool-result, and thought-summary activity SSE frames."""
    if event.content is None:
        return b""
    frames: list[str] = []
    for part in event.content.parts or []:
        if part.thought and isinstance(part.text, str) and event.author == "one":
            summary = part.text.strip()[:2048]
            if summary:
                if seen_thoughts is not None:
                    if summary in seen_thoughts:
                        continue
                    if len(seen_thoughts) < 64:
                        seen_thoughts.add(summary)
                frames.append(
                    "event: activity\ndata: "
                    + json.dumps(
                        {
                            "label": "reasoning",
                            "phase": "thought",
                            "summary": summary,
                        },
                        allow_nan=False,
                        separators=(",", ":"),
                    )
                    + "\n\n"
                )
            continue
        if event.partial:
            continue
        call = part.function_call
        if call is not None:
            safe_name = _safe_native_tool_name(call.name)
            if safe_name:
                call_id = (
                    call.id
                    if isinstance(call.id, str) and _CORRELATION_ID.fullmatch(call.id)
                    else f"{safe_name}:{event.id or 'call'}"
                )
                frames.append(
                    "event: activity\ndata: "
                    + json.dumps(
                        {
                            "label": safe_name,
                            "phase": "start",
                            "callId": call_id,
                            "tool": safe_name,
                        },
                        allow_nan=False,
                        separators=(",", ":"),
                    )
                    + "\n\n"
                )
        response = part.function_response
        if response is not None:
            safe_name = _safe_native_tool_name(response.name)
            if safe_name:
                call_id = (
                    response.id
                    if isinstance(response.id, str) and _CORRELATION_ID.fullmatch(response.id)
                    else f"{safe_name}:{event.id or 'result'}"
                )
                trace = extract_safe_adk_trace(response.name, response.response)
                payload: dict[str, Any] = {
                    "label": safe_name,
                    "phase": "result",
                    "callId": call_id,
                    "tool": safe_name,
                }
                if trace is not None:
                    payload["adk_trace"] = trace
                frames.append(
                    "event: activity\ndata: "
                    + json.dumps(payload, allow_nan=False, separators=(",", ":"))
                    + "\n\n"
                )
    encoded = "".join(frames)
    if not encoded or any(marker in encoded for marker in current_chat_key_markers()):
        return b""
    return encoded.encode()
