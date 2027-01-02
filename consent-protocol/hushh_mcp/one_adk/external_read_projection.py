"""Redacted durable projection of connector-read turns, never a live mutation."""

from __future__ import annotations

import hashlib
import re
from typing import Any

from google.adk.sessions import Session

from hushh_mcp.adk_bridge.contract import SpecialistReadResult
from hushh_mcp.one_adk.account_context_contract import (
    ACCOUNT_CONTEXT_TOOL,
    PRIVATE_ACCOUNT_ANSWER,
    STATE_ACCOUNT_CONTEXT_ENABLED,
    STATE_ACCOUNT_CONTEXT_PRIVATE,
)
from hushh_mcp.one_adk.contacts_tool import STATE_CONTACT_CALENDAR_READ
from hushh_mcp.one_adk.external_read_boundary import (
    MESSAGE_READ_TOOLS,
    OUTSIDE_TEXT_TOOLS,
    READ_TOOLS,
    STATE_CALENDAR_ONLY_READS,
    STATE_CHAINED_READ_COUNT,
    STATE_DRIVE_READ_OUTCOME,
    STATE_EXECUTION_SURFACE,
    STATE_EXTERNAL_READ,
    STATE_EXTERNAL_READ_CONTINUATION,
    STATE_MAIL_DRILLDOWN_USED,
    STATE_MAIL_EMPTY_RETRIES,
    STATE_OUTSIDE_TEXT,
    STATE_OWNER_AVAILABILITY_ONLY,
    STATE_PROBE_UNTRUSTED,
    STATE_SELECTED_DRIVE_SHARE,
)
from hushh_mcp.one_adk.finance_a2ui import native_finance_receipt_kind
from hushh_mcp.one_adk.follow_up_suggestions import tool_next_steps
from hushh_mcp.one_adk.native_chat_output import (
    A2UI_TOOL_NAME,
    _browser_task_receipt,
    project_durable_post_tool_a2ui_surfaces,
    with_connector_card_id,
)
from hushh_mcp.one_adk.plaid_connector_tools import (
    PLAID_RESULT_STATUSES,
    PLAID_TOOL_NAMES,
    STATE_PLAID_CLIENT_READY,
    STATE_PLAID_POSTURE,
    STATE_PLAID_RESULT,
)
from hushh_mcp.one_adk.portfolio_context_contract import (
    PORTFOLIO_CONTEXT_TOOL,
    STATE_NATIVE_PORTFOLIO_READ,
    STATE_PORTFOLIO_CONTEXT_ENABLED,
    STATE_PORTFOLIO_CONTEXT_PRIVATE,
)
from hushh_mcp.one_adk.receipt_client_tools import (
    PRIVATE_DEVICE_READ_TOOLS,
    PRIVATE_RECEIPT_ANSWER,
    STATE_RECEIPT_PRIVATE,
    STATE_RECEIPT_RESULT,
)
from hushh_mcp.one_adk.wiki_recall_tools import (
    STATE_WIKI_CLIENT_READY,
    STATE_WIKI_HOT_DIGEST,
    STATE_WIKI_RESULT,
    WIKI_TOOL_NAMES,
)
from hushh_mcp.services.pod_browser.contracts import BrowserBinding

# These limits last one turn, so saved chat redacts the results they covered.
_REDACTED_READS = READ_TOOLS.keys() | MESSAGE_READ_TOOLS | OUTSIDE_TEXT_TOOLS

