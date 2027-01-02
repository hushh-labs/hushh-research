"""Invocation-local authority barrier after a connector read is selected.

Model-supplied content cannot clear the barrier. A fresh authenticated user turn
gets a new SDK invocation ID. Voice/proposals never get typed-chat admission.
"""

from __future__ import annotations

import json
import logging
from collections.abc import Mapping
from typing import Any

from google.adk.models.llm_response import LlmResponse
from google.genai import types

from hushh_mcp.one_adk.contacts_tool import STATE_CONTACT_CALENDAR_READ
from hushh_mcp.one_adk.pod_connector_tools import workspace_unavailable_message
from hushh_mcp.services.connector_feature_admission import connector_feature_enabled

logger = logging.getLogger(__name__)

STATE_EXECUTION_SURFACE = "temp:one_execution_surface"
STATE_CHAT_TARGETS = "temp:one_chat_discovery_targets"
STATE_CHAT_INSPECTION = "temp:one_chat_inspection_invocation"
STATE_EXTERNAL_READ = "temp:one_external_read_invocation"
STATE_EXTERNAL_READ_CONTINUATION = "temp:one_external_read_model_continuation"
# Set when an OUTSIDE_TEXT_TOOLS answer entered this turn. It keeps the card and blocks nothing.
STATE_OUTSIDE_TEXT = "temp:one_outside_text_invocation"
STATE_OWNER_AVAILABILITY_ONLY = "temp:one_owner_availability_only_invocation"
# {"invocation": id, "only": bool}. False from the first read of anything but the owner's Calendar.
STATE_CALENDAR_ONLY_READS = "temp:one_calendar_only_reads"
STATE_PROBE_UNTRUSTED = "temp:one_probe_untrusted_invocation"
STATE_CHAINED_READ_COUNT = "temp:one_chained_read_count"
STATE_CALENDAR_REVIEW_EPOCH = "temp:one_calendar_review_epoch"
STATE_DRIVE_READ_OUTCOME = "temp:one_drive_read_outcome"
STATE_MAIL_READ_OUTCOME = "temp:one_mail_read_outcome"
STATE_CALENDAR_READ_OUTCOME = "temp:one_calendar_read_outcome"
STATE_SELECTED_DRIVE_SHARE = "temp:one_selected_drive_share"
STATE_RECEIPT_HANDBACK = "temp:one_receipt_handback_invocation"
STATE_RECEIPT_SEARCH = "temp:one_receipt_search_invocation"
STATE_READ_CALL_REFUSED = "temp:one_read_call_refused_invocation"
STATE_MAIL_EMPTY_RETRIES = "temp:one_mail_empty_retries"
# Reads started in this invocation that have not come back empty.
STATE_OPEN_READS = "temp:one_open_reads"
STATE_MAIL_DRILLDOWN_USED = "temp:one_mail_drilldown_used"
STATE_INVOCATION_TOOLS_EXECUTED = "temp:one_invocation_tools_executed"
# Set when a connector read in this invocation returned ``status == "ok"``. It
# holds no provider text, only the invocation id, so a later refused read can
# tell One truthfully that the turn already has results to answer from.
STATE_READ_RESULTS_RETURNED = "temp:one_read_results_returned_invocation"
# The read that raised the barrier. Set before it runs, so a call made beside it counts.
STATE_FIRST_READ = "temp:one_first_read"
# Set when the Email specialist is admitted, so one turn asks it at most once.
STATE_MAIL_ASKED = "temp:one_mail_asked_invocation"
# Set when the Email specialist's own words already answer the whole request.
STATE_MAIL_ANSWER_FINAL = "temp:one_mail_answer_final_invocation"
_MAX_EMPTY_MAIL_RETRIES = 2
_DRIVE_READ_FAILED_ANSWER = (
    "I couldn’t complete a fresh Drive check. Earlier filenames and links in this chat "
    "have not been verified again, so I can’t confirm the current result. Please try again."
)
# Truthful connection states, not failures: retrying cannot help, so never say
# "try again". Authored here so no earlier filename is re-presented as current.
_DRIVE_CONNECTION_ANSWERS = {
    "failed": _DRIVE_READ_FAILED_ANSWER,
    "connect_required": (
        "Google Drive isn’t connected yet, so I haven’t checked any files. "
        "Connect Google Drive in Connectors, then ask me again."
    ),
    "reconnect_required": (
        "Google Drive needs to be reconnected before I can check it. Earlier filenames "
        "and links in this chat have not been verified again. Reconnect Google Drive "
        "in Connectors, then ask me again."
    ),
    # read_workspace_tool reports a missing or narrowed Drive grant this way.
    # Approving access is the only remedy, so retrying the same read cannot help.
    "permission_required": (
        "Google Drive needs your permission before I can check it. Earlier filenames "
        "and links in this chat have not been verified again. Connect Google Drive in "
        "Connectors and approve access, then ask me again."
    ),
    "hosted_pod_unavailable": workspace_unavailable_message("Google Drive"),
}
_MAIL_CONNECTION_ANSWERS = {
    "connect_required": (
        "Gmail isn’t connected yet, so I haven’t checked your inbox. "
        "Connect Gmail in Connectors, then ask me again."
    ),
    "reconnect_required": (
        "Gmail needs to be reconnected before I can check your inbox. "
        "Reconnect Gmail in Connectors, then ask me again."
    ),
    "permission_denied": (
        "Gmail needs reading permission before I can check your inbox. "
        "Review Gmail access in Connectors, then ask me again."
    ),
    "permission_required": (
        "Gmail needs your permission before I can check your inbox. "
        "Connect Gmail in Connectors and approve access, then ask me again."
    ),
    "connection_required": (
        "Allow Gmail changes in Connectors before I can organize your mailbox, then ask me again."
    ),
    "hosted_pod_unavailable": workspace_unavailable_message("Gmail"),
}
_CALENDAR_CONNECTION_ANSWERS = {
    "connect_required": (
        "Google Calendar isn’t connected yet, so I haven’t checked your schedule. "
        "Connect Google Calendar in Connectors, then ask me again."
    ),
    "reconnect_required": (
        "Google Calendar needs to be reconnected before I can check your schedule. "
        "Reconnect Google Calendar in Connectors, then ask me again."
    ),
    "permission_required": (
        "Google Calendar needs your permission before I can check your schedule. "
        "Approve Google Calendar access, then ask me again."
    ),
    "calendar_list_permission_required": (
        "Allow One to see your subscribed calendars before I can include them, then ask me again."
    ),
    "hosted_pod_unavailable": workspace_unavailable_message("Google Calendar"),
}
_CALENDAR_READ_TOOLS = frozenset(
    {
        "calendar_summary",
        "calendar_meeting_notes",
        "calendar_insights",
        "calendar_changes",
        "calendar_invitations",
        "calendar_calendars",
        "calendar_events",
        "calendar_event_detail",
        "calendar_availability",
        "calendar_schedules",
        "calendar_booking_links",
        "calendar_free_slots",
    }
)
# Meeting notes come from documents other people can edit, so they are not the Calendar itself.
_OWN_CALENDAR_READ_TOOLS = _CALENDAR_READ_TOOLS - {"calendar_meeting_notes"}
_CALENDAR_REASON_TO_OUTCOME = {
    "google_not_connected": "connect_required",
    "calendar_not_connected": "connect_required",
    "google_reauthorization_required": "reconnect_required",
    "calendar_reauthorization_required": "reconnect_required",
    "calendar_list_permission_required": "calendar_list_permission_required",
    "google_permission_required": "permission_required",
    "calendar_permission_required": "permission_required",
}
MAIL_TOOL = "ask_email_agent"
DIRECT_MAIL_READ_TOOLS = frozenset(
    {
        "gmail_search_mail",
        "gmail_scan_receipts",
        "gmail_read_thread",
        "gmail_read_attachment",
        "gmail_list_needs_reply",
        "gmail_mailbox_insights",
    }
)
READ_TOOLS = {
    "list_chats": None,
    "search_chats": None,
    "inspect_chat": None,
    MAIL_TOOL: "gmail_chat_reads",
    "gmail_search_mail": "gmail_chat_reads",
    "gmail_scan_receipts": "gmail_chat_reads",
    "gmail_read_thread": "gmail_chat_reads",
    "gmail_read_attachment": "gmail_chat_reads",
    "gmail_list_needs_reply": "gmail_chat_reads",
    "gmail_mailbox_insights": "gmail_chat_reads",
    # Resolves bounded Gmail metadata into an owner-confirmation card. It is
    # still a connector read, so no later tool in this model turn can act on
    # the selected email text.
    "propose_gmail_todo": "gmail_chat_reads",
    "ask_documents_agent": "google_drive_chat_reads",
    "read_selected_drive_search_result": "google_drive_chat_reads",
    "inspect_selected_drive_files": "google_drive_chat_reads",
    "read_google_drive": "google_drive_chat_reads",
    # Calendar event fields are provider-authored text. A Calendar read ends
    # this invocation's action authority just like a Mail or Drive read, and
    # its arguments/results must be removed from durable ADK history.
    "calendar_summary": None,
    "calendar_insights": None,
    "calendar_changes": None,
    "calendar_invitations": None,
    "calendar_calendars": None,
    "calendar_events": None,
    # The day brief: calendar and mail in one read. Mail keeps its own admission inside.
    "read_my_day": None,
    "calendar_event_detail": None,
    "calendar_availability": None,
    "calendar_schedules": None,
    "calendar_booking_links": None,
    "calendar_free_slots": None,
    "calendar_shared_free_slots": None,
    "calendar_opening_detail": None,
    "calendar_meeting_notes": None,
    "calendar_evidence_check": None,
    "search_my_contacts": None,
    # Per-provider admission and owner authority are checked inside the tool.
    # Establish the content barrier before dispatch, regardless of provider.
    "read_workspace_tool": None,
    # A probe returns untrusted server text (names, tool descriptions). Nothing
    # after it in the same turn may act on first-party information.
    "probe_private_connector": None,
    # Browser findings are website text. Nothing after this read in the same
    # model turn may act on it; the tool also raises the barrier itself.
    "wait_for_browser_task": None,
}
# Text other people wrote inside One. It sets the same barrier as a connector read and is
# redacted from saved chat the same way (external_read_projection.py). It is not in
# READ_TOOLS, which also carries connector flags and history labels these tools do not have.
MESSAGE_READ_TOOLS = frozenset(
    {"list_recent_messages", "read_message_thread", "list_circle_messages"}
)
# Tools whose answer can hold text the owner did not write: a file someone sent them, a web
# page or a news headline. The rest of the request may still run ("read this, then make a
# task"), so these do not end the turn's tools. They only end the turn's right to act with
# no card. Saved chat redacts their results too.
OUTSIDE_TEXT_TOOLS = frozenset({"files", "google_search", "finance", "get_ticker_news"})

