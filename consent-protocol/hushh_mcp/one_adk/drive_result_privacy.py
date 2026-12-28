"""Keep raw Drive MCP results in the current model turn, not chat storage/wire."""

from __future__ import annotations

import json
import re
from typing import Any

from ag_ui.core import BaseEvent, EventType, ToolCallArgsEvent

from hushh_mcp.adk_bridge.contract import SpecialistReadResult
from hushh_mcp.one_adk.drive_tools import DRIVE_PRIVATE_SOURCE, DRIVE_READ_TOOL_NAME
from hushh_mcp.one_adk.selected_drive_status import PRIVATE_SOURCE as SELECTED_STATUS_SOURCE

_OUTCOMES = frozenset({"ok", "blocked", "unavailable", "permission_required", "review_required"})
_WORKSPACE_PROVIDERS = frozenset({"drive", "gmail", "calendar"})
_CONTACTS_TOOL = "search_my_contacts"
_PRIVATE_TOOLS = frozenset(
    {
        "list_chats",
        "search_chats",
        "inspect_chat",
        DRIVE_READ_TOOL_NAME,
        "inspect_selected_drive_files",
        "read_workspace_tool",
        "read_selected_drive_search_result",
        _CONTACTS_TOOL,
    }
)
_PRIVATE_SOURCES = frozenset(
    {
        "pod_chat_history",
        DRIVE_PRIVATE_SOURCE,
        SELECTED_STATUS_SOURCE,
        "workspace_mcp",
        "drive_saved_search",
        "google_contacts",
    }
)
_DYNAMIC_MCP_TOOL = re.compile(r"mcp_[0-9a-f]{40}\Z")
_CONNECTOR_ID = re.compile(r"[A-Za-z0-9_-]{1,128}\Z")
_REVIEW_OUTCOMES = frozenset({"read_only", "no_credential", "approved"})
_TRACE_TOOL_NAME = re.compile(r"[a-z][a-z0-9_]{1,95}\Z")
_CALENDAR_PROPOSAL_ID = re.compile(r"gcal_[A-Za-z0-9_-]{16,64}\Z")
_ISO_DATE_PREFIX = re.compile(r"(\d{4}-\d{2}-\d{2})")
_TRACE_PROVIDERS = frozenset(
    {
        "gmail",
        "calendar",
        "drive",
        "memory",
        "consent",
        "location",
        "finance",
        "wallet",
        "web",
        "browser",
    }
)
_TRACE_STATUSES = frozenset({"ok", "input_required", "proposal_ready", "blocked", "failed"})
_READ_COMPLETE_REASON = "connector_read_complete"
_TRACE_LIST_KEYS = (
    "events",
    "slots",
    "openings",
    "calendars",
    "invitations",
    "messages",
    "threads",
    "untrusted_external_content",
    "items",
    "files",
    "matches",
    "results",
    "connections",
    "requests",
    "grants",
    "shares",
    "circles",
    "members",
)
_TRACE_COUNT_KEYS = (
    "item_count",
    "count",
    "total",
    "matched_count",
    "thread_count",
    "message_count",
    "event_count",
    "slot_count",
    "page_count",
    "messages_analyzed",
    "unreplied_count",
)
_recent_wire_tool_names: dict[str, str] = {}


def _remember_wire_tool_name(call_id: str, tool_name: object) -> None:
    if not call_id or not isinstance(tool_name, str) or not tool_name:
        return
    if len(_recent_wire_tool_names) >= 512 and call_id not in _recent_wire_tool_names:
        _recent_wire_tool_names.pop(next(iter(_recent_wire_tool_names)), None)
    _recent_wire_tool_names[call_id] = tool_name