_EPHEMERAL = frozenset(
    {
        "hussh:pending_directive:calendar_invitations",
        "hussh:pending_directive:calendar",
        STATE_EXECUTION_SURFACE,
        STATE_DRIVE_READ_OUTCOME,
        STATE_EXTERNAL_READ,
        STATE_EXTERNAL_READ_CONTINUATION,
        STATE_OUTSIDE_TEXT,
        STATE_OWNER_AVAILABILITY_ONLY,
        STATE_CALENDAR_ONLY_READS,
        STATE_PROBE_UNTRUSTED,
        STATE_CHAINED_READ_COUNT,
        STATE_CONTACT_CALENDAR_READ,
        STATE_MAIL_EMPTY_RETRIES,
        STATE_MAIL_DRILLDOWN_USED,
        STATE_SELECTED_DRIVE_SHARE,
        STATE_RECEIPT_RESULT,
        STATE_WIKI_CLIENT_READY,
        STATE_WIKI_HOT_DIGEST,
        STATE_WIKI_RESULT,
        STATE_PLAID_CLIENT_READY,
        STATE_PLAID_POSTURE,
        STATE_PLAID_RESULT,
        STATE_PORTFOLIO_CONTEXT_ENABLED,
        STATE_NATIVE_PORTFOLIO_READ,
        STATE_ACCOUNT_CONTEXT_ENABLED,
        "temp:one_verified_approvals",
        "temp:hussh:workspace_chat_admission",
        "temp:hussh:drive_search_selection",
        "temp:hussh:mcp_approval",
        "temp:hussh:calendar_request_scope",
        "temp:hussh:calendar_replies_card",
        "temp:hussh:calendar_changes_now",
        "temp:hussh:turn_started_at",
        # Agent Chat stores source text behind an in-process request secret.
        # Remove both handles before encrypting a conversation snapshot so a
        # selected Gmail request cannot affect a later turn.
        "temp:hussh:gmail_information_request_workflow_id",
        "temp:hussh:gmail_information_request_context",
        "temp:hussh:pending_email_draft",
        "temp:hussh:mail_choices",
        "temp:hussh:waiting_card",
        "temp:hussh:card_answer",
        "hussh:pending_directive:chat.answer_card",
        "hussh:pending_directive:connect.review_address",
        "hussh:gmail_information_request_context",
        "hussh:pending_directive:gmail_information_request_reply",
        "hussh:pending_directive:agent_email_specialist",
        "hussh:pending_directive:gmail_reply_draft",
        # A forward's directive holds the whole email. That it may not be sent is kept apart from it.
        "hussh:pending_directive:gmail_email_draft",
        "hussh:pending_directive:gmail_mailbox",
    }
)
_CALENDAR_PROPOSAL_TOOLS = frozenset(
    {
        "propose_calendar_booking_link",
        "propose_calendar_schedule",
        "propose_calendar_event",
        "propose_calendar_reschedule",
        "propose_calendar_cancellation",
    }
)
_CALENDAR_SAFE_CALL_ARGS = (
    "account_id",
    "calendar_id",
    "start_at",
    "end_at",
    "start_date",
    "end_date",
    "time_zone",
    "slot_ordinal",
    "opening_ordinal",
    "event_ordinal",
    "recent_booking",
)
_PRIVATE_DRAFT_TOOLS = frozenset(
    {
        "open_calendar_invitation",
        *_CALENDAR_PROPOSAL_TOOLS,
        "open_gmail_email_draft",
        "open_gmail_forward_draft",
        "open_gmail_information_request_reply",
        "open_gmail_reply_draft",
    }
)


def _sanitized_calendar_proposal_args(args: Any) -> dict[str, Any]:
    if not isinstance(args, dict):
        return {}
    out: dict[str, Any] = {}
    for key in _CALENDAR_SAFE_CALL_ARGS:
        val = args.get(key)
        if isinstance(val, (bool, int)):
            out[key] = val
        elif isinstance(val, str) and 0 < len(val) <= 128:
            out[key] = val
    return out


def _sanitized_calendar_proposal_response(response: Any) -> dict[str, Any]:
    """Preserve compact proposal coordinates without raw titles, descriptions, or guests."""
    if not isinstance(response, dict):
        return {"status": "failed"}
    status = response.get("status")
    safe: dict[str, Any] = {
        "status": status if isinstance(status, str) and len(status) <= 64 else "unknown"
    }
    proposal_id = response.get("proposal_id")
    if isinstance(proposal_id, str) and 0 < len(proposal_id) <= 128:
        safe["proposal_id"] = proposal_id
    reason_code = response.get("reason_code")
    if isinstance(reason_code, str) and 0 < len(reason_code) <= 64:
        safe["reason_code"] = reason_code
    raw_plan = response.get("plan")
    plan: dict[str, Any] = raw_plan if isinstance(raw_plan, dict) else {}
    for key in (
        "account_id",
        "calendar_id",
        "start_at",
        "end_at",
        "start_date",
        "end_date",
        "time_zone",
    ):
        val = plan.get(key) if key in plan else response.get(key)
        if isinstance(val, str) and 0 < len(val) <= 128:
            safe[key] = val
    return safe


def _shown_buttons(result: Any) -> dict[str, Any]:
    from hushh_mcp.one_adk.people_reply import card_status

    steps = tool_next_steps(result.name, result.response)
    card = card_status(result.response)
    return {
        **({"next_steps": steps} if steps else {}),
        **({"connection_card": card} if card else {}),
    }