# Tools whose outbound request text must never carry a structured private identifier
# (a card, account, or routing number) toward an outside service. This reuses the
# already-audited card/account recognition in consent_safe_summarizer.scrub_sensitive_text
# rather than a new pattern, so a public figure's own date (e.g. an ISO date) is never
# mistaken for an account number, and this file adds no new pattern-matching of its own.
_OUTBOUND_SEARCH_TOOLS = frozenset({"google_search"})


def blocked_for_structured_identifier_in_search(tool: Any, args: dict) -> dict | None:
    """Pre-dispatch refusal: block an outbound search carrying a structured private number.

    Returns a blocked-status dict when `tool` is an outbound search tool and its
    request text would be redacted by the shared, already-audited secret/account
    scrubber. Returns None otherwise (including when the text is clean).
    """
    if getattr(tool, "name", "") not in _OUTBOUND_SEARCH_TOOLS:
        return None
    request_text = args.get("request")
    if not isinstance(request_text, str) or not request_text:
        return None
    # Imported locally: consent_safe_summarizer sits downstream of this module in the
    # import graph (via consent_redaction -> consent_continuation ->
    # follow_up_suggestions, which imports names from this file), so importing it at
    # module scope here would create a circular import.
    from hushh_mcp.one_adk.consent_safe_summarizer import scrub_sensitive_text

    if scrub_sensitive_text(request_text) == request_text:
        return None
    return {
        "status": "blocked",
        "reason": "private_identifier_in_search_request",
        "message": (
            "This looks like it has a private account, card, or routing number in it. "
            "I can't send that to an outside search. Ask about the public figure on its "
            "own, without the private number, and I can look that up."
        ),
    }


_OWNER_AVAILABILITY_READ_TOOLS = frozenset(
    {
        "calendar_schedules",
        "calendar_calendars",
        "calendar_availability",
        "calendar_free_slots",
        "calendar_shared_free_slots",
        "calendar_opening_detail",
        "search_my_contacts",
    }
)
_MAX_CHAINED_OWNER_READS = 24
_MAX_MAIL_DRILLDOWNS = 4

# Read-only owner tools on action_tools.py safe to batch or chain in multi-question
# cross-domain turns after an earlier connector read (verified by exact function identity).
_SAFE_ACTION_READ_TOOL_NAMES = frozenset(
    {
        "list_my_connections",
        "get_current_time",
        "list_my_location_circles",
        "get_location_circle_members",
        "list_eligible_location_recipients",
        "get_location_sharing_history",
        "get_location_checkin_history",
        "get_last_sos_summary",
        "list_my_public_location_links",
        "get_location_setup_status",
        "get_my_location_live_summary",
        "list_my_location_shares",
        "list_location_shared_with_me",
        "list_pending_location_requests",
        "list_my_outgoing_location_requests",
        "list_pending_connection_requests",
        "list_active_grants",
        "list_my_outgoing_information_requests",
        "list_pending_information_requests",
        "list_information_shared_with_me",
        "discover_person_information",
        "read_my_pkm_domain_summary",
        "read_my_profile_status",
        "list_available_models",
    }
)
_SAFE_FINANCE_MARKET_READ_TOOLS = frozenset(
    {
        "get_market_quotes",
        "get_market_movers",
        "get_ticker_news",
        "get_cached_stock_verdict",
    }
)
_SAFE_FINANCE_CARD_VIEW_TOOLS = frozenset(
    {
        "show_portfolio_card",
        "show_stock_preview",
        "show_market_gainers",
        "show_portfolio_upload",
    }
)
_SAFE_OWNER_CLIENT_PROXY_READ_TOOLS = frozenset(
    {
        "read_portfolio_context",
        "read_plaid_mirror",
        "read_account_context",
        "search_wiki",
        "read_wiki_page",
        "trace_claim",
    }
)


def external_read_active(context: Any) -> bool:
    invocation = getattr(context, "invocation_id", None)
    return bool(invocation) and context.state.get(STATE_EXTERNAL_READ) == invocation


def _open_reads(context: Any) -> int:
    record = context.state.get(STATE_OPEN_READS)
    if isinstance(record, Mapping) and record.get("invocation") == context.invocation_id:
        return int(record["count"])
    return 0


def note_read_source(context: Any, tool_name: str) -> None:
    """Remember whether everything read in this turn came from the owner's Calendar.

    Call before the barrier is set. A barrier nobody described here counts as something else.
    """
    invocation = getattr(context, "invocation_id", None)
    record = context.state.get(STATE_CALENDAR_ONLY_READS)
    if isinstance(record, Mapping) and record.get("invocation") == invocation:
        so_far = record.get("only") is True
    else:
        so_far = not external_read_active(context)
    context.state[STATE_CALENDAR_ONLY_READS] = {
        "invocation": invocation,
        "only": so_far and tool_name in _OWN_CALENDAR_READ_TOOLS,
    }


def _count_read(context: Any, tool_name: str = "") -> None:
    """Count one more read. Call before dispatch, and before this read sets the barrier."""
    note_read_source(context, tool_name)
    # A barrier with no counted read was set by someone else, so it counts as one.
    held = _open_reads(context) or int(external_read_active(context))
    context.state[STATE_OPEN_READS] = {"invocation": context.invocation_id, "count": held + 1}


def _read_results_returned(context: Any) -> bool:
    invocation = getattr(context, "invocation_id", None)
    return bool(invocation) and context.state.get(STATE_READ_RESULTS_RETURNED) == invocation


def untrusted_external_read_active(context: Any) -> bool:
    """True when untrusted external third-party content was read in this invocation."""
    invocation = getattr(context, "invocation_id", None)
    return (
        bool(invocation)
        and context.state.get(STATE_EXTERNAL_READ) == invocation
        and context.state.get(STATE_OWNER_AVAILABILITY_ONLY) != invocation
    )


def owner_typed_turn_untainted(context: Any) -> bool:
    """True only in the owner's own typed turn before any outside text was read.

    This is the signal that a reversible in-app step (open a screen, switch or
    start a chat) is the person's request. The invocation was started by the
    authenticated owner's typed message, and nothing in it has yet returned
    text the owner did not write: mail, documents, files, web pages, news,
    calendar fields, other chats, a connector probe or a receipt hand-back. Voice,
    scheduled runs and an unidentifiable invocation never qualify, so they keep
    the tap card.
    """
    invocation = getattr(context, "invocation_id", None)
    if not isinstance(invocation, str) or not invocation:
        return False
    state = context.state
    return bool(
        state.get(STATE_EXECUTION_SURFACE) == "typed_chat"
        and not external_read_active(context)
        and not calendar_untrusted_read(context)
        and state.get(STATE_OUTSIDE_TEXT) != invocation
        and state.get(STATE_PROBE_UNTRUSTED) != invocation
        and state.get(STATE_CHAT_INSPECTION) != invocation
        and state.get(STATE_RECEIPT_HANDBACK) != invocation
    )


