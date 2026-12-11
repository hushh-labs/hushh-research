"""Browser-visible fields from a native ADK chat event."""

from __future__ import annotations

import json
import os
import re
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
    build_calendar_proposal_surface,
    build_calendar_schedule_surface,
    build_connector_status_surface,
    build_drive_share_review_surface,
    build_mail_brief_surface,
    build_mail_draft_review_surface,
    build_plaid_cashflow_surface,
    build_schedule_proposal_surface,
    build_sensitive_code_surface,
    validate_surface_message,
)
from hushh_mcp.one_adk.pod_schedule_proposal import (
    POD_SCHEDULE_CONTROL_TOOL,
    POD_SCHEDULE_TOOL,
    pod_schedule_control_from_result,
    pod_schedule_proposal_from_result,
)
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
    {"propose_drive_file_share", "propose_drive_share", "propose_drive_bulk_share"}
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
                    or status in {"ok", "api_available", "connected"}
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
            "permission_required",
            "reconnect_required",
            "owner_cloud_required",
        }:
            provider = _infer_provider_for_tool(tool_name, payload)
            if provider:
                return [
                    build_connector_status_surface(
                        provider=provider,
                        status=status,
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
                rows: list[tuple[str, str]] = []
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
                    summary_cell = (
                        f"{sender} · {snippet}".strip(" ·")
                        if (sender or snippet)
                        else "Matched message"
                    )
                    rows.append((subj, summary_cell))
                if rows:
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
                            subtitle=f"{len(rows)} message{'s' if len(rows) != 1 else ''} found",
                            account_labels=accounts_seen,
                            follow_up_chips=chips,
                        )
                    )
            return surfaces

        if tool_name in _MAIL_DRAFT_TOOLS and status in {
            "ok",
            "draft_ready",
            "proposal_ready",
            "staged",
        }:
            raw_draft = payload.get("draft")
            draft: dict[str, Any] = raw_draft if isinstance(raw_draft, dict) else payload
            to_val = draft.get("to")
            if isinstance(to_val, list):
                to_str = ", ".join(str(x) for x in to_val if str(x).strip())
            else:
                to_str = str(to_val or draft.get("recipient") or "Recipient")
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
                    subject=str(draft.get("subject") or "(No subject)"),
                    body_preview=str(draft.get("body") or draft.get("body_preview") or ""),
                    account_email=str(draft.get("account_email") or draft.get("from") or "")
                    or None,
                    mode=mode,
                    scheduled_for=str(draft.get("scheduled_for") or draft.get("send_at") or "")
                    or None,
                    draft_id=str(draft.get("draft_id") or draft.get("id") or "") or None,
                )
            ]

        if tool_name in _CALENDAR_PROPOSAL_TOOLS and status in {"ok", "proposal_ready", "staged"}:
            raw_proposal = payload.get("proposal")
            proposal: dict[str, Any] = raw_proposal if isinstance(raw_proposal, dict) else payload
            action: Any = (
                "cancel"
                if "cancellation" in tool_name
                else "reschedule"
                if "reschedule" in tool_name
                else "create"
            )
            ev_title = str(proposal.get("title") or proposal.get("summary") or "Calendar event")
            date_lbl = str(
                proposal.get("date")
                or proposal.get("start_date")
                or str(proposal.get("start") or "")[:10]
                or "Scheduled date"
            )
            window_lbl = str(
                proposal.get("time_window")
                or proposal.get("window")
                or f"{proposal.get('start_time', '')} - {proposal.get('end_time', '')}".strip(" -")
                or str(proposal.get("start") or "Scheduled time")[:25]
            )
            dur_lbl = str(proposal.get("duration") or proposal.get("duration_label") or "Event")
            guests = proposal.get("attendees") or proposal.get("guests")
            guests_str = (
                ", ".join(str(g) for g in guests if str(g).strip())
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
                        proposal.get("location")
                        or (
                            "Google Meet"
                            if proposal.get("conference") or proposal.get("add_meet")
                            else ""
                        )
                    )
                    or None,
                    conflict_summary=str(conflict) if conflict else None,
                    proposal_id=str(proposal.get("proposal_id") or proposal.get("id") or "")
                    or None,
                )
            ]

        if tool_name in {"calendar_summary", "calendar_events"} and status == "ok":
            raw_events = payload.get("events") or payload.get("items")
            if isinstance(raw_events, list) and raw_events:
                return [
                    build_calendar_schedule_surface(
                        events=[e for e in raw_events if isinstance(e, dict)],
                        conflict_count=int(payload.get("conflict_count") or 0),
                        free_window_summary=str(payload.get("next_free_slot") or "") or None,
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

        if tool_name in _DRIVE_SHARE_PROPOSAL_TOOLS and status in {"ok", "proposal_ready"}:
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
            sched = pod_schedule_proposal_from_result(payload)
            if sched:
                cadence = str(sched["repeat"]).capitalize()
                if sched.get("run_at"):
                    cadence = f"{cadence} · {sched['run_at'][:16]}"
                return [
                    build_schedule_proposal_surface(
                        title=sched["title"],
                        cadence_label=cadence,
                        instruction_summary=sched["instruction"],
                        timezone_label=sched["timezone"],
                    )
                ]
    except ValueError:
        return []

    return []


def encode_native_chat_output(event: Event, *, location_chat_review: bool = False) -> bytes:
    """Project an admitted One event without exposing provider or session state."""
    if event.author != "one" or event.content is None:
        return b""

    parts: list[dict[str, Any]] = []
    frames: list[str] = []
    for part in event.content.parts or []:
        if part.thought:
            continue
        if event.content.role == "model" and part.text:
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
        if location_chat_review and response.name == TOOL_NAME:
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
            enriched = _enriched_tool_a2ui_surfaces(response.name, response.response)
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
    payload = "".join(frames)
    if any(marker in payload for marker in current_chat_key_markers()):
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
