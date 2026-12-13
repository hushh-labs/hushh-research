"""Browser-visible fields from a native ADK chat event."""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import time
from typing import Any
from uuid import uuid4

from google.adk.events import Event
from pydantic import ValidationError

from hushh_mcp.adk_bridge.contract import SpecialistReadResult
from hushh_mcp.one_adk.drive_result_privacy import extract_safe_adk_trace
from hushh_mcp.one_adk.file_schedule_proposal import (
    FILE_SCHEDULE_TOOL,
    file_schedule_proposal_from_result,
)
from hushh_mcp.one_adk.goal_plan_proposal import (
    GOAL_PLAN_TOOL,
    SAVED_GOALS_TOOL,
    goal_plan_proposal_from_result,
)
from hushh_mcp.one_adk.location_chat_proposal import TOOL_NAME, location_chat_proposal_from_result
from hushh_mcp.one_adk.morphy_a2ui import (
    build_browser_live_preview_surface,
    build_calendar_proposal_surface,
    build_calendar_schedule_surface,
    build_compact_activity_receipt_surface,
    build_connector_status_surface,
    build_deliverable_preview_surface,
    build_drive_share_review_surface,
    build_finance_portfolio_surface,
    build_finance_share_surface,
    build_goal_plan_surface,
    build_location_proposal_surface,
    build_mail_brief_surface,
    build_mail_draft_review_surface,
    build_market_movers_surface,
    build_market_quotes_surface,
    build_message_draft_surface,
    build_plaid_cashflow_surface,
    build_portfolio_optimizer_surface,
    build_portfolio_picker_surface,
    build_portfolio_upload_surface,
    build_schedule_proposal_surface,
    build_sensitive_code_surface,
    build_stock_decision_surface,
    build_stock_preview_surface,
    build_vault_blob_release_surface,
    validate_surface_message,
)
from hushh_mcp.one_adk.pod_schedule_proposal import (
    POD_SCHEDULE_CONTROL_TOOL,
    POD_SCHEDULE_TOOL,
    pod_schedule_control_from_result,
    pod_schedule_proposal_from_result,
)
from hushh_mcp.one_adk.state_keys import STATE_PENDING_DIRECTIVE
from hushh_mcp.services.chat_key import current_chat_key_markers
from hushh_mcp.services.email_mail_brief import MailBrief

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
    "goals.",
    "schedules.",
)
_CLIENT_DIRECTIVE_EXACT_IDS = frozenset(
    {
        "pkm.add",
        "gmail.connect",
        "calendar.connect",
        "drive.connect",
        "contacts.connect",
        "consent.cancel_request",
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


def _validate_client_directive(raw: Any) -> tuple[str, dict[str, Any]] | None:
    if not isinstance(raw, dict):
        return None
    kind = raw.get("kind")
    if not isinstance(kind, str) or kind not in _CLIENT_DIRECTIVE_KINDS:
        return None
    payload = raw.get("payload")
    if not isinstance(payload, dict):
        return None
    if _extract_directive_action_key(payload) is None:
        return None
    try:
        sanitized = _sanitize_directive_value(payload)
    except ValueError:
        return None
    if not isinstance(sanitized, dict) or _extract_directive_action_key(sanitized) is None:
        return None
    return kind, sanitized


def _client_directive_frames(event: Event) -> list[str]:
    if event.partial is True:
        return []
    candidates: list[Any] = []
    actions = getattr(event, "actions", None)
    state_delta = getattr(actions, "state_delta", None)
    if isinstance(state_delta, dict):
        for key in sorted(state_delta):
            if isinstance(key, str) and (
                key == STATE_PENDING_DIRECTIVE or key.startswith(f"{STATE_PENDING_DIRECTIVE}:")
            ):
                candidates.append(state_delta[key])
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
                    candidates.append(raw_resp["directive"])
                unwrapped = _unwrap_tool_dict(raw_resp)
                if unwrapped is not None and unwrapped is not raw_resp and "directive" in unwrapped:
                    candidates.append(unwrapped["directive"])
    if not candidates:
        return []

    raw_event_id = getattr(event, "id", None)
    event_prefix = (
        raw_event_id
        if isinstance(raw_event_id, str)
        and len(raw_event_id) <= 160
        and _CORRELATION_ID.fullmatch(raw_event_id)
        else ""
    )
    markers = current_chat_key_markers()
    seen: set[str] = set()
    out: list[str] = []
    for raw_candidate in candidates:
        validated = _validate_client_directive(raw_candidate)
        if validated is None:
            continue
        kind, sanitized_payload = validated
        canonical = json.dumps(
            {"kind": kind, "payload": sanitized_payload},
            sort_keys=True,
            allow_nan=False,
            separators=(",", ":"),
        )
        if canonical in seen:
            continue
        digest = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
        directive_id = f"{event_prefix}:{digest[:16]}" if event_prefix else f"dir_{digest[:24]}"
        encoded = json.dumps(
            {"id": directive_id, "kind": kind, "payload": sanitized_payload},
            allow_nan=False,
            separators=(",", ":"),
        )
        if len(encoded.encode("utf-8")) > _MAX_CLIENT_DIRECTIVE_BYTES:
            continue
        if any(marker in encoded for marker in markers):
            continue
        seen.add(canonical)
        out.append(f"event: client_directive\ndata: {encoded}\n\n")
        if len(out) >= _MAX_CLIENT_DIRECTIVES_PER_EVENT:
            break
    return out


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
    cited_items = [
        (item.subject or "Mail", item.detail or item.state)
        for item in brief.items
        if item.source_ref in refs
    ]
    if not cited_items:
        return None
    try:
        return build_mail_brief_surface(items=cited_items, surface_id=uuid4().hex)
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
    {"gmail_search_mail", "gmail_list_needs_reply", "gmail_scan_receipts", "gmail_read_thread"}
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
    if explicit in {
        "gmail",
        "calendar",
        "drive",
        "contacts",
        "plaid",
        "stripe",
        "location",
        "custom",
    }:
        return explicit
    for prefix, mapped in _PROVIDER_BY_TOOL_PREFIX:
        if tool_name == prefix or tool_name.startswith(prefix):
            return mapped
    return None


def _pending_mail_draft_state(
    state_delta: dict[str, Any] | None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    if not isinstance(state_delta, dict):
        return {}, {}
    for suffix in ("gmail_reply_draft", "gmail_email_draft"):
        raw = state_delta.get(f"{STATE_PENDING_DIRECTIVE}:{suffix}")
        if not isinstance(raw, dict):
            continue
        payload = raw.get("payload")
        if isinstance(payload, dict):
            raw_env = payload.get("envelope")
            env = raw_env if isinstance(raw_env, dict) else {}
            return payload, env
    return {}, {}


def _format_recipient_value(value: Any) -> str:
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, list):
        parts: list[str] = []
        for item in value:
            if isinstance(item, str) and item.strip():
                parts.append(item.strip())
            elif isinstance(item, dict):
                candidate = str(item.get("email") or item.get("name") or "").strip()
                if candidate:
                    parts.append(candidate)
        return ", ".join(parts)
    return ""


def _extract_mail_draft_to(
    payload: dict[str, Any],
    draft: dict[str, Any],
    envelope: dict[str, Any],
    dir_env: dict[str, Any],
) -> str:
    for candidate in (
        draft.get("to"),
        payload.get("to"),
        envelope.get("to"),
        dir_env.get("to"),
    ):
        formatted = _format_recipient_value(candidate)
        if formatted:
            return formatted
    for raw_recipients in (payload.get("recipients"), draft.get("recipients")):
        if not isinstance(raw_recipients, list) or not raw_recipients:
            continue
        to_entries = [
            item
            for item in raw_recipients
            if not isinstance(item, dict) or str(item.get("role") or "to").strip().lower() == "to"
        ]
        formatted = _format_recipient_value(to_entries or raw_recipients)
        if formatted:
            return formatted
    for fallback in (
        payload.get("recipient_display"),
        draft.get("recipient_display"),
        draft.get("recipient"),
        payload.get("recipient"),
    ):
        if isinstance(fallback, str) and fallback.strip():
            return fallback.strip()
    return "Recipient"


def _enriched_tool_a2ui_surfaces(
    tool_name: str,
    raw_response: Any,
    *,
    state_delta: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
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
            if isinstance(otp, dict) and isinstance(otp.get("secretRef"), str):
                surfaces.append(
                    build_sensitive_code_surface(
                        secret_ref=otp["secretRef"],
                        sender_label=str(
                            otp.get("sender") or otp.get("label") or "Verification email"
                        ),
                    )
                )
            live_sources = payload.get("live_sources")
            if status == "ok" and isinstance(live_sources, list) and live_sources:
                mail_items: list[dict[str, Any]] = []
                accounts_seen: list[str] = []
                for idx, src in enumerate(live_sources[:12]):
                    if not isinstance(src, dict):
                        continue
                    subj = str(src.get("subject") or src.get("title") or f"Email {idx + 1}").strip()
                    sender = str(src.get("from") or src.get("sender") or "").strip()
                    snippet = str(src.get("snippet") or src.get("summary") or "").strip()
                    acct = str(src.get("account_email") or "").strip()
                    if acct and acct not in accounts_seen:
                        accounts_seen.append(acct)
                    item: dict[str, Any] = {
                        "subject": subj,
                        "sender": sender,
                        "snippet": snippet,
                    }
                    if src.get("received_at_local"):
                        item["received_at_local"] = src["received_at_local"]
                    elif src.get("received_at") or src.get("date"):
                        item["received_at"] = src.get("received_at") or src.get("date")
                    if acct:
                        item["account_email"] = acct
                    raw_url = (
                        src.get("gmail_web_link")
                        or src.get("web_url")
                        or src.get("gmail_url")
                        or src.get("open_mail_url")
                        or src.get("open_url")
                        or src.get("url")
                    )
                    if isinstance(raw_url, str) and raw_url.strip():
                        item["gmail_web_link"] = raw_url.strip()
                    for id_key in ("thread_id", "threadId", "message_id", "messageId"):
                        raw_id = src.get(id_key)
                        if isinstance(raw_id, str) and raw_id.strip():
                            item[id_key] = raw_id.strip()
                    mail_items.append(item)
                if mail_items:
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
                            items=mail_items,
                            title="Matched mail",
                            subtitle=f"{len(mail_items)} message{'s' if len(mail_items) != 1 else ''} found",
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
            raw_draft = payload.get("draft")
            draft: dict[str, Any] = raw_draft if isinstance(raw_draft, dict) else payload
            raw_envelope = payload.get("envelope")
            envelope: dict[str, Any] = raw_envelope if isinstance(raw_envelope, dict) else {}
            dir_payload, dir_env = _pending_mail_draft_state(state_delta)
            to_str = _extract_mail_draft_to(payload, draft, envelope, dir_env)
            subject_str = str(
                draft.get("subject")
                or payload.get("subject")
                or envelope.get("subject")
                or dir_env.get("subject")
                or dir_payload.get("subject")
                or "(No subject)"
            )
            body_preview_str = str(
                draft.get("body")
                or draft.get("body_preview")
                or payload.get("body")
                or payload.get("body_preview")
                or envelope.get("body")
                or dir_env.get("body")
                or ""
            )
            scheduled_str = (
                str(
                    draft.get("scheduled_for")
                    or draft.get("send_at")
                    or payload.get("scheduled_send_display")
                    or payload.get("scheduled_send_at")
                    or dir_payload.get("scheduled_send_display")
                    or dir_payload.get("scheduled_send_at")
                    or ""
                ).strip()
                or None
            )
            mode: Any = (
                "reply"
                if "reply" in tool_name
                else "forward"
                if "forward" in tool_name
                else "compose"
            )
            return [
                build_mail_draft_review_surface(
                    to_Summary=to_str,
                    subject=subject_str,
                    body_preview=body_preview_str,
                    account_email=str(
                        draft.get("account_email")
                        or draft.get("from")
                        or payload.get("account_email")
                        or payload.get("from")
                        or ""
                    )
                    or None,
                    mode=mode,
                    scheduled_for=scheduled_str,
                    draft_id=str(
                        draft.get("draft_id")
                        or draft.get("id")
                        or payload.get("draft_id")
                        or payload.get("id")
                        or ""
                    )
                    or None,
                )
            ]

        if tool_name == "propose_send_message" and status in {
            "confirmation_required",
            "proposal_ready",
            "review_required",
            "ok",
        }:
            raw_directive = payload.get("directive")
            raw_dir_payload = (
                raw_directive.get("payload") if isinstance(raw_directive, dict) else None
            )
            dir_payload = raw_dir_payload if isinstance(raw_dir_payload, dict) else {}
            recipient = str(
                payload.get("recipient_name")
                or dir_payload.get("recipientName")
                or payload.get("recipient")
                or "Recipient"
            ).strip()
            msg_body = str(
                payload.get("body") or dir_payload.get("body") or payload.get("message_body") or ""
            ).strip()
            msg_proposal_id = (
                str(
                    payload.get("proposal_id")
                    or payload.get("proposalId")
                    or dir_payload.get("proposalId")
                    or ""
                ).strip()
                or None
            )
            msg_conv_id = (
                str(
                    payload.get("conversation_id") or dir_payload.get("conversationId") or ""
                ).strip()
                or None
            )
            if recipient and msg_body:
                return [
                    build_message_draft_surface(
                        recipient_name=recipient,
                        body=msg_body,
                        proposal_id=msg_proposal_id,
                        conversation_id=msg_conv_id,
                    )
                ]

        if tool_name in _CALENDAR_PROPOSAL_TOOLS and status in {
            "ok",
            "confirmation_required",
            "review_required",
            "proposal_ready",
            "staged",
        }:
            from hushh_mcp.one_adk.morphy_a2ui import (
                _combine_local_window,
                format_human_a2ui_datetime,
            )

            raw_directive = payload.get("directive")
            raw_directive_payload = (
                raw_directive.get("payload") if isinstance(raw_directive, dict) else None
            )
            directive_payload: dict[str, Any] = (
                raw_directive_payload if isinstance(raw_directive_payload, dict) else {}
            )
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
                or payload.get("title")
                or payload.get("summary")
                or "Calendar event"
            )
            start_source = (
                directive_payload.get("startAt")
                or proposal.get("start_at")
                or proposal.get("start_date")
                or proposal.get("start")
                or current_event.get("local_start_at")
                or current_event.get("start")
                or payload.get("start_at")
                or payload.get("start_date")
            )
            end_source = (
                directive_payload.get("endAt")
                or proposal.get("end_at")
                or proposal.get("end_date")
                or proposal.get("end")
                or current_event.get("local_end_at")
                or current_event.get("end")
                or payload.get("end_at")
                or payload.get("end_date")
            )
            all_day = bool(
                proposal.get("all_day") or directive_payload.get("allDay") or payload.get("all_day")
            )
            time_zone = (
                str(
                    directive_payload.get("timeZone")
                    or proposal.get("time_zone")
                    or proposal.get("display_time_zone")
                    or current_event.get("display_time_zone")
                    or current_event.get("time_zone")
                    or payload.get("time_zone")
                    or payload.get("timeZone")
                    or (start_source.get("timeZone") if isinstance(start_source, dict) else "")
                    or ""
                ).strip()
                or None
            )
            formatted_start = format_human_a2ui_datetime(
                start_source,
                all_day_hint=all_day,
                time_zone=time_zone,
                include_tz=bool(time_zone),
            )
            formatted_end = format_human_a2ui_datetime(
                end_source,
                all_day_hint=all_day,
                time_zone=time_zone,
                include_tz=bool(time_zone),
            )
            if formatted_start:
                s_date, combined_window = _combine_local_window(formatted_start, formatted_end)
            else:
                s_date, combined_window = "", ""
            date_lbl = str(
                proposal.get("date")
                or payload.get("date")
                or s_date
                or format_human_a2ui_datetime(
                    proposal.get("start_date"),
                    all_day_hint=False,
                    time_zone=time_zone,
                )
                or "Scheduled date"
            )
            window_lbl = str(
                proposal.get("time_window")
                or payload.get("time_window")
                or proposal.get("window")
                or (
                    "All day"
                    if all_day
                    else combined_window
                    if combined_window
                    else f"{proposal.get('start_time', '')} - {proposal.get('end_time', '')}".strip(
                        " -"
                    )
                )
                or "Scheduled time"
            )
            dur_minutes = (
                proposal.get("duration_minutes")
                or directive_payload.get("durationMinutes")
                or payload.get("duration_minutes")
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
            start_at_str = (
                str(start_source.get("dateTime") or start_source.get("date") or "").strip() or None
                if isinstance(start_source, dict)
                else (str(start_source).strip() or None if isinstance(start_source, str) else None)
            )
            end_at_str = (
                str(end_source.get("dateTime") or end_source.get("date") or "").strip() or None
                if isinstance(end_source, dict)
                else (str(end_source).strip() or None if isinstance(end_source, str) else None)
            )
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
                        payload.get("proposal_id")
                        or payload.get("proposalId")
                        or directive_payload.get("proposalId")
                        or proposal.get("proposal_id")
                        or proposal.get("id")
                        or ""
                    )
                    or None,
                    time_zone=time_zone,
                    start_at=start_at_str,
                    end_at=end_at_str,
                    all_day=all_day,
                )
            ]

        if tool_name in {"calendar_summary", "calendar_events"} and status == "ok":
            raw_events = payload.get("events") or payload.get("items")
            if isinstance(raw_events, list) and raw_events:
                sched_tz = (
                    str(
                        payload.get("time_zone")
                        or payload.get("display_time_zone")
                        or payload.get("timezone")
                        or ""
                    ).strip()
                    or None
                )
                return [
                    build_calendar_schedule_surface(
                        events=[e for e in raw_events if isinstance(e, dict)],
                        conflict_count=int(payload.get("conflict_count") or 0),
                        free_window_summary=str(payload.get("next_free_slot") or "") or None,
                        time_zone=sched_tz,
                    )
                ]

        if tool_name in {"read_plaid_mirror", "sync_plaid_connector"} and status in {
            "ok",
            "synced",
            "ready",
        }:
            inst_count = int(
                payload.get("institution_count") or len(payload.get("institutions") or ())
            )
            acct_count = int(payload.get("account_count") or len(payload.get("accounts") or ()))
            return [
                build_plaid_cashflow_surface(
                    connected=payload.get("connected", True) is not False,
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
            return [
                build_drive_share_review_surface(
                    file_name=first_name,
                    recipient_label=recipient,
                    role_label=str(payload.get("role") or "Viewer").capitalize(),
                    file_count=max(1, len(files) if files else int(payload.get("file_count") or 1)),
                )
            ]

        if tool_name == POD_SCHEDULE_TOOL:
            from hushh_mcp.one_adk.morphy_a2ui import format_human_a2ui_datetime

            sched = pod_schedule_proposal_from_result(payload)
            if sched:
                cadence = str(sched["repeat"]).capitalize()
                tz_name = str(sched.get("timezone") or "UTC").strip() or "UTC"
                if sched.get("run_at"):
                    human_run = (
                        format_human_a2ui_datetime(
                            sched["run_at"],
                            time_zone=tz_name,
                            include_tz=True,
                        )
                        or str(sched["run_at"])[:16]
                    )
                    cadence = f"{cadence} · {human_run}"
                return [
                    build_schedule_proposal_surface(
                        title=sched["title"],
                        cadence_label=cadence,
                        instruction_summary=sched["instruction"],
                        timezone_label=tz_name,
                    )
                ]

        if tool_name == POD_SCHEDULE_CONTROL_TOOL:
            ctrl = pod_schedule_control_from_result(payload)
            if ctrl:
                op = str(ctrl["operation"]).strip().lower()
                op_verb = {
                    "view": "Review saved schedule",
                    "pause": "Pause saved schedule",
                    "resume": "Resume saved schedule",
                    "cancel": "Cancel saved schedule",
                }.get(op, "Manage saved schedule")
                target_query = str(ctrl.get("query") or "").strip()
                subject_text = (
                    target_query
                    if target_query
                    else (
                        "Most recent schedule in this chat"
                        if ctrl.get("refer_to_last")
                        else "Saved schedules"
                    )
                )
                return [
                    build_schedule_proposal_surface(
                        title=f"{op_verb}: {target_query}" if target_query else op_verb,
                        cadence_label=op.capitalize(),
                        instruction_summary=subject_text,
                        timezone_label="Local",
                        target_label="Schedule control",
                    )
                ]

        if tool_name == GOAL_PLAN_TOOL:
            goal = goal_plan_proposal_from_result(payload)
            if goal:
                approaches = [
                    {
                        "id": str(item.get("id") or f"opt_{idx}"),
                        "label": str(item.get("label") or item.get("title") or "Option"),
                        "detail": str(item.get("detail") or item.get("summary") or ""),
                    }
                    for idx, item in enumerate(goal.get("approaches") or [])
                    if isinstance(item, dict)
                ]
                milestones = [
                    str(m.get("title") if isinstance(m, dict) else m)
                    for m in (goal.get("milestones") or goal.get("steps") or [])
                    if str(m.get("title") if isinstance(m, dict) else m).strip()
                ]
                return [
                    build_goal_plan_surface(
                        title=str(goal.get("title") or "Goal plan"),
                        target_date=str(goal.get("target_date") or goal.get("targetDate") or "")
                        or None,
                        approaches=approaches,
                        milestones=milestones,
                    )
                ]

        if tool_name == TOOL_NAME:
            loc = location_chat_proposal_from_result(payload)
            if loc:
                recipients_raw = loc.get("recipients") or loc.get("people") or []
                recipients = [
                    str(r.get("displayName") if isinstance(r, dict) else r)
                    for r in (recipients_raw if isinstance(recipients_raw, list) else [])
                    if str(r.get("displayName") if isinstance(r, dict) else r).strip()
                ] or ["Trusted contact"]
                return [
                    build_location_proposal_surface(
                        action_label=str(
                            loc.get("title") or loc.get("action") or "Share temporary location"
                        ),
                        recipients=recipients,
                        duration_label=str(loc.get("durationLabel") or loc.get("duration") or "")
                        or None,
                        note=str(loc.get("note") or loc.get("summary") or "") or None,
                    )
                ]

        if tool_name in {"start_browser_task", "inspect_browser_task", "resume_browser_task"}:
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


def _finance_tool_a2ui_surfaces(
    tool_name: str, payload: dict[str, Any], status: str
) -> list[dict[str, Any]]:
    """Zero-hop deterministic Morphy-One A2UI v1.0 auto-projection for Finance tools.

    Gated behind ``one_finance_chat_semantic_brain`` so UAT/Production stay untouched
    until Phase 4 sign-off while Dev eliminates the 2.5-4s follow-up card-emit LLM hop.
    """
    from hushh_mcp.one_adk.agui_turn_timing import record_finance_stage
    from hushh_mcp.runtime_settings import one_finance_chat_semantic_brain_enabled

    if not one_finance_chat_semantic_brain_enabled():
        return []

    started = time.perf_counter()
    surfaces: list[dict[str, Any]] = []

    if tool_name in _FINANCE_PORTFOLIO_TOOLS and status in {"ok", "read_complete", "ready"}:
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
                surfaces.append(
                    build_stock_preview_surface(
                        ticker=str(row["ticker"]),
                        company_name=str(row.get("name") or "") or None,
                        price_label=_format_spot_price(row.get("price")),
                        change_label=_format_change_pct(row.get("change_percent_today")),
                        as_of_label=f"As of {as_of}" if as_of else None,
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
        surfaces.append(build_market_movers_surface(view=view))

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

    elif tool_name == "run_stock_debate" and status == "ok":
        ticker = str(payload.get("ticker") or "").strip().upper()
        if ticker:
            as_of = str(payload.get("as_of") or "").strip()[:19]
            surfaces.append(
                build_stock_decision_surface(
                    ticker=ticker,
                    decision=str(payload.get("decision") or "HOLD"),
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

    elif tool_name in _FINANCE_VERDICT_TOOLS and status == "ok":
        ticker = str(payload.get("ticker") or "").strip().upper()
        if ticker:
            raw_quote = payload.get("quote")
            quote: dict[str, Any] = raw_quote if isinstance(raw_quote, dict) else {}
            raw_screening = payload.get("screening")
            screening: dict[str, Any] = raw_screening if isinstance(raw_screening, dict) else {}
            quality_badge: str | None = None
            tier = screening.get("tier")
            verdict = str(
                screening.get("quality_verdict")
                or payload.get("decision")
                or payload.get("verdict")
                or ""
            ).strip()
            if tier:
                quality_badge = f"Tier {tier}"
            elif verdict:
                quality_badge = verdict.replace("_", " ").title()
            as_of = str(quote.get("as_of") or payload.get("as_of") or "").strip()[:19]
            surfaces.append(
                build_stock_preview_surface(
                    ticker=ticker,
                    company_name=str(quote.get("name") or payload.get("company_name") or "")
                    or None,
                    price_label=_format_spot_price(quote.get("price") or payload.get("price")),
                    change_label=_format_change_pct(
                        quote.get("change_percent_today")
                        if "change_percent_today" in quote
                        else payload.get("change_percent_today")
                    ),
                    as_of_label=f"As of {as_of}" if as_of else None,
                    quality_badge=quality_badge,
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
        surfaces.append(build_finance_share_surface(audience="verified_advisor"))

    elif tool_name == "read_plaid_financial_posture" and status in {"ok", "synced", "ready"}:
        inst_count = int(payload.get("institution_count") or len(payload.get("institutions") or ()))
        acct_count = int(payload.get("account_count") or len(payload.get("accounts") or ()))
        surfaces.append(
            build_plaid_cashflow_surface(
                connected=payload.get("connected", True) is not False,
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
        "record_compact_activity_receipt",
    }
)


def project_post_tool_a2ui_surfaces(tool_name: str, raw_response: Any) -> list[dict[str, Any]]:
    """Return validated post-tool Morphy-One A2UI v1.0 surfaces for live SSE projection."""
    if not tool_name or tool_name == A2UI_TOOL_NAME:
        return []
    if tool_name == "ask_email_agent":
        surface = _mail_brief_surface(raw_response)
        if surface:
            return [surface]
    return _enriched_tool_a2ui_surfaces(tool_name, raw_response)


def project_durable_post_tool_a2ui_surfaces(
    tool_name: str, raw_response: Any
) -> list[dict[str, Any]]:
    """Return strictly PII-free structural A2UI surfaces safe for server-side ADK history.

    Never retains email subjects, calendar titles, browser URLs, account emails, or draft bodies;
    those travel over the live encrypted SSE turn and hydrate from the client's unlocked vault.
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
        redacted_plaid = {
            "status": payload.get("status"),
            "connected": payload.get("connected", True),
        }
        return _enriched_tool_a2ui_surfaces(tool_name, redacted_plaid)
    if tool_name in _FINANCE_PORTFOLIO_TOOLS:
        redacted_portfolio = {
            "status": payload.get("status"),
            "section": payload.get("section") or "holdings",
        }
        return _enriched_tool_a2ui_surfaces(tool_name, redacted_portfolio)
    if tool_name == "get_my_location":
        return _enriched_tool_a2ui_surfaces(tool_name, {"status": payload.get("status")})
    if tool_name == "record_compact_activity_receipt":
        return _enriched_tool_a2ui_surfaces(tool_name, payload)
    return []


def encode_native_chat_output(event: Event, *, location_chat_review: bool = False) -> bytes:
    """Project an admitted One event without exposing provider or session state."""
    if event.author != "one":
        return b""

    parts: list[dict[str, Any]] = []
    frames: list[str] = []
    actions = getattr(event, "actions", None)
    raw_state_delta = getattr(actions, "state_delta", None)
    state_delta = raw_state_delta if isinstance(raw_state_delta, dict) else None
    content = getattr(event, "content", None)
    for part in (content.parts or []) if content is not None else []:
        if part.thought:
            continue
        if content is not None and content.role == "model" and part.text:
            parts.append({"text": part.text})
        response = part.function_response
        if event.partial or response is None:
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
        if response.name in (GOAL_PLAN_TOOL, SAVED_GOALS_TOOL):
            proposal = goal_plan_proposal_from_result(
                response.response, workspace=response.name == SAVED_GOALS_TOOL
            )
            if proposal:
                parts.append({"functionResponse": {"name": response.name, "response": proposal}})
            continue
        if (
            response.name in (POD_SCHEDULE_TOOL, POD_SCHEDULE_CONTROL_TOOL)
            and os.getenv("HUSHH_DEPLOY_ENV", "").strip().lower() == "dev"
        ):
            project = (
                pod_schedule_control_from_result
                if response.name == POD_SCHEDULE_CONTROL_TOOL
                else pod_schedule_proposal_from_result
            )
            proposal = project(response.response)
            if proposal:
                parts.append({"functionResponse": {"name": response.name, "response": proposal}})
            continue
        if response.name == FILE_SCHEDULE_TOOL:
            schedule_proposal = file_schedule_proposal_from_result(response.response)
            if schedule_proposal:
                parts.append(
                    {
                        "functionResponse": {
                            "name": FILE_SCHEDULE_TOOL,
                            "response": schedule_proposal,
                        }
                    }
                )
            continue
        if response.name == "ask_email_agent":
            surface = _mail_brief_surface(response.response)
            if surface:
                parts.append(
                    {
                        "functionResponse": {
                            "name": A2UI_TOOL_NAME,
                            "response": {"validated_a2ui_json": [surface]},
                        }
                    }
                )
                continue
        if response.name and response.name != A2UI_TOOL_NAME:
            enriched = _enriched_tool_a2ui_surfaces(
                response.name,
                response.response,
                state_delta=state_delta,
            )
            if enriched:
                parts.append(
                    {
                        "functionResponse": {
                            "name": A2UI_TOOL_NAME,
                            "response": {"validated_a2ui_json": enriched},
                        }
                    }
                )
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

    if parts:
        frames.append(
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