def only_calendar_was_read(context: Any) -> bool:
    """True in the owner's own typed turn when its only outside text is their Calendar.

    That text can still hold words from other people, so this alone approves nothing. It says
    the owner's own message may be checked against one exact change (`owner_change_check`).
    """
    invocation = getattr(context, "invocation_id", None)
    if not isinstance(invocation, str) or not invocation:
        return False
    state = context.state
    record = state.get(STATE_CALENDAR_ONLY_READS)
    return bool(
        state.get(STATE_EXECUTION_SURFACE) == "typed_chat"
        and isinstance(record, Mapping)
        and record.get("invocation") == invocation
        and record.get("only") is True
        and state.get(STATE_OUTSIDE_TEXT) != invocation
        and state.get(STATE_PROBE_UNTRUSTED) != invocation
        and state.get(STATE_CHAT_INSPECTION) != invocation
        and state.get(STATE_RECEIPT_HANDBACK) != invocation
    )


def _calendar_review_epoch(context: Any) -> int:
    record = context.state.get(STATE_CALENDAR_REVIEW_EPOCH)
    if isinstance(record, Mapping) and record.get("invocation") == getattr(
        context, "invocation_id", None
    ):
        return int(record["epoch"])
    return 0


def calendar_untrusted_read(context: Any) -> bool:
    # A subsequent empty lookup can reset the general read barrier. It cannot
    # withdraw third-party content already returned during this invocation.
    return bool(_calendar_review_epoch(context)) or untrusted_external_read_active(context)


def calendar_review_admitted(context: Any) -> bool:
    """After a read only the authenticated typed continuation may stage a review."""
    invocation = getattr(context, "invocation_id", None)
    if not external_read_active(context):
        return not calendar_untrusted_read(context)
    return bool(
        context.state.get(STATE_EXECUTION_SURFACE) == "typed_chat"
        and context.state.get(STATE_EXTERNAL_READ_CONTINUATION) == invocation
        and context.state.get(STATE_PROBE_UNTRUSTED) != invocation
    )


def calendar_read_lineage(context: Any) -> tuple:
    """Invocation-local boundary snapshot. No provider content enters a proof."""
    invocation = getattr(context, "invocation_id", None)
    tracker = context.state.get(STATE_CHAINED_READ_COUNT)
    return (
        external_read_active(context),
        _calendar_review_epoch(context),
        untrusted_external_read_active(context),
        context.state.get(STATE_PROBE_UNTRUSTED) == invocation,
        context.state.get(STATE_EXTERNAL_READ_CONTINUATION) == invocation,
        tracker.get("count")
        if isinstance(tracker, Mapping) and tracker.get("invocation") == invocation
        else 0,
        context.state.get(STATE_EXECUTION_SURFACE),
    )


def _reviewed_mcp_tool(tool: Any) -> bool:
    # Identity comes from application-owned objects, never a remote tool name
    # or its read-only annotation. Only the Chat-owned governed toolset, with
    # its canonical approval port, stays callable after the barrier. Whether a
    # call is reviewed is the toolset's own decision (the person's connectors
    # run freely; a curated first-party row runs only its reviewed reads freely
    # and keeps exact-call review for everything else).
    from hushh_mcp.one_adk.governed_mcp_toolset import _GovernedMcpTool
    from hushh_mcp.one_adk.mcp_call_approval import review_or_resume_call

    return type(tool) is _GovernedMcpTool and tool.toolset.authorize_call is review_or_resume_call


def _reviewable_draft_tool(tool: Any, context: Any, args: dict[str, Any] | None = None) -> bool:
    # These exact application-owned functions only prepare owner review.
    # They never execute a provider mutation; confirmation retains its own
    # owner/grant-bound proposal and single-claim provider-write boundary.
    from google.adk.tools import FunctionTool

    if type(tool) is not FunctionTool:
        return False
    name = getattr(tool, "name", None)
    if name in {"propose_calendar_schedule", "propose_calendar_booking_link"}:
        from hushh_mcp.agents.calendar import booking_tools

        return (
            context.state.get(STATE_EXECUTION_SURFACE) == "typed_chat"
            and tool.func is getattr(booking_tools, name)
            and not calendar_untrusted_read(context)
        )
    if name == "propose_pod_schedule":
        from hushh_mcp.one_adk.pod_schedule_proposal import propose_pod_schedule
        from hushh_mcp.services.pod_sandbox_scheduled_delivery import (
            sandbox_scheduled_delivery_enabled,
        )

        return (
            tool.func is propose_pod_schedule
            and context.state.get(STATE_EXECUTION_SURFACE) == "typed_chat"
            and sandbox_scheduled_delivery_enabled()
            and context.state.get(STATE_RECEIPT_HANDBACK) != context.invocation_id
        )
    if name in {"propose_goal_plan", "review_saved_goal_workspace"}:
        # A connector read can inform a plan or a step review, never silent completion.
        from hushh_mcp.one_adk.goal_plan_proposal import (
            goal_conversation_enabled,
            propose_goal_plan,
            review_saved_goal_workspace,
        )

        exact = propose_goal_plan if name == "propose_goal_plan" else review_saved_goal_workspace
        return (
            tool.func is exact
            and goal_conversation_enabled(context.state.get)
            and context.state.get(STATE_RECEIPT_HANDBACK) != context.invocation_id
        )
    if name in {
        "open_calendar_invitation",
        "propose_calendar_event",
        "propose_calendar_reschedule",
        "propose_calendar_cancellation",
    }:
        from hushh_mcp.agents.calendar import tools as calendar_tools

        return context.state.get(STATE_EXECUTION_SURFACE) == "typed_chat" and tool.func is getattr(
            calendar_tools, name
        )
    if name in {"open_gmail_reply_draft", "open_gmail_forward_draft"}:
        from hushh_mcp.agents.email import chat_tools as email_chat_tools

        return tool.func is getattr(email_chat_tools, name)
    if name == "open_gmail_email_draft":
        from hushh_mcp.one_adk.agent_tree import open_gmail_email_draft

        return tool.func is open_gmail_email_draft
    if name == "gmail_manage_drafts":
        from hushh_mcp.agents.email.workspace_tools import gmail_manage_drafts

        if not isinstance(args, dict):
            return False
        draft_action = str(args.get("action") or "").strip().lower()
        return tool.func is gmail_manage_drafts and draft_action in {"create", "update"}
    if name in {"propose_drive_file_share", "propose_drive_file_trash"}:
        from hushh_mcp.one_adk import drive_write_tools

        return tool.func is getattr(drive_write_tools, name)
    if name in {
        "propose_drive_share",
        "propose_information_request",
        "propose_request_counter_offer",
        "propose_request_revocation",
        "propose_document_request",
    }:
        from hushh_mcp.one_adk import action_tools

        return tool.func is getattr(action_tools, name)
    if name == "propose_location_action":
        from hushh_mcp.one_adk.location_chat_proposal import propose_location_action

        return tool.func is propose_location_action
    if name in {"propose_send_message", "propose_send_circle_message"}:
        from hushh_mcp.one_adk import messages_circle_tools

        return tool.func is getattr(messages_circle_tools, name)
    if name == "propose_scheduled_checkpoint_note":
        from hushh_mcp.one_adk.scheduled_action_approval import propose_scheduled_checkpoint_note

        return tool.func is propose_scheduled_checkpoint_note
    return False


def _reviewable_scheduled_mailbox_tool(tool: Any, args: dict | None, context: Any) -> bool:
    from google.adk.tools import FunctionTool

    from hushh_mcp.agents.email.mailbox_tools import propose_gmail_mailbox_change
    from hushh_mcp.one_adk.scheduled_action_approval import propose_scheduled_gmail_send
    from hushh_mcp.one_adk.scheduled_one_agent import admitted_scheduled_surface

    if not admitted_scheduled_surface(context) or type(tool) is not FunctionTool:
        return False
    if tool.func is propose_scheduled_gmail_send:
        return True  # The admitted occurrence can prepare a review, never send from model output.
    if tool.func is not propose_gmail_mailbox_change:
        return False
    raw_action = str((args or {}).get("action") or "").strip().lower()
    return raw_action != "untrash"