def _trace_provider_for_tool(tool_name: str, result: dict[str, Any]) -> str | None:
    raw_provider = result.get("provider")
    if tool_name in {"list_skills", "load_skill", "load_skill_resource"}:
        skill_name = result.get("skill_name")
        if isinstance(skill_name, str):
            mapped = {
                "calendar-scheduling": "calendar",
                "consent-and-connections": "consent",
                "drive-and-files": "drive",
                "finance-and-wallet": "finance",
                "gmail-correspondence": "gmail",
                "location-and-safety": "location",
            }.get(skill_name.strip())
            if mapped is not None:
                return mapped
        if isinstance(raw_provider, str) and raw_provider in _TRACE_PROVIDERS:
            return raw_provider
        return "memory"
    if tool_name in {"discover_workspace_tools", "read_workspace_tool", "manage_connector"}:
        return (
            raw_provider
            if isinstance(raw_provider, str) and raw_provider in _TRACE_PROVIDERS
            else None
        )
    if (
        tool_name == "ask_email_agent"
        or tool_name.startswith("gmail_")
        or tool_name.startswith("open_gmail_")
        or tool_name.startswith("propose_gmail_")
    ):
        return "gmail"
    if (
        tool_name.startswith("calendar_")
        or tool_name == "open_calendar_invitation"
        or tool_name.startswith("propose_calendar_")
        or tool_name == "confirm_prepared_calendar_proposal"
    ):
        return "calendar"
    if tool_name in {
        DRIVE_READ_TOOL_NAME,
        "discover_google_drive_tools",
        "ask_documents_agent",
        "inspect_selected_drive_files",
        "read_selected_drive_search_result",
        "propose_drive_share",
        "propose_drive_bulk_share",
        "propose_drive_file_share",
        "propose_drive_file_trash",
        "create_drive_file",
        "copy_drive_file",
        "move_drive_file",
        "comment_on_drive_file",
    }:
        return "drive"
    if tool_name in {
        "ask_memory_agent",
        "read_my_pkm_domain_summary",
        "add_to_pkm",
        "search_wiki",
        "read_wiki_page",
        "trace_claim",
        "optimize_personal_memory",
        "files",
        "search_files",
        "read_file",
        "write_file",
        "edit_file",
        "create_folder",
        "organize_file",
        "propose_file_trash",
        "restore_file",
        "undo_file_change",
        "promote_chat_attachment",
        "unpromote_chat_attachment",
        "propose_file_schedule",
        "propose_pod_schedule",
        "read_core_file",
        "propose_core_file_edit",
        "list_chats",
        "search_chats",
        "inspect_chat",
        "rename_chat",
        "switch_chat",
        "start_new_chat",
        "propose_clear_or_delete_chat",
        "list_tasks",
        "create_task",
        "complete_task",
        "reschedule_task",
        "propose_remove_task",
        "list_feed_activity",
        "dismiss_feed_item",
        "set_theme",
        "set_accent_color",
        "set_agent_name",
        "set_reasoning_trace",
        "set_queue_while_replying",
        "check_or_enable_notifications",
    }:
        return "memory"
    if tool_name in {
        "ask_consent_agent",
        "discover_person_information",
        "propose_information_request",
        "propose_request_counter_offer",
        "propose_request_revocation",
        "propose_document_request",
        "list_active_grants",
        "list_pending_information_requests",
        "list_my_outgoing_information_requests",
        "list_information_shared_with_me",
        "list_my_connections",
        "list_pending_connection_requests",
        _CONTACTS_TOOL,
    }:
        return "consent"
    if tool_name in {
        "ask_location_agent",
        "get_my_location",
        "propose_location_action",
        "list_my_location_circles",
        "get_location_circle_members",
        "list_my_location_shares",
        "list_location_shared_with_me",
        "list_pending_location_requests",
        "list_my_outgoing_location_requests",
    }:
        return "location"
    if tool_name in {
        "finance",
        "sync_plaid_connector",
        "read_plaid_mirror",
        "show_market_gainers",
        "show_portfolio_card",
        "show_portfolio_upload",
        "show_stock_preview",
        "read_my_portfolio_context",
        "read_my_account_context",
        "scan_receipts_for_period",
        "summarize_receipt_merchants",
        "list_receipt_records",
    }:
        return "finance"
    if tool_name == "wallet":
        return "wallet"
    if tool_name == "google_search":
        return "web"
    if tool_name in {"start_browser_task", "wait_for_browser_task"}:
        return "browser"
    return (
        raw_provider if isinstance(raw_provider, str) and raw_provider in _TRACE_PROVIDERS else None
    )


def _is_proposal_tool_name(tool_name: str) -> bool:
    return (
        tool_name.startswith("propose_")
        or tool_name.startswith("open_gmail_")
        or tool_name == "open_calendar_invitation"
    )