def _redacted_draft(response: Any) -> dict[str, Any]:
    """Nothing of the draft but its status and the id its send receipt is filed under.

    Without the status, an attempt that failed or asked a question reads later as a draft.
    """
    from hushh_mcp.one_adk.action_lifecycle import draft_ref

    if not isinstance(response, dict):
        return {"content_redacted": True, "status": "unknown"}
    status, draft = response.get("status"), draft_ref(response)
    safe: dict[str, Any] = {"content_redacted": True}
    if isinstance(status, str) and re.fullmatch(r"[a-z_]{1,64}", status):
        safe["status"] = status
    if re.fullmatch(r"gmod_[\w-]{1,64}|reply_[0-9a-f]{32}", draft):
        safe["proposal_id"] = draft
    return safe


def redacted_read_receipt(response: Any) -> dict[str, Any]:
    receipt: dict[str, Any] = {"content_redacted": True}
    if isinstance(response, dict):
        status = response.get("status")
        if status in {"ok", "blocked", "unavailable"}:
            receipt.update(
                {
                    "status": status,
                    "private_result": "not_retained",
                    "truncated": response.get("truncated") is True,
                }
            )
    try:
        structured = SpecialistReadResult.model_validate(response.get("structured"))
    except (AttributeError, ValueError):
        return receipt
    # Source labels are authored constants today. Do not start retaining file
    # names if a future source adds them; keep only opaque refs and kind here.
    safe = structured.model_dump(mode="json")
    # Persist the legacy summary for installed clients that validate exact keys.
    safe.pop("truncation_reasons", None)
    # Search text is private tool input. The UI restores active jobs through
    # their owner-authenticated API, not by replaying a stored tool receipt.
    safe["background_search_available"] = False
    safe["background_search_query"] = None
    for source in safe["sources"]:
        source["label"] = "Mail" if safe["connector"] == "mail" else "Document"
    receipt["structured"] = safe
    receipt["status"] = structured.status
    return receipt


def _browser_creation_metadata(event, response, *, owner_id: str, calls: set[tuple]) -> dict | None:
    """Keep a correlated discovery/history anchor, never the Browser tool payload."""
    if (
        event.author != "one"
        or event.partial
        or response.name != "start_browser_task"
        or (event.invocation_id, response.id) not in calls
        or _browser_task_receipt(event, response) is None
    ):
        return None
    raw = response.response["binding"]
    fields = ("owner_id", "pod_id", "incarnation", "task_id")
    if set(response.response) == {"status", "binding"} and set(raw) == set(fields):
        # Re-saving decoded history must preserve this closed, presentation-only
        # shape. It deliberately carries no expiry or execution environment.
        if any(not isinstance(value, str) or not 0 < len(value) <= 256 for value in raw.values()):
            return None
        metadata = dict(raw)
    else:
        try:
            binding = BrowserBinding.model_validate(
                {key: raw.get(key) for key in BrowserBinding.model_fields}
            )
        except ValueError:
            return None
        metadata = {key: getattr(binding, key) for key in fields}
    if metadata["owner_id"] != owner_id:
        return None
    return {"status": "accepted", "binding": metadata}


def _connector_card(surface: Any) -> str | None:
    """The provider a saved connector card is about, or None for any other surface."""
    create = surface.get("createSurface") if isinstance(surface, dict) else None
    data = create.get("dataModel") if isinstance(create, dict) else None
    if not isinstance(data, dict) or data.get("surfaceKind") != "connector_status":
        return None
    return str(data.get("provider") or "")