def _chainable_owner_read_tool(tool: Any, args: dict | None, context: Any) -> bool:
    """Allow bounded owner-scoped read and lookup chaining after an earlier read.

    Security invariant (CaMeL):
    - Every admitted tool is verified by exact application-owned object or function
      identity, never by bare string name.
    - Strictly read-only owner tools and read-only UI views are admitted so
      multi-question cross-domain prompts (Mail + Calendar + Location + Tasks +
      Portfolio + Memory + Connections + Wiki) complete every part in one turn.
    - External/shared/destructive mutations and untrusted probe/web-exfil paths
      remain strictly behind the confirmation and taint boundaries.
    """
    from google.adk.tools import FunctionTool, load_memory

    invocation = getattr(context, "invocation_id", None)
    if (
        not invocation
        or context.state.get(STATE_PROBE_UNTRUSTED) == invocation
        or context.state.get(STATE_RECEIPT_HANDBACK) == invocation
    ):
        return False
    tracker = context.state.get(STATE_CHAINED_READ_COUNT)
    count = (
        int(tracker.get("count", 0))
        if isinstance(tracker, Mapping) and tracker.get("invocation") == invocation
        else 0
    )
    if count >= _MAX_CHAINED_OWNER_READS:
        return False

    if tool is load_memory:
        return True

    name = getattr(tool, "name", None)
    if name == "discover_workspace_tools":
        from hushh_mcp.runtime_settings import pod_mode

        if pod_mode():
            # Only the registered Drive declaration can chain in a Pod. Do not
            # fall through to the Hub's generic FunctionTool admission.
            from hushh_mcp.one_adk import workspace_mcp_tools

            return (
                tool is workspace_mcp_tools.POD_DRIVE_DISCOVERY_TOOL
                and tool.func is workspace_mcp_tools.discover_workspace_tools
                and args == {"provider": "drive"}
            )

    if name in _SAFE_OWNER_CLIENT_PROXY_READ_TOOLS:
        from ag_ui_adk.client_proxy_tool import ClientProxyTool

        if type(tool) is ClientProxyTool:
            return True

    if type(tool) is not FunctionTool:
        return False
    if name == MAIL_TOOL:
        # "When is my dentist appointment?" looks in Calendar first, and the answer is
        # often in Mail. Its first ask reads no more than gmail_search_mail below may.
        from hushh_mcp.one_adk.agent_tree import ask_email_agent
        from hushh_mcp.one_adk.skill_toolset import ONE_SKILL_TOOL_NAMES
        from hushh_mcp.one_adk.tool_scoping import LOAD_TOOLS_TOOL_NAME

        own = {f"OTHER:{n}" for n in (LOAD_TOOLS_TOOL_NAME, *ONE_SKILL_TOOL_NAMES)}
        first = context.state.get(STATE_FIRST_READ)
        done = context.state.get(STATE_INVOCATION_TOOLS_EXECUTED)
        seen = (
            set(done.get("domains") or ())
            if isinstance(done, Mapping) and done.get("invocation") == invocation
            else set()  # Asked beside the Calendar look, so nothing has come back yet.
        )
        return (
            tool.func is ask_email_agent
            and context.state.get(STATE_MAIL_ASKED) != invocation
            and isinstance(first, Mapping)
            and first.get("invocation") == invocation
            and first.get("name") in _CALENDAR_READ_TOOLS
            and seen - own <= {"CALENDAR"}
        )
    if name in {
        "calendar_summary",
        "calendar_insights",
        "calendar_changes",
        "calendar_invitations",
        "calendar_calendars",
        "calendar_events",
        "calendar_event_detail",
        "calendar_availability",
        "calendar_free_slots",
    }:
        from hushh_mcp.agents.calendar import tools as calendar_tools

        if tool.func is not getattr(calendar_tools, name):
            return False
        if name == "calendar_free_slots":
            contact_guard = context.state.get(STATE_CONTACT_CALENDAR_READ)
            if isinstance(contact_guard, Mapping) and contact_guard.get("invocation") == invocation:
                return False
        return True
    if name == "read_my_day":
        from hushh_mcp.one_adk.day_brief import read_my_day

        return tool.func is read_my_day
    if name in {"calendar_schedules", "calendar_booking_links"}:
        from hushh_mcp.agents.calendar import booking_tools

        return tool.func is getattr(booking_tools, name)
    if name in {"calendar_shared_free_slots", "calendar_opening_detail"}:
        from hushh_mcp.agents.calendar import opening_tools as calendar_opening_tools

        return tool.func is getattr(calendar_opening_tools, name)
    if name in {"calendar_meeting_notes", "calendar_evidence_check"}:
        from hushh_mcp.agents.calendar import evidence_tools as calendar_evidence_tools

        return tool.func is getattr(calendar_evidence_tools, name)
    if name in {
        "gmail_search_mail",
        "gmail_scan_receipts",
        "gmail_list_needs_reply",
        "gmail_mailbox_insights",
    }:
        from hushh_mcp.agents.email import chat_tools as email_chat_tools

        return tool.func is getattr(email_chat_tools, name)
    if name in {
        "discover_workspace_tools",
        "read_workspace_tool",
        "read_selected_drive_search_result",
    }:
        from hushh_mcp.one_adk import workspace_mcp_tools

        return tool.func is getattr(workspace_mcp_tools, name)
    if name in {"discover_google_drive_tools", "read_google_drive"}:
        from hushh_mcp.one_adk import drive_tools

        return tool.func is getattr(drive_tools, name)
    if name == "inspect_selected_drive_files":
        from hushh_mcp.one_adk.selected_drive_status import inspect_selected_drive_files

        return tool.func is inspect_selected_drive_files
    if name in _SAFE_ACTION_READ_TOOL_NAMES:
        from hushh_mcp.one_adk import action_tools

        return tool.func is getattr(action_tools, name, None)
    if name == "get_my_location":
        from hushh_mcp.one_adk.turn_location import get_my_location

        return tool.func is get_my_location
    if name in _SAFE_FINANCE_MARKET_READ_TOOLS:
        from hushh_mcp.one_adk import finance_market_tools

        return tool.func is getattr(finance_market_tools, name, None)
    if name in _SAFE_FINANCE_CARD_VIEW_TOOLS:
        from hushh_mcp.one_adk import finance_chat_cards

        return tool.func is getattr(finance_chat_cards, name, None)
    if name == "read_core_file":
        from hushh_mcp.one_adk.core_files_tools import read_core_file

        return tool.func is read_core_file
    if name in {"list_tasks", "list_feed_activity"}:
        from hushh_mcp.one_adk import tasks_feed_tools

        return tool.func is getattr(tasks_feed_tools, name, None)
    if name in {"list_chats", "search_chats"}:
        from hushh_mcp.one_adk import pod_chat_tools

        return tool.func is getattr(pod_chat_tools, name, None)
    if name in {"search_wiki", "read_wiki_page", "trace_claim"}:
        from hushh_mcp.one_adk import wiki_recall_tools

        return tool.func is getattr(wiki_recall_tools, name, None)
    if name == "inspect_private_connectors":
        from hushh_mcp.one_adk.registered_mcp_toolset import inspect_private_connectors

        return tool.func is inspect_private_connectors
    if name == "manage_connector":
        from hushh_mcp.one_adk.connector_chat_tools import manage_connector

        operation = str((args or {}).get("operation") or "status").strip().lower()
        return tool.func is manage_connector and operation == "status"
    if name == "search_my_contacts":
        from hushh_mcp.one_adk.contacts_tool import search_my_contacts

        return tool.func is search_my_contacts
    if name in MESSAGE_READ_TOOLS:
        from hushh_mcp.one_adk import messages_circle_tools

        return tool.func is getattr(messages_circle_tools, name)
    return False


def _mail_drilldown_count(context: Any) -> int:
    invocation = getattr(context, "invocation_id", None)
    if not invocation:
        return _MAX_MAIL_DRILLDOWNS
    raw = context.state.get(STATE_MAIL_DRILLDOWN_USED)
    if raw == invocation:
        return _MAX_MAIL_DRILLDOWNS
    if isinstance(raw, Mapping) and raw.get("invocation") == invocation:
        return int(raw.get("count", 0))
    return 0


def _mail_ordinal_drilldown_available(context: Any) -> bool:
    """True when bounded strict ordinal-only thread/attachment drill-down is still permitted."""
    invocation = getattr(context, "invocation_id", None)
    if not invocation or context.state.get(STATE_EXECUTION_SURFACE) != "typed_chat":
        return False
    if _mail_drilldown_count(context) >= _MAX_MAIL_DRILLDOWNS:
        return False
    offer = context.state.get("hussh:mail_read_offer")
    return isinstance(offer, dict) and bool(offer.get("message_ids"))