def _trace_status(tool_name: str, result: dict[str, Any]) -> str:
    if tool_name in {"list_skills", "load_skill", "load_skill_resource"} and result.get("error"):
        return "failed"
    raw = str(result.get("status") or "").strip().lower()
    if raw in {"", "ok"}:
        structured = result.get("structured")
        if isinstance(structured, dict):
            nested_raw = str(structured.get("status") or "").strip().lower()
            if nested_raw and nested_raw != "ok":
                raw = nested_raw
    if tool_name == "confirm_prepared_calendar_proposal":
        if raw == "confirmed":
            return "ok"
        if raw in {
            "refused",
            "blocked",
            "permission_required",
            "denied",
            "forbidden",
            "not_accessible",
            "connect_required",
            "reconnect_required",
            "connection_required",
            "connection_changed",
        }:
            return "blocked"
        if raw == "input_required":
            return "input_required"
        if raw in {
            "proposal_ready",
            "staged",
            "pending_confirmation",
            "review_required",
            "confirmation_required",
        }:
            return "proposal_ready"
        return "failed"
    if raw in {
        "input_required",
        "clarification_needed",
        "ambiguous",
        "needs_input",
        "missing_reply",
        "invalid_reply",
        "invalid_schedule_time",
        "recipient_address_required",
    }:
        return "input_required"
    if raw in {
        "blocked",
        "permission_required",
        "needs_location_permission",
        "denied",
        "forbidden",
        "not_accessible",
        "connect_required",
        "reconnect_required",
        "connection_required",
        "connection_changed",
        "unsupported",
        "source_changed",
        "calendar_request_read_only",
        "calendar_review_beside_read",
    }:
        return "blocked"
    if raw in {
        "failed",
        "error",
        "unavailable",
        "runtime_unavailable",
        "timeout",
        "rate_limited",
        "retryable",
        "unresolved",
        "invalid_argument",
        "not_found",
        "no_attachments",
        "attachment_not_found",
    }:
        return "failed"
    if raw in {
        "proposal_ready",
        "staged",
        "pending_confirmation",
        "review_required",
        "confirmation_required",
        "draft_opened",
    }:
        return "proposal_ready"
    if _is_proposal_tool_name(tool_name) and (raw in {"", "ok", "ready"}):
        return "proposal_ready"
    return "ok"


def _trace_item_count(result: dict[str, Any]) -> int | None:
    if str(result.get("status") or "").strip().lower() == "no_match":
        return 0
    counts = result.get("counts")
    if isinstance(counts, dict):
        total_financial = counts.get("total_financial_items")
        if (
            isinstance(total_financial, int)
            and not isinstance(total_financial, bool)
            and 0 <= total_financial <= 10_000
        ):
            return total_financial
    for key in _TRACE_COUNT_KEYS:
        val = result.get(key)
        if isinstance(val, int) and not isinstance(val, bool) and 0 <= val <= 10_000:
            return val
    for key in _TRACE_LIST_KEYS:
        val = result.get(key)
        if isinstance(val, list):
            return min(len(val), 10_000)
    nested = result.get("result")
    if isinstance(nested, dict):
        for key in _TRACE_COUNT_KEYS:
            val = nested.get(key)
            if isinstance(val, int) and not isinstance(val, bool) and 0 <= val <= 10_000:
                return val
        for key in _TRACE_LIST_KEYS:
            val = nested.get(key)
            if isinstance(val, list):
                return min(len(val), 10_000)
    mail_brief = result.get("mail_brief")
    if isinstance(mail_brief, dict) and isinstance(mail_brief.get("items"), list):
        return min(len(mail_brief["items"]), 10_000)
    if str(result.get("mode") or "").strip().lower() in {
        "counts",
        "sender_stats",
        "status",
        "history",
    }:
        return None
    structured = result.get("structured")
    if isinstance(structured, dict) and isinstance(structured.get("sources"), list):
        return min(len(structured["sources"]), 10_000)
    return None