def durable_external_read_projection(session: Session) -> Session:
    browser_calls = {
        (event.invocation_id, part.function_call.id)
        for event in session.events
        if event.author == "one" and event.content
        for part in event.content.parts or []
        if not part.thought
        and part.function_call
        and part.function_call.name == "start_browser_task"
    }
    account_calls = {
        part.function_call.id
        for event in session.events
        if event.content
        for part in event.content.parts or []
        if part.function_call and part.function_call.name == ACCOUNT_CONTEXT_TOOL
    }
    account_invocations = (
        set(session.state.get(STATE_ACCOUNT_CONTEXT_PRIVATE) or [])
        | {
            invocation
            for event in session.events
            for invocation in event.actions.state_delta.get(STATE_ACCOUNT_CONTEXT_PRIVATE, [])
        }
        | {
            event.invocation_id
            for event in session.events
            if event.content
            for part in event.content.parts or []
            if part.function_call and part.function_call.name == ACCOUNT_CONTEXT_TOOL
        }
    )
    portfolio_invocations = (
        set(session.state.get(STATE_PORTFOLIO_CONTEXT_PRIVATE) or [])
        | {
            invocation
            for event in session.events
            for invocation in event.actions.state_delta.get(STATE_PORTFOLIO_CONTEXT_PRIVATE, [])
        }
        | {
            event.invocation_id
            for event in session.events
            if event.content
            for part in event.content.parts or []
            if part.function_call and part.function_call.name == PORTFOLIO_CONTEXT_TOOL
        }
    )
    receipt_result_invocations = set(session.state.get(STATE_RECEIPT_PRIVATE) or []) | {
        invocation
        for event in session.events
        for invocation in event.actions.state_delta.get(STATE_RECEIPT_PRIVATE, [])
    }
    receipt_invocations = (
        set(session.state.get(STATE_RECEIPT_PRIVATE) or [])
        | {
            event.invocation_id
            for event in session.events
            if event.content
            for part in event.content.parts or []
            if (part.function_call and part.function_call.name in PRIVATE_DEVICE_READ_TOOLS)
            or (part.function_response and part.function_response.name in PRIVATE_DEVICE_READ_TOOLS)
        }
        | {
            invocation
            for event in session.events
            for invocation in event.actions.state_delta.get(STATE_RECEIPT_PRIVATE, [])
        }
    )
    read_invocations = {
        event.invocation_id
        for event in session.events
        if event.content
        for part in (event.content.parts or [])
        if (part.function_call and part.function_call.name in _REDACTED_READS)
        or (part.function_response and part.function_response.name in _REDACTED_READS)
    }
    private_draft_invocations = {
        event.invocation_id
        for event in session.events
        if event.content
        for part in (event.content.parts or [])
        if (part.function_call and part.function_call.name in _PRIVATE_DRAFT_TOOLS)
        or (part.function_response and part.function_response.name in _PRIVATE_DRAFT_TOOLS)
    }
    wiki_invocations = {
        event.invocation_id
        for event in session.events
        if event.content
        for part in (event.content.parts or [])
        if (part.function_call and part.function_call.name in WIKI_TOOL_NAMES)
        or (part.function_response and part.function_response.name in WIKI_TOOL_NAMES)
    }
    _PRIVATE_FINANCE_MIRROR_TOOLS = frozenset(
        {
            "read_portfolio_snapshot",
            "read_plaid_financial_posture",
            "run_portfolio_optimizer",
            "get_weekly_money_flywheel",
        }
    )
    plaid_invocations = {
        event.invocation_id
        for event in session.events
        if event.content
        for part in (event.content.parts or [])
        if (
            part.function_call
            and part.function_call.name in (PLAID_TOOL_NAMES | _PRIVATE_FINANCE_MIRROR_TOOLS)
        )
        or (
            part.function_response
            and part.function_response.name in (PLAID_TOOL_NAMES | _PRIVATE_FINANCE_MIRROR_TOOLS)
        )
    }
    has_visual_payload = any(
        (part.function_call and part.function_call.name == A2UI_TOOL_NAME)
        or (part.function_response and part.function_response.name == A2UI_TOOL_NAME)
        for event in session.events
        if event.content
        for part in event.content.parts or []
    )
    has_post_tool_a2ui = any(
        event.author == "one"
        and not event.partial
        and bool(
            project_durable_post_tool_a2ui_surfaces(
                part.function_response.name or "", part.function_response.response
            )
        )
        for event in session.events
        if event.content
        for part in event.content.parts or []
        if part.function_response and part.function_response.name != A2UI_TOOL_NAME
    )
    if (
        not read_invocations
        and not receipt_invocations
        and not private_draft_invocations
        and not wiki_invocations
        and not plaid_invocations
        and not has_visual_payload
        and not has_post_tool_a2ui
        and not any(key in session.state for key in _EPHEMERAL)
        and not any(
            key in event.actions.state_delta for event in session.events for key in _EPHEMERAL
        )
    ):
        return session
    projected = session.model_copy(deep=True)
    for key in _EPHEMERAL:
        projected.state.pop(key, None)
    for event in projected.events:
        # Persist only the read locator. Never restore a grant, RSVP proof or attendee.
        directive = event.actions.state_delta.get("hussh:pending_directive:calendar_invitations")
        payload = directive.get("payload") if isinstance(directive, dict) else None
        if isinstance(payload, dict) and isinstance(payload.get("review"), dict):
            import re

            card = payload["review"].get("card")
            if isinstance(card, str) and re.fullmatch(r"[0-9]{10}\.[a-f0-9]{24}", card):
                locator = {
                    key: payload[key]
                    for key in ("accountId", "startAt", "endAt", "timeZone")
                    if isinstance(payload.get(key), str)
                    and len(payload[key]) <= 128
                    and "@" not in payload[key]
                }
                if len(locator) == 4:
                    event.custom_metadata = {
                        **(event.custom_metadata or {}),
                        "calendarReplyLookup": {**locator, "card": card},
                    }
        for key in _EPHEMERAL:
            event.actions.state_delta.pop(key, None)
        if event.content is None:
            continue
        post_tool_surfaces: list[dict[str, Any]] = []
        if event.author == "one" and not event.partial:
            from hushh_mcp.one_adk.morphy_a2ui_toolset import sanitize_a2ui_surfaces_for_history

            event_key = str(
                getattr(event, "id", "") or getattr(event, "invocation_id", "") or "ev"
            )[:64]
            for part_idx, part in enumerate(event.content.parts or []):
                if (
                    part.function_response
                    and part.function_response.name
                    and part.function_response.name != A2UI_TOOL_NAME
                ):
                    projected_surfaces = with_connector_card_id(
                        project_durable_post_tool_a2ui_surfaces(
                            part.function_response.name, part.function_response.response
                        ),
                        part.function_response,
                        event.id,
                    )
                    if projected_surfaces:
                        scrubbed = sanitize_a2ui_surfaces_for_history(
                            {"validated_a2ui_json": projected_surfaces}
                        )
                        if scrubbed:
                            call_key = str(getattr(part.function_response, "id", "") or part_idx)[
                                :64
                            ]
                            for s_idx, item in enumerate(scrubbed):
                                create_obj = item.get("createSurface")
                                # A connector card keeps the id the live reply used. The app
                                # remembers a finished connection by that id.
                                if (
                                    isinstance(create_obj, dict)
                                    and (create_obj.get("dataModel") or {}).get("surfaceKind")
                                    != "connector_status"
                                ):
                                    digest = hashlib.sha256(
                                        f"{event_key}:{call_key}:{part.function_response.name}:{s_idx}".encode()
                                    ).hexdigest()[:16]
                                    create_obj["surfaceId"] = f"hist_{digest}"
                            post_tool_surfaces.extend(scrubbed)
        if post_tool_surfaces:
            existing_meta = (
                dict(event.custom_metadata) if isinstance(event.custom_metadata, dict) else {}
            )
            existing_surfaces = existing_meta.get("a2uiHistorySurfaces")
            merged = list(existing_surfaces) if isinstance(existing_surfaces, list) else []
            # A chat saved before connector cards had a stable id holds a copy of this one.
            cards = {card for item in post_tool_surfaces if (card := _connector_card(item))}
            merged = [item for item in merged if _connector_card(item) not in cards]
            existing_ids = {
                (item.get("createSurface") or {}).get("surfaceId")
                for item in merged
                if isinstance(item, dict)
            }
            for item in post_tool_surfaces:
                sid = (item.get("createSurface") or {}).get("surfaceId")
                if sid not in existing_ids:
                    merged.append(item)
                    existing_ids.add(sid)
            existing_meta["a2uiHistorySurfaces"] = merged[:8]
            event.custom_metadata = existing_meta
        for part in event.content.parts or []:
            if (
                part.function_response
                and part.function_response.id in account_calls
                and part.function_response.name == "unknown"
            ):
                part.function_response.name = ACCOUNT_CONTEXT_TOOL
            if part.function_call and (
                part.function_call.name in PRIVATE_DEVICE_READ_TOOLS
                or event.invocation_id in receipt_result_invocations
            ):
                part.function_call.args = {}
            if part.function_response and (
                part.function_response.name in PRIVATE_DEVICE_READ_TOOLS
                or event.invocation_id in receipt_result_invocations
            ):
                creation = (
                    _browser_creation_metadata(
                        event, part.function_response, owner_id=session.user_id, calls=browser_calls
                    )
                    if not part.thought
                    else None
                )
                part.function_response.response = creation or {"content_redacted": True}
            if event.author != "user" and event.invocation_id in receipt_invocations and part.text:
                if (
                    event.invocation_id in portfolio_invocations
                    and event.invocation_id not in account_invocations
                ):
                    # Private Pods store sessions encrypted under the owner's key; preserve the
                    # owner's finished portfolio answer across reload (matching Mail/Calendar/Drive)
                    # while keeping raw tool arguments/results and thoughts strictly redacted.
                    if part.thought:
                        part.text = None
                else:
                    placeholder = (
                        PRIVATE_ACCOUNT_ANSWER
                        if event.invocation_id in account_invocations
                        else PRIVATE_RECEIPT_ANSWER
                    )
                    part.text = None if part.thought else placeholder
            # Keep SDK call names, IDs, associations and opaque thought
            # signatures. Only tool arguments/results are redacted. Ordinary
            # user requests and the encrypted assistant answer are preserved.
            # Unrelated tools may have completed before Mail was selected;
            # retain their governed history cards. After Mail, only governed
            # reviewed MCP calls or the redacted client-only draft may follow.
            if part.function_call and part.function_call.name in _REDACTED_READS:
                part.function_call.args = {}
            if part.function_call and part.function_call.name == A2UI_TOOL_NAME:
                part.function_call.args = {}
            if part.function_response and part.function_response.name == A2UI_TOOL_NAME:
                from hushh_mcp.one_adk.morphy_a2ui_toolset import (
                    sanitize_a2ui_surfaces_for_history,
                )

                finance_receipt = native_finance_receipt_kind(part.function_response.response)
                a2ui_surfaces = sanitize_a2ui_surfaces_for_history(part.function_response.response)
                part.function_response.response = {
                    "content_redacted": True,
                    **({"financeHistoryReceipt": finance_receipt} if finance_receipt else {}),
                    **({"a2uiHistorySurfaces": a2ui_surfaces} if a2ui_surfaces else {}),
                }
            if part.thought and part.text:
                part.text = None
            if part.function_response and part.function_response.name in _REDACTED_READS:
                # The choices the owner was shown, in the same words. Nothing else is kept.
                part.function_response.response = {
                    **redacted_read_receipt(part.function_response.response),
                    **_shown_buttons(part.function_response),
                }
            if part.function_call and part.function_call.name in WIKI_TOOL_NAMES:
                part.function_call.args = {}
            if part.function_response and part.function_response.name in WIKI_TOOL_NAMES:
                raw_resp = part.function_response.response
                wiki_status = (
                    raw_resp.get("status")
                    if isinstance(raw_resp, dict)
                    and raw_resp.get("status")
                    in {"ok", "absent", "stale", "conflicted", "unavailable"}
                    else "ok"
                )
                part.function_response.response = {
                    "content_redacted": True,
                    "status": wiki_status,
                }
            if part.function_call and part.function_call.name in PLAID_TOOL_NAMES:
                part.function_call.args = {}
            if part.function_response and part.function_response.name in PLAID_TOOL_NAMES:
                raw_plaid_resp = part.function_response.response
                plaid_status = (
                    raw_plaid_resp.get("status")
                    if isinstance(raw_plaid_resp, dict)
                    and raw_plaid_resp.get("status") in PLAID_RESULT_STATUSES
                    else "ok"
                )
                part.function_response.response = {
                    "content_redacted": True,
                    "status": plaid_status,
                }
            if event.invocation_id in private_draft_invocations and (
                (part.function_call and part.function_call.name in _PRIVATE_DRAFT_TOOLS)
                or (part.function_response and part.function_response.name in _PRIVATE_DRAFT_TOOLS)
            ):
                if part.function_call:
                    if part.function_call.name in _CALENDAR_PROPOSAL_TOOLS:
                        part.function_call.args = _sanitized_calendar_proposal_args(
                            part.function_call.args
                        )
                    else:
                        part.function_call.args = {}
                if part.function_response:
                    safe = (
                        _sanitized_calendar_proposal_response
                        if part.function_response.name in _CALENDAR_PROPOSAL_TOOLS
                        else _redacted_draft
                    )
                    # A question's buttons stay, as the owner saw them beside One's own words.
                    part.function_response.response = {
                        **safe(part.function_response.response),
                        **_shown_buttons(part.function_response),
                    }
    return projected