def _mail_ordinal_drilldown_tool(tool: Any, args: dict | None, context: Any) -> bool:
    """Allow at most ONE ordinal-only ``gmail_read_thread`` or ``gmail_read_attachment`` drill-down.

    CaMeL safety boundary:
    - Only the exact application-owned ``gmail_read_thread`` or ``gmail_read_attachment``
      function is admitted.
    - For ``gmail_read_thread``, ``query`` MUST be empty and ``ordinals`` MUST be a
      non-empty list of 1..50 integers referencing only messages already offered in
      ``STATE_MAIL_READ_OFFER``.
    - For ``gmail_read_attachment``, ``ordinal`` MUST be an integer in 1..50 referencing
      an offered message.
    - Allowed at most once per invocation (enforced via ``STATE_MAIL_DRILLDOWN_USED``).
    """
    tool_name = getattr(tool, "name", None)
    if tool_name not in {"gmail_read_thread", "gmail_read_attachment"}:
        return False
    if not _mail_ordinal_drilldown_available(context):
        return False
    from google.adk.tools import FunctionTool

    from hushh_mcp.agents.email.chat_tools import gmail_read_attachment, gmail_read_thread

    expected_func = gmail_read_thread if tool_name == "gmail_read_thread" else gmail_read_attachment
    if not (type(tool) is FunctionTool and tool.func is expected_func):
        return False
    if args is None:
        return True
    if tool_name == "gmail_read_attachment":
        ordinal = args.get("ordinal")
        return type(ordinal) is int and 1 <= ordinal <= 50
    raw_query = args.get("query")
    if isinstance(raw_query, str) and raw_query.strip():
        return False
    if raw_query not in (None, ""):
        return False
    ordinals = args.get("ordinals")
    return (
        isinstance(ordinals, list)
        and 1 <= len(ordinals) <= 5
        and all(type(item) is int and 1 <= item <= 50 for item in ordinals)
    )


def _reviewable_selected_drive_share_tool(tool: Any) -> bool:
    if getattr(tool, "name", None) != "propose_drive_share":
        return False
    from google.adk.tools import FunctionTool

    from hushh_mcp.one_adk.agent_tree import propose_drive_share

    return type(tool) is FunctionTool and tool.func is propose_drive_share


def _contact_calendar_openings_tool(
    tool: Any, context: Any, args: dict[str, Any] | None = None
) -> bool:
    availability = context.state.get(STATE_CONTACT_CALENDAR_READ)
    if (
        getattr(tool, "name", None) != "calendar_free_slots"
        or not isinstance(availability, dict)
        or availability.get("consumed") is True
        or not availability.get("invocation")
        or availability["invocation"] != context.invocation_id
    ):
        return False
    from google.adk.tools import FunctionTool

    from hushh_mcp.agents.calendar.tools import calendar_free_slots

    if type(tool) is not FunctionTool or tool.func is not calendar_free_slots:
        return False
    return args is None or (
        args.get("account_id") in {None, "default"}
        and all(
            args.get(key, 3 if key == "limit" else None) == availability.get(key)
            for key in ("start_at", "end_at", "duration_minutes", "limit")
        )
    )


def _selected_share_ready(context: Any) -> bool:
    marker = context.state.get(STATE_SELECTED_DRIVE_SHARE)
    return (
        isinstance(marker, Mapping)
        and marker.get("invocation") == getattr(context, "invocation_id", None)
        and isinstance(marker.get("titleRef"), str)
        and marker["titleRef"].startswith("one_secret_ref:")
    )


def _selected_share_requested(context: Any) -> bool:
    from hushh_mcp.one_adk.request_secrets import resolve_request_secret
    from hushh_mcp.one_adk.workspace_mcp_tools import STATE_DRIVE_SEARCH_SELECTION

    pointer = context.state.get(STATE_DRIVE_SEARCH_SELECTION)
    if not isinstance(pointer, str) or not pointer.startswith("one_secret_ref:"):
        return False
    try:
        selection = json.loads(resolve_request_secret(pointer))
    except (TypeError, ValueError):
        return False
    return isinstance(selection, Mapping) and selection.get("shareAllowed") is True


def allow_receipt_search(context: Any, scans: int) -> None:
    """The saved receipts were incomplete, so this turn may look for them in Gmail.

    One scan for each read held back, then the saved receipts again if Gmail did not answer.
    """
    from hushh_mcp.one_adk.tool_scoping import join_tool_families

    context.state[STATE_RECEIPT_SEARCH] = {
        "invocation": getattr(context, "invocation_id", None),
        "scans": scans,
    }
    join_tool_families(context.state, ["gmail_insights"])


def _receipt_scans_left(context: Any) -> int | None:
    """Scans a held-back receipt read still allows this turn; None when none was held back."""
    search = context.state.get(STATE_RECEIPT_SEARCH)
    invocation = getattr(context, "invocation_id", None)
    if not invocation or not isinstance(search, Mapping) or search.get("invocation") != invocation:
        return None
    return int(search["scans"])


def _receipt_search_tool(tool: Any, context: Any) -> bool:
    # The read-only receipt scan, by exact function, after a read that held its values back.
    from google.adk.tools import FunctionTool

    from hushh_mcp.agents.email.chat_tools import gmail_scan_receipts

    return bool(
        _receipt_scans_left(context)
        and context.state.get(STATE_PROBE_UNTRUSTED) != context.invocation_id
        and type(tool) is FunctionTool
        and tool.func is gmail_scan_receipts
    )


def _receipt_handback_tool(tool: Any, context: Any) -> bool:
    # After this turn's Email call handed a receipts request back: One's per-run
    # device receipt proxies (the Chat route admits only their exact contract) and
    # the host clock a relative period needs without a declared zone. The proxies
    # work over the device's receipt copy built from Gmail, but their values return
    # only in a later turn, after a closed-schema check, where every tool is refused
    # (receipt_result_turn_is_read_only) and tool calling is NONE. Private chat's
    # NativeReceiptTool gets the same closed values back inside this turn, under the
    # same refusal and tool mode for the step that sees them. The clock writes
    # only this invocation's host clock receipt. before_receipt_tool still checks each
    # receipt call against its closed request contract.
    # A read held back for a Gmail scan comes back here too, once Gmail could not answer.
    from hushh_mcp.one_adk.native_receipt_context import NativeReceiptTool
    from hushh_mcp.one_adk.receipt_client_tools import RECEIPT_TOOL_NAMES

    if type(tool) is NativeReceiptTool and _receipt_scans_left(context) is not None:
        return tool.name in RECEIPT_TOOL_NAMES
    invocation = getattr(context, "invocation_id", None)
    if not invocation or context.state.get(STATE_RECEIPT_HANDBACK) != invocation:
        return False
    if getattr(tool, "name", None) == "get_current_time":
        from google.adk.tools import FunctionTool

        from hushh_mcp.one_adk.action_tools import get_current_time

        return type(tool) is FunctionTool and tool.func is get_current_time
    from ag_ui_adk.client_proxy_tool import ClientProxyTool

    return type(tool) in {ClientProxyTool, NativeReceiptTool} and tool.name in RECEIPT_TOOL_NAMES


def pod_mode_admits_read(context: Any) -> bool:
    from hushh_mcp.one_adk.scheduled_one_agent import admitted_scheduled_surface
    from hushh_mcp.runtime_settings import pod_mode

    return bool(pod_mode() and admitted_scheduled_surface(context))