def _validated_calendar_proposal_id(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    if _CALENDAR_PROPOSAL_ID.fullmatch(value) is not None:
        return value
    return None


def _iso_date_only(value: object) -> str | None:
    if not isinstance(value, str) or len(value) > 64:
        return None
    match = _ISO_DATE_PREFIX.match(value.strip())
    return match.group(1) if match else None


def _trace_window(result: dict[str, Any]) -> dict[str, Any] | None:
    candidates = [result]
    for key in ("window", "time_window", "period"):
        sub = result.get(key)
        if isinstance(sub, dict):
            candidates.append(sub)
    window: dict[str, Any] = {}
    for source in candidates:
        if "start_date" not in window:
            for key in (
                "start_date",
                "period_start",
                "range_start",
                "start_at",
                "time_min",
                "start",
            ):
                parsed = _iso_date_only(source.get(key))
                if parsed:
                    window["start_date"] = parsed
                    break
        if "end_date" not in window:
            for key in ("end_date", "period_end", "range_end", "end_at", "time_max", "end"):
                parsed = _iso_date_only(source.get(key))
                if parsed:
                    window["end_date"] = parsed
                    break
        if "days" not in window:
            days = source.get("days")
            if isinstance(days, int) and not isinstance(days, bool) and 1 <= days <= 3660:
                window["days"] = days
    return window or None


def extract_safe_adk_trace(tool_name: str | None, raw_result: object) -> dict[str, Any] | None:
    """Build a bounded, content-free operational ADK trace receipt."""
    if (
        not isinstance(tool_name, str)
        or not _TRACE_TOOL_NAME.fullmatch(tool_name)
        or _DYNAMIC_MCP_TOOL.fullmatch(tool_name) is not None
        or tool_name
        in {
            "adk_request_confirmation",
            "suggest_follow_ups",
            "offer_file_download",
            "react_to_message",
            "send_a2ui_json_to_client",
        }
    ):
        return None
    parsed = raw_result
    if isinstance(parsed, str):
        if len(parsed.encode("utf-8", errors="ignore")) > 512_000:
            parsed = None
        else:
            try:
                parsed = json.loads(parsed)
            except ValueError:
                parsed = None
    result = parsed if isinstance(parsed, dict) else {}
    provider = _trace_provider_for_tool(tool_name, result)
    if provider is None:
        return None
    status = _trace_status(tool_name, result)
    trace: dict[str, Any] = {
        "tool": tool_name,
        "provider": provider,
        "status": status,
    }
    if tool_name == "confirm_prepared_calendar_proposal" and status == "ok":
        proposal_id = _validated_calendar_proposal_id(
            result.get("proposal_id") or result.get("proposalId") or result.get("action_id")
        )
        if proposal_id is not None:
            trace["proposal_id"] = proposal_id
    if (
        status == "blocked"
        and result.get("reason") == _READ_COMPLETE_REASON
        and result.get("resultsReady") is True
    ):
        # A repeat read refused after this turn's read returned results. Without
        # the code the row read "Needs Gmail access." while Gmail had just worked.
        trace["error_code"] = _READ_COMPLETE_REASON
    item_count = _trace_item_count(result) if status in {"ok", "proposal_ready"} else None
    if item_count is None and tool_name == "list_skills" and isinstance(raw_result, str):
        skill_tags = raw_result.count("<skill>")
        if 0 <= skill_tags <= 10_000:
            item_count = skill_tags
    if item_count is not None:
        trace["item_count"] = item_count
    window = _trace_window(result)
    if window is not None:
        trace["window"] = window
    return trace


def _validated_adk_trace(metadata: object) -> dict[str, Any] | None:
    if not isinstance(metadata, dict):
        return None
    raw = metadata.get("adk_trace")
    if not isinstance(raw, dict):
        return None
    tool = raw.get("tool")
    provider = raw.get("provider")
    status = raw.get("status")
    if (
        not isinstance(tool, str)
        or not _TRACE_TOOL_NAME.fullmatch(tool)
        or _DYNAMIC_MCP_TOOL.fullmatch(tool) is not None
        or provider not in _TRACE_PROVIDERS
        or status not in _TRACE_STATUSES
    ):
        return None
    expected_provider = _trace_provider_for_tool(tool, {"provider": provider})
    if expected_provider != provider:
        return None
    clean: dict[str, Any] = {"tool": tool, "provider": provider, "status": status}
    if tool == "confirm_prepared_calendar_proposal" and status == "ok":
        proposal_id = _validated_calendar_proposal_id(raw.get("proposal_id"))
        if proposal_id is not None:
            clean["proposal_id"] = proposal_id
    if status == "blocked" and raw.get("error_code") == _READ_COMPLETE_REASON:
        clean["error_code"] = _READ_COMPLETE_REASON
    count = raw.get("item_count")
    if isinstance(count, int) and not isinstance(count, bool) and 0 <= count <= 10_000:
        clean["item_count"] = count
    raw_window = raw.get("window")
    if isinstance(raw_window, dict):
        win: dict[str, Any] = {}
        start_date = _iso_date_only(raw_window.get("start_date"))
        end_date = _iso_date_only(raw_window.get("end_date"))
        days = raw_window.get("days")
        if start_date and raw_window.get("start_date") == start_date:
            win["start_date"] = start_date
        if end_date and raw_window.get("end_date") == end_date:
            win["end_date"] = end_date
        if isinstance(days, int) and not isinstance(days, bool) and 1 <= days <= 3660:
            win["days"] = days
        if win:
            clean["window"] = win
    return clean


def _private_tool_name(name: object) -> bool:
    """Recognize the governed namespace without importing the runtime toolset."""
    return isinstance(name, str) and (
        name in _PRIVATE_TOOLS or _DYNAMIC_MCP_TOOL.fullmatch(name) is not None
    )


def _confirmation_view(arguments: dict) -> dict | None:
    original = arguments.get("originalFunctionCall")
    if not isinstance(original, dict) or not _private_tool_name(original.get("name")):
        return None
    confirmation = arguments.get("toolConfirmation")
    payload = confirmation.get("payload") if isinstance(confirmation, dict) else None
    safe_payload = {}
    if (
        isinstance(payload, dict)
        and payload.get("kind") == "mcp_call_review"
        and payload.get("version") == 1
    ):
        patterns = {
            "connectorId": r"[A-Za-z0-9_-]{1,128}",
            "toolName": r"mcp_[0-9a-f]{40}",
            "directiveId": r"dir_[0-9a-f]{32}",
            "pendingHandle": r"one_secret_ref:[A-Za-z0-9_-]{32}",
            "expiresAt": r"[0-9T:+.Z-]{1,64}",
        }
        if all(
            isinstance(payload.get(key), str) and re.fullmatch(pattern, payload[key])
            for key, pattern in patterns.items()
        ):
            safe_payload = {
                "kind": "mcp_call_review",
                "version": 1,
                **{key: payload[key] for key in patterns},
            }
    return {
        "originalFunctionCall": {"id": original.get("id"), "name": original["name"], "args": {}},
        "toolConfirmation": {"confirmed": False, "payload": safe_payload},
    }


def _is_projected_confirmation(delta: object) -> bool:
    """True only for a delta that is already the display-safe confirmation view.

    ConfirmationWireProjection buffers every native confirmation and replaces
    its arguments with _confirmation_view(). A snapshot indexed earlier in the
    same run marks that call id private, which must not drop the safe view:
    the browser needs it to open the review card. Only a fixed point of the
    projection passes (empty original args, regex-bound review ids).
    """
    if not isinstance(delta, str) or len(delta.encode()) > 64_000:
        return False
    try:
        parsed = json.loads(delta)
    except ValueError:
        return False
    return isinstance(parsed, dict) and bool(parsed) and _confirmation_view(parsed) == parsed


class ConfirmationWireProjection:
    """Bound fragmented native confirmations before exposing a review handle."""

    def __init__(self):
        self._pending: dict[str, tuple[BaseEvent, list[str], int]] = {}
        self._call_names: dict[str, str] = {}
        self._private_confirmations: set[str] = set()
        self._private_followups: set[str] = set()
        self._external_content = False
        self.review_call_ids: list[str] = []

    def project(self, event: BaseEvent) -> list[BaseEvent]:
        name = getattr(event, "tool_call_name", None)
        if name != _CONTACTS_TOOL and _private_tool_name(name):
            self._external_content = True
        call_id = str(getattr(event, "tool_call_id", ""))
        if event.type == EventType.TOOL_CALL_START and call_id and isinstance(name, str) and name:
            if len(self._call_names) >= 512 and call_id not in self._call_names:
                self._call_names.pop(next(iter(self._call_names)), None)
            self._call_names[call_id] = name
            _remember_wire_tool_name(call_id, name)
        if event.type == EventType.MESSAGES_SNAPSHOT:
            for message in getattr(event, "messages", []):
                if getattr(message, "role", None) == "user":
                    self._external_content = False
                for call in getattr(message, "tool_calls", None) or []:
                    call_fn_name = getattr(getattr(call, "function", None), "name", None)
                    if isinstance(getattr(call, "id", None), str) and isinstance(call_fn_name, str):
                        _remember_wire_tool_name(call.id, call_fn_name)
                if any(
                    call.function.name != _CONTACTS_TOOL and _private_tool_name(call.function.name)
                    for call in (getattr(message, "tool_calls", None) or [])
                ):
                    self._external_content = True
        if (
            self._external_content
            and event.type == EventType.TOOL_CALL_START
            and getattr(event, "tool_call_name", None) != "adk_request_confirmation"
        ):
            self._private_followups.add(call_id)
        if (
            self._external_content
            and event.type == EventType.TOOL_CALL_CHUNK
            and call_id not in self._pending
        ):
            self._private_followups.add(call_id)
        if call_id in self._private_followups:
            if event.type in {EventType.TOOL_CALL_ARGS, EventType.TOOL_CALL_CHUNK}:
                return []
            if event.type == EventType.TOOL_CALL_RESULT:
                raw_content = getattr(event, "content", None)
                trace = extract_safe_adk_trace(self._call_names.get(call_id), raw_content)
                return [
                    event.model_copy(
                        update={
                            "content": json.dumps(_safe_result(raw_content, live_receipt=True)),
                            "raw_event": None,
                            "metadata": {"adk_trace": trace} if trace else None,
                        }
                    )
                ]
            return [event.model_copy(update={"raw_event": None, "metadata": None})]
        if event.type == EventType.RUN_FINISHED and self._pending:
            raise ValueError("Connector confirmation was incomplete.")
        if event.type == EventType.TOOL_CALL_RESULT and call_id in self._private_confirmations:
            raw_content = getattr(event, "content", None)
            trace = extract_safe_adk_trace(self._call_names.get(call_id), raw_content)
            return [
                event.model_copy(
                    update={
                        "content": json.dumps(_safe_result(raw_content, live_receipt=True)),
                        "raw_event": None,
                        "metadata": {"adk_trace": trace} if trace else None,
                    }
                )
            ]
        if (
            event.type == EventType.TOOL_CALL_START
            and getattr(event, "tool_call_name", None) == "adk_request_confirmation"
        ):
            if len(self._pending) >= 32:
                raise ValueError("Too many pending connector confirmations.")
            self._pending[call_id] = (event, [], 0)
            return []
        pending = self._pending.get(call_id)
        if pending is None:
            return [event]
        start, chunks, size = pending
        if event.type in {EventType.TOOL_CALL_ARGS, EventType.TOOL_CALL_CHUNK}:
            delta = getattr(event, "delta", "") or ""
            size += len(delta.encode())
            if size > 64_000:
                self._pending.pop(call_id, None)
                raise ValueError("Connector confirmation is too large to display safely.")
            chunks.append(delta)
            self._pending[call_id] = (start, chunks, size)
            return []
        if event.type != EventType.TOOL_CALL_END:
            return [event]
        self._pending.pop(call_id, None)
        try:
            arguments = json.loads("".join(chunks))
            if not isinstance(arguments, dict):
                raise ValueError
        except (TypeError, ValueError):
            raise ValueError("Connector confirmation is malformed.") from None
        safe = _confirmation_view(arguments)
        if safe is None and self._external_content:
            # A model can hallucinate another confirmation despite the tool
            # filter. Its copied provider content must not escape as arguments.
            safe = {}
        if safe is not None:
            self._private_confirmations.add(call_id)
            if safe.get("toolConfirmation", {}).get("payload", {}).get("kind") == "mcp_call_review":
                self.review_call_ids.append(call_id)
        return [
            start.model_copy(update={"raw_event": None, "metadata": None}),
            ToolCallArgsEvent(
                tool_call_id=call_id, delta=json.dumps(safe if safe is not None else arguments)
            ),
            event.model_copy(update={"raw_event": None, "metadata": None}),
        ]


def _safe_result(value: object, *, live_receipt: bool = False) -> dict[str, Any]:
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except ValueError:
            value = None
    result = value if isinstance(value, dict) else {}
    status = result.get("status")
    safe = {
        "status": status if isinstance(status, str) and status in _OUTCOMES else "unavailable",
        "private_result": "not_retained",
        "truncated": result.get("truncated") is True,
    }
    # The provider enum is safe to expose and is needed for the in-chat OAuth
    # card after private tool arguments and results have been removed.
    if status == "permission_required" and result.get("provider") in _WORKSPACE_PROVIDERS:
        safe["provider"] = result["provider"]
    # Only the app-authored Workspace listing wrapper can carry this receipt.
    # Accept our own safe output too: the live stream has two privacy passes.
    listing = result.get("source") == "workspace_mcp" and result.get("operation") in {
        "search_files",
        "list_recent_files",
    }
    projected = result.get("private_result") == "not_retained" and set(result) <= {
        "status",
        "private_result",
        "truncated",
        "provider",
        "structured",
    }
    if (
        live_receipt
        and status == "ok"
        and result.get("provider") == "drive"
        and (listing or projected)
    ):
        try:
            receipt = SpecialistReadResult.model_validate(result.get("structured"))
        except ValueError:
            receipt = None
        if (
            receipt is not None
            and receipt.connector == "drive"
            and receipt.status == "ok"
            and receipt.metadata_only
        ):
            view = receipt.model_dump(mode="json")
            # Listing receipts cannot grant compilation or carry file names.
            view.update(
                owner_compile_available=False, owner_compile_query=None, owner_compile_window=None
            )
            for source in view["sources"]:
                source["label"] = "Document"
            query = view["background_search_query"]
            if not (
                receipt.background_search_available
                and receipt.truncated
                and isinstance(query, str)
                and query.strip()
                and len(query.encode("utf-8")) <= 2048
                and not re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", query)
            ):
                view.update(background_search_available=False, background_search_query=None)
            safe.update(provider="drive", structured=view, truncated=receipt.truncated)
    # Opaque connector id and review outcome label the owner's Activity step.
    # Neither is provider-authored text, a credential, or call content.
    connector = result.get("connectorId")
    if isinstance(connector, str) and _CONNECTOR_ID.fullmatch(connector):
        safe["connectorId"] = connector
    review = result.get("review")
    if isinstance(review, str) and review in _REVIEW_OUTCOMES:
        safe["review"] = review
    return safe


def redact_drive_session_json(serialized: str) -> str:
    """Project session content for the existing owner-bound encrypted store.

    Connector payloads are transient, including successful native MCP results.
    Keep safe outcomes only, never approval authority, private call arguments,
    result bodies or blocked downstream payloads. The live turn is unchanged.
    """
    from hushh_mcp.one_adk.scheduled_action_approval import SCHEDULED_POD_ACTION_TOOLS

    has_scheduled_confirmation = "adk_request_confirmation" in serialized and any(
        name in serialized for name in SCHEDULED_POD_ACTION_TOOLS
    )
    if (
        "mcp_" not in serialized
        and not any(name in serialized for name in _PRIVATE_TOOLS)
        and not has_scheduled_confirmation
    ):
        return serialized
    document: dict[str, Any] = json.loads(serialized)
    changed = False
    private_ids: set[str] = set()
    confirmation_ids: set[str] = set()
    private_invocations: set[str] = set()
    # ADK duplicates a pending call inside its confirmation envelope. Index
    # both identities before projecting, including out-of-order responses.
    for event in document.get("events", []):
        parts = (event.get("content") or {}).get("parts") or []
        invocation = event.get("invocationId")
        if isinstance(invocation, str) and any(
            _private_tool_name((part.get("functionCall") or {}).get("name"))
            or _private_tool_name((part.get("functionResponse") or {}).get("name"))
            for part in parts
        ):
            private_invocations.add(invocation)
        if invocation in private_invocations:
            for part in parts:
                call = part.get("functionCall")
                if isinstance(call, dict) and isinstance(call.get("id"), str):
                    private_ids.add(call["id"])
        for part in (event.get("content") or {}).get("parts") or []:
            call = part.get("functionCall")
            if not isinstance(call, dict):
                continue
            if _private_tool_name(call.get("name")) and isinstance(call.get("id"), str):
                private_ids.add(call["id"])
            if call.get("name") != "adk_request_confirmation":
                continue
            arguments = call.get("args")
            original = (
                arguments.get("originalFunctionCall") if isinstance(arguments, dict) else None
            )
            if isinstance(original, dict) and (
                _private_tool_name(original.get("name"))
                or original.get("name") in SCHEDULED_POD_ACTION_TOOLS
            ):
                if isinstance(original.get("id"), str):
                    private_ids.add(original["id"])
                if isinstance(call.get("id"), str):
                    confirmation_ids.add(call["id"])
                # This is a historical skeleton, never a replay capability.
                # Native resume must recover reviewed arguments in live memory
                # and pass the exact-call ledger before dispatch.
                call["args"] = {
                    "originalFunctionCall": {
                        "id": original.get("id"),
                        "name": original["name"],
                        "args": {},
                    },
                    "toolConfirmation": {"confirmed": False},
                }
                call["partialArgs"] = None
                changed = True
            elif invocation in private_invocations:
                call["args"] = {}
                call["partialArgs"] = None
                changed = True
    for event in document.get("events", []):
        confirmations = (event.get("actions") or {}).get("requestedToolConfirmations")
        if isinstance(confirmations, dict):
            for call_id in private_ids.intersection(confirmations):
                confirmations[call_id] = {"confirmed": False}
                changed = True
        for part in (event.get("content") or {}).get("parts") or []:
            call = part.get("functionCall")
            if isinstance(call, dict) and (
                _private_tool_name(call.get("name"))
                or (
                    call.get("id") in private_ids and call.get("name") != "adk_request_confirmation"
                )
            ):
                call["args"] = {}
                call["partialArgs"] = None
                changed = True
            response = part.get("functionResponse")
            if isinstance(response, dict) and (
                _private_tool_name(response.get("name"))
                or response.get("id") in confirmation_ids
                or response.get("id") in private_ids
            ):
                result = response.get("response")
                response["response"] = _safe_result(result)
                response["parts"] = None
                changed = True
    return json.dumps(document, separators=(",", ":")) if changed else serialized


def _is_private_result(content: object) -> bool:
    if not isinstance(content, str):
        return False
    try:
        value = json.loads(content)
    except (TypeError, ValueError):
        return False
    return isinstance(value, dict) and value.get("source") in _PRIVATE_SOURCES


def governed_call_ids(messages: object) -> set[str]:
    """Ids of governed tool calls already in the thread.

    A resumed run streams the approved call's result without a TOOL_CALL_START,
    so its id must be private before the first event, not after the snapshot.
    """
    return {
        str(call.id)
        for message in (messages if isinstance(messages, list) else [])
        for call in (getattr(message, "tool_calls", None) or [])
        if _private_tool_name(getattr(getattr(call, "function", None), "name", None))
    }


def redact_drive_wire_event(event: BaseEvent, private_call_ids: set[str]) -> BaseEvent | None:
    """Project a safe AG-UI event while preserving model-visible tool output."""
    event_type = getattr(event, "type", None)
    if event_type == EventType.TOOL_CALL_START:
        call_id = str(getattr(event, "tool_call_id", ""))
        tool_name = getattr(event, "tool_call_name", None)
        _remember_wire_tool_name(call_id, tool_name)
        if _private_tool_name(tool_name):
            private_call_ids.add(call_id)
            return event.model_copy(update={"raw_event": None, "metadata": None})
        return event
    if event_type == EventType.TOOL_CALL_CHUNK:
        if (
            _private_tool_name(getattr(event, "tool_call_name", None))
            or str(getattr(event, "tool_call_id", "")) in private_call_ids
        ):
            return None
        return event
    if event_type == EventType.TOOL_CALL_ARGS:
        if str(
            getattr(event, "tool_call_id", "")
        ) in private_call_ids and not _is_projected_confirmation(getattr(event, "delta", None)):
            return None
        return event
    if event_type == EventType.TOOL_CALL_RESULT:
        call_id = str(getattr(event, "tool_call_id", ""))
        raw_content = getattr(event, "content", None)
        resolved_tool_name = _recent_wire_tool_names.get(call_id) or getattr(
            event, "tool_call_name", None
        )
        existing_trace = _validated_adk_trace(getattr(event, "metadata", None))
        trace = existing_trace or extract_safe_adk_trace(resolved_tool_name, raw_content)
        if call_id in private_call_ids or _is_private_result(raw_content):
            return event.model_copy(
                update={
                    "content": json.dumps(_safe_result(raw_content, live_receipt=True)),
                    "raw_event": None,
                    "metadata": {"adk_trace": trace} if trace else None,
                }
            )
        if trace is not None and existing_trace != trace:
            base_meta = getattr(event, "metadata", None)
            meta = dict(base_meta) if isinstance(base_meta, dict) else {}
            meta["adk_trace"] = trace
            return event.model_copy(update={"metadata": meta})
        return event
    if event_type == EventType.MESSAGES_SNAPSHOT:
        # A resumed snapshot may arrive without TOOL_CALL_START, and messages
        # need not put the function call before its response. Index identities
        # first so provider content cannot escape through that ordering.
        external_content = False
        for message in getattr(event, "messages", []):
            if getattr(message, "role", None) == "user":
                external_content = False
            for call in getattr(message, "tool_calls", None) or []:
                call_fn_name = getattr(getattr(call, "function", None), "name", None)
                if isinstance(getattr(call, "id", None), str) and isinstance(call_fn_name, str):
                    _remember_wire_tool_name(call.id, call_fn_name)
                if _private_tool_name(call_fn_name):
                    if call.function.name != _CONTACTS_TOOL:
                        external_content = True
                    private_call_ids.add(str(getattr(call, "id", "")))
                elif external_content:
                    private_call_ids.add(str(getattr(call, "id", "")))
                if getattr(call.function, "name", None) == "adk_request_confirmation":
                    try:
                        raw = call.function.arguments
                        if len(raw.encode()) > 64_000:
                            raise ValueError
                        parsed = json.loads(raw)
                        if not isinstance(parsed, dict):
                            raise ValueError
                        if _confirmation_view(parsed) is not None:
                            private_call_ids.add(str(call.id))
                    except (TypeError, ValueError, AttributeError):
                        private_call_ids.add(str(call.id))
        safe = []
        changed = False
        for message in getattr(event, "messages", []):
            calls = getattr(message, "tool_calls", None)
            if calls:
                safe_calls = []
                call_changed = False
                for call in calls:
                    if getattr(call.function, "name", None) == "adk_request_confirmation":
                        try:
                            raw = call.function.arguments
                            if len(raw.encode()) > 64_000:
                                raise ValueError
                            parsed = json.loads(raw)
                            if not isinstance(parsed, dict):
                                raise ValueError
                            confirmation = _confirmation_view(parsed)
                        except (TypeError, ValueError, AttributeError):
                            confirmation = {}
                        if confirmation is not None:
                            safe_calls.append(
                                call.model_copy(
                                    update={
                                        "function": call.function.model_copy(
                                            update={"arguments": json.dumps(confirmation)}
                                        ),
                                        "metadata": None,
                                        "encrypted_value": None,
                                    }
                                )
                            )
                            call_changed = True
                            continue
                    if (
                        _private_tool_name(getattr(call.function, "name", None))
                        or str(getattr(call, "id", "")) in private_call_ids
                    ):
                        safe_calls.append(
                            call.model_copy(
                                update={
                                    "function": call.function.model_copy(
                                        update={"arguments": "{}"}
                                    ),
                                    "metadata": None,
                                    "encrypted_value": None,
                                }
                            )
                        )
                        call_changed = True
                    else:
                        safe_calls.append(call)
                if call_changed:
                    safe.append(
                        message.model_copy(update={"tool_calls": safe_calls, "metadata": None})
                    )
                    changed = True
                    continue
            if getattr(message, "role", None) == "tool" and (
                str(getattr(message, "tool_call_id", "")) in private_call_ids
                or _is_private_result(getattr(message, "content", None))
            ):
                safe.append(
                    message.model_copy(
                        update={
                            "content": json.dumps(_safe_result(getattr(message, "content", None))),
                            "encrypted_value": None,
                            "metadata": None,
                        }
                    )
                )
                changed = True
            else:
                safe.append(message)
        return (
            event.model_copy(update={"messages": safe, "raw_event": None, "metadata": None})
            if changed
            else event
        )
    return event
