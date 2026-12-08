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
from hushh_mcp.one_adk.goal_plan_proposal import GOAL_PLAN_TOOL, goal_plan_proposal_from_result
from hushh_mcp.one_adk.location_chat_proposal import TOOL_NAME, location_chat_proposal_from_result
from hushh_mcp.one_adk.morphy_a2ui import (
    build_mail_brief_surface,
    validate_surface_message,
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
    """Compose cited, read-only rows from the specialist's owner-screen brief."""
    if os.getenv("HUSHH_DEPLOY_ENV") != "dev" or not isinstance(result, dict):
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
        if response.name == GOAL_PLAN_TOOL:
            proposal = goal_plan_proposal_from_result(response.response)
            if proposal:
                parts.append({"functionResponse": {"name": GOAL_PLAN_TOOL, "response": proposal}})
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
        if response.name != A2UI_TOOL_NAME:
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