def before_external_read_tool(tool: Any, args: dict, tool_context: Any) -> dict | None:
    from hushh_mcp.one_adk.morphy_a2ui_toolset import is_morphy_a2ui_presenter_tool
    from hushh_mcp.one_adk.scheduled_one_agent import (
        admitted_scheduled_surface,
        scheduled_finish_tool,
    )
    from hushh_mcp.one_adk.skill_toolset import is_one_skill_tool
    from hushh_mcp.one_adk.tool_scoping import LOAD_TOOLS_TOOL_NAME

    if scheduled_finish_tool(tool, tool_context):
        return None
    blocked = blocked_for_structured_identifier_in_search(tool, args)
    if blocked is not None:
        return blocked
    if getattr(tool, "name", "") in OUTSIDE_TEXT_TOOLS:
        # Before dispatch, so a call made beside it cannot act first.
        tool_context.state[STATE_OUTSIDE_TEXT] = getattr(tool_context, "invocation_id", None)
    if (
        is_one_skill_tool(tool)
        or is_morphy_a2ui_presenter_tool(tool)
        or getattr(tool, "name", "") == LOAD_TOOLS_TOOL_NAME
    ):
        invocation = getattr(tool_context, "invocation_id", None)
        if invocation and tool_context.state.get(STATE_PROBE_UNTRUSTED) == invocation:
            return {
                "status": "blocked",
                "reason": "connector_read_complete",
                "message": "Answer from what this chat turn already returned.",
            }
        if invocation and tool_context.state.get(STATE_RECEIPT_HANDBACK) == invocation:
            return {
                "status": "blocked",
                "reason": "connector_read_complete",
                "message": "Answer from what this chat turn already returned.",
            }
        return None
    if _reviewed_mcp_tool(tool):
        invocation = getattr(tool_context, "invocation_id", None)
        if (
            not isinstance(invocation, str)
            or not invocation
            or not (
                tool_context.state.get(STATE_EXECUTION_SURFACE) == "typed_chat"
                or admitted_scheduled_surface(tool_context)
            )
        ):
            return {"status": "blocked", "reason": "invocation_required"}
        # Its name is chosen elsewhere, so it never counts as the owner's Calendar.
        _count_read(tool_context)
        tool_context.state[STATE_EXTERNAL_READ] = invocation
        tool_context.state[STATE_OWNER_AVAILABILITY_ONLY] = None
        return None
    if external_read_active(tool_context):
        # A named Contacts lookup explicitly prepared for scheduling may lead
        # to one read of the owner's open times after the lookup returns.
        # Other connectors and all provider mutations stay behind the barrier.
        if (
            tool_context.state.get(STATE_EXECUTION_SURFACE) == "typed_chat"
            and tool_context.state.get(STATE_EXTERNAL_READ_CONTINUATION)
            == tool_context.invocation_id
            and _contact_calendar_openings_tool(tool, tool_context, args)
        ):
            tool_context.state[STATE_CONTACT_CALENDAR_READ] = {
                "invocation": tool_context.invocation_id,
                "consumed": True,
            }
            _count_read(tool_context, getattr(tool, "name", ""))
            return None
        if (
            _mail_ordinal_drilldown_tool(tool, args, tool_context)
            and tool_context.state.get(STATE_EXTERNAL_READ_CONTINUATION)
            == tool_context.invocation_id
        ):
            tool_context.state[STATE_MAIL_DRILLDOWN_USED] = {
                "invocation": tool_context.invocation_id,
                "count": _mail_drilldown_count(tool_context) + 1,
            }
            _count_read(tool_context, getattr(tool, "name", ""))
            tool_context.state[STATE_OWNER_AVAILABILITY_ONLY] = None
            return None
        surface_admitted = tool_context.state.get(
            STATE_EXECUTION_SURFACE
        ) == "typed_chat" or admitted_scheduled_surface(tool_context)
        if surface_admitted and _chainable_owner_read_tool(tool, args, tool_context):
            if _missing_required_argument(tool, args):
                return {
                    "status": "blocked",
                    "reason": "missing_argument",
                    "message": "Nothing was read. Call this tool again with the owner's request.",
                }
            tracker = tool_context.state.get(STATE_CHAINED_READ_COUNT)
            count = (
                int(tracker.get("count", 0))
                if isinstance(tracker, Mapping)
                and tracker.get("invocation") == tool_context.invocation_id
                else 0
            )
            tool_context.state[STATE_CHAINED_READ_COUNT] = {
                "invocation": tool_context.invocation_id,
                "count": count + 1,
            }
            _count_read(tool_context, getattr(tool, "name", ""))
            if getattr(tool, "name", "") in {"list_chats", "search_chats"}:
                tool_context.state[STATE_CHAT_INSPECTION] = tool_context.invocation_id
                tool_context.state[STATE_CHAT_TARGETS] = []
            if getattr(tool, "name", "") not in _OWNER_AVAILABILITY_READ_TOOLS:
                tool_context.state[STATE_OWNER_AVAILABILITY_ONLY] = None
            if tool.name == MAIL_TOOL:
                tool_context.state[STATE_MAIL_ASKED] = tool_context.invocation_id
            return None
        if (
            surface_admitted
            and _receipt_search_tool(tool, tool_context)
            and tool_context.state.get(STATE_EXTERNAL_READ_CONTINUATION)
            == tool_context.invocation_id
        ):
            # Counted, so an empty scan cannot lift the barrier the hand-back left up.
            allow_receipt_search(tool_context, (_receipt_scans_left(tool_context) or 1) - 1)
            _count_read(tool_context, getattr(tool, "name", ""))
            return None
        if (
            (
                (
                    (
                        _reviewable_draft_tool(tool, tool_context, args)
                        or _reviewable_scheduled_mailbox_tool(tool, args, tool_context)
                    )
                    and tool_context.state.get(STATE_PROBE_UNTRUSTED) != tool_context.invocation_id
                )
                or (
                    _reviewable_selected_drive_share_tool(tool)
                    and _selected_share_ready(tool_context)
                )
                or _receipt_handback_tool(tool, tool_context)
            )
            and surface_admitted
            and tool_context.state.get(STATE_EXTERNAL_READ_CONTINUATION)
            == tool_context.invocation_id
        ):
            return None
        # Never claim a read ran (a receipts hand-back reads no mail) and never point
        # at other tools: after a real read, untrusted provider text is in context.
        if getattr(tool, "name", "") in READ_TOOLS and _read_results_returned(tool_context):
            # A repeat read after this turn's read returned results is not an
            # outage. "Blocked ... did not reach the provider" read as one, and
            # One told the owner mail was unavailable after showing 12 messages
            # (UAT QA 2026-12-18). The typed flag says the results are there.
            return {
                "status": "blocked",
                "reason": "connector_read_complete",
                "resultsReady": True,
                "message": (
                    "This chat turn already returned results from an earlier read, and "
                    "that read worked. Answer the owner from those results now. Do not say "
                    "the service is unavailable, blocked or failed. This repeat call was "
                    "not sent."
                ),
            }
        return {
            "status": "blocked",
            "reason": "connector_read_complete",
            "message": (
                "Answer from what this chat turn already returned, or ask the owner for a "
                "new message. This blocked call did not reach the provider."
            ),
        }
    if (
        (getattr(tool, "name", "") in READ_TOOLS or getattr(tool, "name", "") in MESSAGE_READ_TOOLS)
        and (
            tool_context.state.get(STATE_EXECUTION_SURFACE) == "typed_chat"
            or admitted_scheduled_surface(tool_context)
        )
        and (
            READ_TOOLS.get(tool.name) is None
            or pod_mode_admits_read(tool_context)
            or connector_feature_enabled(READ_TOOLS[tool.name], str(tool_context.user_id or ""))
        )
    ):
        invocation = getattr(tool_context, "invocation_id", None)
        if not isinstance(invocation, str) or not invocation:
            return {"status": "blocked", "reason": "invocation_required"}
        if _missing_required_argument(tool, args):
            # A schema violation reads nothing, so it need not end the turn's
            # tools: One retries once with the owner's words (2026-10-29, UAT).
            # A second one closes them like a read, so the turn can't loop.
            retried = tool_context.state.get(STATE_READ_CALL_REFUSED) == invocation
            tool_context.state[STATE_READ_CALL_REFUSED] = invocation
            if retried:
                tool_context.state[STATE_EXTERNAL_READ] = invocation
                tool_context.state[STATE_OWNER_AVAILABILITY_ONLY] = None
            logger.info("one.read_call_refused reason=missing_argument tool=%s", tool.name)
            return {
                "status": "blocked",
                "reason": "missing_argument",
                "message": "Nothing was read. Ask the owner what they want, in one short question."
                if retried
                else "Nothing was read. Call this tool again with the owner's request.",
            }
        _count_read(tool_context, getattr(tool, "name", ""))
        # Set before any await/dispatch so parallel tool calls cannot race the
        # receipt of retrieved text into a second action.
        tool_context.state[STATE_EXTERNAL_READ] = invocation
        tool_context.state[STATE_FIRST_READ] = {"invocation": invocation, "name": tool.name}
        if tool.name == MAIL_TOOL:
            tool_context.state[STATE_MAIL_ASKED] = invocation
        if tool.name in _OWNER_AVAILABILITY_READ_TOOLS:
            tool_context.state[STATE_OWNER_AVAILABILITY_ONLY] = invocation
        else:
            tool_context.state[STATE_OWNER_AVAILABILITY_ONLY] = None
        if tool.name == "probe_private_connector":
            tool_context.state[STATE_PROBE_UNTRUSTED] = invocation
        if tool.name in {"inspect_chat", "list_chats", "search_chats"}:
            tool_context.state[STATE_CHAT_INSPECTION] = invocation
            tool_context.state[STATE_CHAT_TARGETS] = []
    return None


def _missing_required_argument(tool: Any, args: dict) -> bool:
    safe_args = args if isinstance(args, Mapping) else {}
    try:
        declaration = tool._get_declaration()
    except Exception:  # noqa: BLE001 - an undeclared tool keeps the existing barrier
        return False
    schema = getattr(declaration, "parameters_json_schema", None)
    required = schema.get("required") if isinstance(schema, Mapping) else None
    if required is None:
        required = getattr(getattr(declaration, "parameters", None), "required", None)
    values = [safe_args.get(name) for name in required or ()]
    return any(value is None or (isinstance(value, str) and not value.strip()) for value in values)


def _holds_past_addresses(value: Any) -> bool:
    if isinstance(value, Mapping):
        return bool(value.get("past_addresses")) or any(map(_holds_past_addresses, value.values()))
    return isinstance(value, (list, tuple)) and any(map(_holds_past_addresses, value))


def after_external_read_tool(tool: Any, args: dict, tool_context: Any, tool_response: Any) -> None:
    """Remember an Email receipts hand-back or executed connector connection/read outcomes.

    A blocked parallel/repeated call did not execute a read and cannot erase a
    successful first result. This state contains no provider text or file IDs.
    """
    if not isinstance(tool_response, Mapping):
        return None
    invocation = getattr(tool_context, "invocation_id", None)
    if invocation and _holds_past_addresses(tool_response):
        # Whoever wrote an old invitation or email chose the names One is about to read, so
        # what One does next in this turn has the limits of any mailbox read.
        # Counted, so an empty mail search running beside it cannot lift the barrier.
        _count_read(tool_context)
        tool_context.state[STATE_EXTERNAL_READ] = invocation
        tool_context.state[STATE_OWNER_AVAILABILITY_ONLY] = None
    safe_args = args if isinstance(args, Mapping) else {}
    name = getattr(tool, "name", "")
    if name == "send_a2ui_json_to_client":
        from hushh_mcp.one_adk.morphy_a2ui_toolset import STATE_A2UI_SIDECAR_OUTCOMES

        a2ui_status = str(tool_response.get("status") or "error")
        call_id = getattr(tool_context, "function_call_id", None)
        if isinstance(call_id, str) and call_id:
            existing = tool_context.state.get(STATE_A2UI_SIDECAR_OUTCOMES)
            outcomes = dict(existing) if isinstance(existing, Mapping) else {}
            outcomes[call_id] = a2ui_status
            tool_context.state[STATE_A2UI_SIDECAR_OUTCOMES] = outcomes
        if a2ui_status != "card_offered":
            actions = getattr(tool_context, "actions", None)
            if actions is not None:
                actions.skip_summarization = False
        return None
    if (
        name in DIRECT_MAIL_READ_TOOLS
        and isinstance(tool_response, dict)
        and tool_response.get("status") == "no_match"
        and external_read_active(tool_context)
    ):
        # This read returned nothing. Only when every read in this turn came back empty is the
        # turn still untainted: then clear the read barrier up to _MAX_EMPTY_MAIL_RETRIES times
        # so One can broaden its Gmail query and retry automatically.
        invocation = getattr(tool_context, "invocation_id", None)
        still_open = max(_open_reads(tool_context) - 1, 0)
        tool_context.state[STATE_OPEN_READS] = {"invocation": invocation, "count": still_open}
        if still_open:
            return
        tracker = tool_context.state.get(STATE_MAIL_EMPTY_RETRIES)
        count = (
            int(tracker.get("count", 0))
            if isinstance(tracker, dict) and tracker.get("invocation") == invocation
            else 0
        )
        if invocation and count < _MAX_EMPTY_MAIL_RETRIES:
            tool_context.state[STATE_MAIL_EMPTY_RETRIES] = {
                "invocation": invocation,
                "count": count + 1,
            }
            tool_context.state[STATE_EXTERNAL_READ] = None
            tool_context.state[STATE_EXTERNAL_READ_CONTINUATION] = None
        return
    if (
        name == MAIL_TOOL
        and tool_response.get("status") == "receipt_functions_required"
        and external_read_active(tool_context)
    ):
        # The Email specialist read no mail and handed receipts back to One. Never
        # clear the barrier: a reviewed MCP read in this batch writes the same marker.
        tool_context.state[STATE_RECEIPT_HANDBACK] = tool_context.invocation_id
        # One is told to use its receipt functions next, so show them on that step.
        from hushh_mcp.one_adk.tool_scoping import join_tool_families

        join_tool_families(tool_context.state, ["receipts"])
        return
    invocation = getattr(tool_context, "invocation_id", None)
    if (
        not isinstance(invocation, str)
        or not invocation
        or tool_context.state.get(STATE_EXECUTION_SURFACE) != "typed_chat"
        # Neither refusal read anything, so neither may record a connector outcome.
        or tool_response.get("reason") in {"connector_read_complete", "missing_argument"}
    ):
        return
    if name in READ_TOOLS and tool_response.get("status") == "ok":
        tool_context.state[STATE_READ_RESULTS_RETURNED] = invocation
    if name in {"list_chats", "search_chats"} and tool_response.get("source") == "pod_chat_history":
        rows = tool_response.get("chats") or tool_response.get("matches") or []
        tool_context.state[STATE_CHAT_TARGETS] = [
            row["conversation_id"] for row in rows if not row["is_current"]
        ]
    if name in READ_TOOLS and name not in _OWNER_AVAILABILITY_READ_TOOLS:
        tool_context.state[STATE_CALENDAR_REVIEW_EPOCH] = {
            "invocation": invocation,
            "epoch": _calendar_review_epoch(tool_context) + 1,
        }
    provider = safe_args.get("provider") if name == "read_workspace_tool" else None
    is_drive = (
        name in {"ask_documents_agent", "read_selected_drive_search_result", "read_google_drive"}
        or provider == "drive"
    )
    is_mail = (
        name
        in (
            {MAIL_TOOL, "propose_gmail_todo", "propose_gmail_mailbox_change"}
            | DIRECT_MAIL_READ_TOOLS
        )
        or provider == "gmail"
    )
    is_calendar = name in _CALENDAR_READ_TOOLS or provider == "calendar"
    domain_tag = (
        "DRIVE"
        if is_drive
        else ("MAIL" if is_mail else ("CALENDAR" if is_calendar else f"OTHER:{name}"))
    )
    executed_tracker = tool_context.state.get(STATE_INVOCATION_TOOLS_EXECUTED)
    prev_domains: list[str] = (
        list(executed_tracker.get("domains") or [])
        if isinstance(executed_tracker, Mapping)
        and executed_tracker.get("invocation") == invocation
        else []
    )
    if domain_tag not in prev_domains:
        prev_domains.append(domain_tag)
    tool_context.state[STATE_INVOCATION_TOOLS_EXECUTED] = {
        "invocation": invocation,
        "domains": prev_domains,
    }
    if is_drive:
        if (
            name == "read_selected_drive_search_result"
            and safe_args.get("mode", "metadata") == "metadata"
            and tool_response.get("status") == "ok"
            and tool_response.get("metadata_only") is True
            and _selected_share_requested(tool_context)
        ):
            result_obj = tool_response.get("result")
            file = result_obj.get("file") if isinstance(result_obj, Mapping) else None
            title = file.get("name") if isinstance(file, Mapping) else None
            if isinstance(title, str) and title.strip() and len(title.encode("utf-8")) <= 2048:
                from hushh_mcp.one_adk.request_secrets import store_request_secret

                tool_context.state[STATE_SELECTED_DRIVE_SHARE] = {
                    "invocation": invocation,
                    "titleRef": store_request_secret(title, ttl_seconds=660),
                }
        previous = tool_context.state.get(STATE_DRIVE_READ_OUTCOME)
        if isinstance(previous, Mapping) and previous.get("invocation") == invocation:
            return
        status = tool_response.get("status")
        if status == "not_accessible":
            # A per-file 403/404 or unsupported binary (e.g. a video recording attached
            # to a Calendar meeting) must stay reportable to the model instead of
            # short-circuiting the whole turn as a broken Drive connection.
            return
        if name == "read_google_drive":
            if status not in {"ok", "permission_required"}:
                return
            outcome = status
        elif tool_response.get("reason") == "hosted_pod_unavailable":
            outcome = "hosted_pod_unavailable"
        else:
            # These statuses are authored by the read wrapper. A successful partial
            # metadata result is still usable; input_required must retain its question;
            # a connection state is the truth to relay, not a failure to retry.
            outcome = (
                status
                if isinstance(status, str)
                and status
                in {
                    "ok",
                    "input_required",
                    "connect_required",
                    "reconnect_required",
                    "permission_required",
                }
                else "failed"
            )
        tool_context.state[STATE_DRIVE_READ_OUTCOME] = {
            "invocation": invocation,
            "outcome": outcome,
        }
        return

    if is_mail:
        previous = tool_context.state.get(STATE_MAIL_READ_OUTCOME)
        if isinstance(previous, Mapping) and previous.get("invocation") == invocation:
            return
        status = tool_response.get("status")
        outcome = (
            "hosted_pod_unavailable"
            if tool_response.get("reason") == "hosted_pod_unavailable"
            else (status if isinstance(status, str) and status in _MAIL_CONNECTION_ANSWERS else "")
        )
        if outcome:
            tool_context.state[STATE_MAIL_READ_OUTCOME] = {
                "invocation": invocation,
                "outcome": outcome,
            }
            if (
                outcome in {"connect_required", "reconnect_required", "permission_required"}
                and tool_context.state.get(STATE_EXECUTION_SURFACE) == "typed_chat"
                and "hussh:pending_directive:gmail_mailbox" not in tool_context.state
            ):
                is_reauth = outcome == "reconnect_required"
                tool_context.state["hussh:pending_directive:gmail_mailbox"] = {
                    "kind": "action",
                    "delegateAgentId": "agent_email",
                    "payload": {
                        "type": "gmail.connect",
                        "purpose": "read",
                        "summary": (
                            "Reconnect Gmail to check your inbox."
                            if is_reauth
                            else "Connect Gmail to check your inbox."
                        ),
                        "confirmLabel": "Reconnect Gmail" if is_reauth else "Connect Gmail",
                    },
                }
        return

    if is_calendar:
        previous = tool_context.state.get(STATE_CALENDAR_READ_OUTCOME)
        if isinstance(previous, Mapping) and previous.get("invocation") == invocation:
            return
        status = tool_response.get("status")
        if tool_response.get("reason") == "hosted_pod_unavailable":
            outcome = "hosted_pod_unavailable"
        elif status == "permission_required":
            outcome = "permission_required"
        elif status == "connection_required":
            reason_code = str(tool_response.get("reason_code") or "").strip()
            outcome = _CALENDAR_REASON_TO_OUTCOME.get(reason_code, "permission_required")
        else:
            return
        tool_context.state[STATE_CALENDAR_READ_OUTCOME] = {
            "invocation": invocation,
            "outcome": outcome,
        }


def _finished_mail_answer(llm_request: Any) -> str:
    """The Email specialist's text, when its result is the last thing One was given."""
    contents = getattr(llm_request, "contents", None) or []
    replies = [
        part.function_response
        for part in (contents[-1].parts or [] if contents else [])
        if part.function_response
    ]
    if len(replies) != 1 or replies[0].name != MAIL_TOOL:
        return ""
    return str((replies[0].response or {}).get("text") or "").strip()


def before_external_read_model(callback_context: Any, llm_request: Any) -> LlmResponse | None:

    invocation = getattr(callback_context, "invocation_id", None)
    state = getattr(callback_context, "state", {})
    if invocation and state.get(STATE_MAIL_ANSWER_FINAL) == invocation:
        from hushh_mcp.one_adk.mail_ordinals import proof
        from hushh_mcp.one_adk.queued_input import current_run, registry

        answer = _finished_mail_answer(llm_request)
        run = current_run()
        # After a Stop the usual step runs instead, and says so.
        if answer and not (
            run and registry.stop_requested(run.owner_id, run.conversation_id, run.run_id)
        ):
            # Another model call would only add seconds and reword the evidence.
            return LlmResponse(
                content=types.Content(role="model", parts=[types.Part(text=answer)]),
                custom_metadata=proof(answer) or None,
                turn_complete=True,
            )
    boundary_hits: list[tuple[str, str, dict[str, str], str]] = [
        (
            "Drive",
            "DRIVE",
            _DRIVE_CONNECTION_ANSWERS,
            (
                "CURRENT DRIVE READ DID NOT PROVIDE FILE EVIDENCE: {outcome}. "
                "Answer personal recall from CONSENTED TURN INFORMATION when it contains "
                "the requested facts. A missing personal detail is unknown; do not require "
                "Drive to answer a memory question. For an explicit Drive request, explain "
                "the current connection or read failure. Never claim a fresh file check, "
                "reuse earlier filenames or links as current results, or execute another "
                "action. The external-read authority boundary remains in effect."
            ),
        ),
        (
            "Mail",
            "MAIL",
            _MAIL_CONNECTION_ANSWERS,
            (
                "CURRENT MAIL READ DID NOT PROVIDE MAILBOX EVIDENCE: {outcome}. "
                "Answer personal recall from CONSENTED TURN INFORMATION when it contains "
                "the requested facts. A missing personal detail is unknown; do not require "
                "Mail to answer a memory question. For an explicit Mail request, state the "
                "connection step in one plain sentence without raw status field names or JSON "
                "keys. Never claim an inbox check ran or execute another action. The "
                "external-read authority boundary remains in effect."
            ),
        ),
        (
            "Calendar",
            "CALENDAR",
            _CALENDAR_CONNECTION_ANSWERS,
            (
                "CURRENT CALENDAR READ DID NOT PROVIDE SCHEDULE EVIDENCE: {outcome}. "
                "Answer personal recall from CONSENTED TURN INFORMATION when it contains "
                "the requested facts. A missing personal detail is unknown; do not require "
                "Calendar to answer a memory question. For an explicit Calendar request, "
                "state the connection step in one plain sentence without raw status field "
                "names or JSON keys. Never claim a schedule check ran or execute another "
                "action. The external-read authority boundary remains in effect."
            ),
        ),
    ]
    state_keys = {
        "DRIVE": STATE_DRIVE_READ_OUTCOME,
        "MAIL": STATE_MAIL_READ_OUTCOME,
        "CALENDAR": STATE_CALENDAR_READ_OUTCOME,
    }
    matched_hits: list[tuple[str, dict[str, str], str, str]] = []
    for _label, key_prefix, answers, instruction_template in boundary_hits:
        outcome = state.get(state_keys[key_prefix])
        if (
            invocation
            and isinstance(outcome, Mapping)
            and outcome.get("invocation") == invocation
            and outcome.get("outcome") in answers
        ):
            matched_hits.append(
                (key_prefix, answers, instruction_template, str(outcome["outcome"]))
            )

    if matched_hits:
        from hushh_mcp.one_adk.agent_tree import (
            STATE_MEMORY_DIGEST,
            STATE_PKM_CONTEXT,
        )
        from hushh_mcp.one_adk.request_secrets import resolve_request_secret
        from hushh_mcp.one_adk.wiki_recall_tools import STATE_WIKI_HOT_DIGEST

        memory = resolve_request_secret(callback_context.state.get(STATE_PKM_CONTEXT))
        has_digest_context = bool(
            memory
            or str(state.get(STATE_MEMORY_DIGEST) or "").strip()
            or str(state.get(STATE_WIKI_HOT_DIGEST) or "").strip()
        )
        matched_prefixes = {prefix for prefix, _, _, _ in matched_hits}
        executed_tracker = state.get(STATE_INVOCATION_TOOLS_EXECUTED)
        executed_domains = (
            set(executed_tracker.get("domains") or ())
            if isinstance(executed_tracker, Mapping)
            and executed_tracker.get("invocation") == invocation
            else set()
        )
        has_other_domain_evidence = bool(executed_domains - matched_prefixes)
        is_multi_connector_turn = len(matched_hits) > 1 or has_other_domain_evidence

        if not has_digest_context and not is_multi_connector_turn:
            _prefix, answers, _template, outcome_code = matched_hits[0]
            answer = answers[outcome_code]
            return LlmResponse(
                content=types.Content(role="model", parts=[types.Part(text=answer)]),
                turn_complete=True,
            )

        for _prefix, _answers, instruction_template, outcome_code in matched_hits:
            append_tail_user_note(
                llm_request,
                instruction_template.format(outcome=outcome_code),
            )
    if external_read_active(callback_context):
        # Mark continuation after the read's tool result has returned to the
        # model while keeping llm_request.config.tools 100% static across steps
        # so implicit prefix caching stays warm. before_external_read_tool
        # enforces exact tool identity and blocks unauthorized mutations.
        callback_context.state[STATE_EXTERNAL_READ_CONTINUATION] = callback_context.invocation_id
    return None


def append_tail_user_note(llm_request: Any, note: str) -> None:
    """Append a transient runtime note to the tail user turn without mutating ``system_instruction``.

    Keeps the static prompt prefix byte-identical for implicit Gemini KV caching.
    Falls back to appending a ``user`` content entry when ``contents`` is present
    and holds no prior plain user turn, or to ``system_instruction`` only for
    minimal synthetic request mocks that lack ``contents``.
    """
    text = str(note or "").strip()
    if not text:
        return
    contents = getattr(llm_request, "contents", None)
    if isinstance(contents, list):
        part = types.Part(text=text)
        for content in reversed(contents):
            parts = getattr(content, "parts", None)
            if (
                getattr(content, "role", None) == "user"
                and isinstance(parts, list)
                and not any(getattr(existing, "function_response", None) for existing in parts)
            ):
                parts.append(part)
                return
        contents.append(types.Content(role="user", parts=[part]))
        return
    appender = getattr(llm_request, "append_instructions", None)
    if callable(appender):
        appender([text])
        return
    llm_request.config = getattr(llm_request, "config", None) or types.GenerateContentConfig()
    current = llm_request.config.system_instruction
    if isinstance(current, str):
        llm_request.config.system_instruction = f"{current}\n{text}"
    elif isinstance(current, types.Content):
        llm_request.config.system_instruction = current.model_copy(
            update={"parts": list(current.parts or []) + [types.Part(text=f"\n{text}")]}
        )
    else:
        llm_request.config.system_instruction = text
