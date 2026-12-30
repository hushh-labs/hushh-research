"""State-based tool surface for root One: a small core plus families that join on use.

Root One declares about 150 tools. Sending every declaration on every model
call costs roughly 34k prompt tokens before the person has typed a word. This
module keeps a small CORE set on every call and adds a FAMILY of tools (one
per connector or product area) only once session state shows the family is in
use. A family joins when, and only when:

1. a tool of that family was called earlier in this conversation;
2. the model called ``load_tools`` naming the family (same turn: the next
   model step already declares it); or
3. the person just finished connecting that connector in Chat (the typed
   ``connectorContinuation`` provider marker); or
4. One opened the matching domain skill, or one of its reference files (read families).

Large connectors are split into read, write and management families, so using
a read tool never declares the write tools.

Connection still gates connector families upstream: a Workspace toolset with
no connected account emits no declarations whatever this module decides. While
a gated connector is connected, its front-door entry tools (the tools the
root kernel routes that connector to) stay declared with the core set.
Nothing here reads the person's words. There are no keyword lists: the model
chooses families through ``load_tools`` and session state records the choice.

Within a conversation the declared list only grows. The active families are
stored in session state in the order they joined, and declarations are
emitted as the sorted core first, then each family's sorted tools in join
order. Adding a family therefore appends to the end of the list, so the cached
prompt prefix changes at most once per family per conversation (and once per
connection change, for front doors).

Only declarations are scoped. ``llm_request.tools_dict`` keeps every tool, so
a call to a tool that is not declared yet still reaches the same tool code and
its consent, owner and confirm-before-write checks, which all live in tool
execution and ``before_tool`` callbacks, never in declaration visibility.
"""

from __future__ import annotations

import functools
from collections.abc import Iterable, Mapping
from typing import Any

from google.genai import types as genai_types

LOAD_TOOLS_TOOL_NAME = "load_tools"
# Conversation-scoped (persisted with the session, never ``temp:``) so a later
# turn, a compacted history or a reload never shrinks the declared list.
STATE_ACTIVE_TOOL_FAMILIES = "hussh:one_tool_families"
_STATE_CONNECTOR_CONTINUATION = "temp:hussh:connector_continuation"

# Always declared. Each line names why the tool cannot wait for a family load.
CORE_TOOLS: frozenset[str] = frozenset(
    {
        # Progressive disclosure: skills and tool families.
        "list_skills",
        "load_skill",
        "load_skill_resource",
        LOAD_TOOLS_TOOL_NAME,
        # Navigation and governed app actions (screens, wallet list, consent actions).
        "run_app_action",
        "list_app_actions",
        "open_screen",
        "propose_app_action",
        # Turn essentials: clock, public web, Chat rendering and reply chrome.
        "get_current_time",
        "google_search",
        "send_a2ui_json_to_client",
        "suggest_follow_ups",
        "offer_file_download",
        "react_to_message",
        # The person's own memory and account: read and remember.
        "read_my_pkm_domain_summary",
        "add_to_pkm",
        "read_my_profile_status",
        "read_account_context",
        "ask_memory_agent",
        "search_wiki",
        "read_wiki_page",
        "files",
        # Vault logins: the secure save and send cards, so One never asks for a
        # password in Chat and never says to go to Vault instead.
        "show_save_login_card",
        "show_share_login_card",
        # Consent status: what is waiting, who holds what, what can be asked.
        "list_pending_information_requests",
        "list_active_grants",
        "list_my_outgoing_information_requests",
        "list_information_shared_with_me",
        "discover_person_information",
        "list_my_connections",
        "ask_consent_agent",
        # Connector lifecycle: status and connect cards for every connector.
        "manage_connector",
        "inspect_private_connectors",
        # Domain specialists: one cheap entry point per connector area.
        "finance",
        "ask_email_agent",
        "ask_documents_agent",
        "ask_location_agent",
        "ask_connected_systems_agent",
    }
)

# family id -> (one-line summary for ``load_tools``, declared tool names).
# Large connectors are split into read, write and management families: using a
# read tool never declares the write tools.
TOOL_FAMILIES: dict[str, tuple[str, frozenset[str]]] = {
    "gmail_read": (
        "search mail, read threads and attachments, mail needing a reply",
        frozenset(
            {
                "gmail_search_mail",
                "gmail_read_thread",
                "gmail_read_attachment",
                "gmail_list_needs_reply",
            }
        ),
    ),
    "gmail_insights": (
        "exact unread count, mailbox statistics, scan mail for receipts and invoices",
        frozenset(
            {
                "gmail_mailbox_insights",
                "gmail_scan_receipts",
            }
        ),
    ),
    "gmail_write": (
        "new email draft (open_gmail_email_draft), reply, forward, draft list, to-dos from mail",
        frozenset(
            {
                "open_gmail_email_draft",
                "open_gmail_reply_draft",
                "open_gmail_forward_draft",
                "open_gmail_information_request_reply",
                "gmail_manage_drafts",
                "propose_gmail_todo",
            }
        ),
    ),
    "gmail_manage": (
        "labels, archive, mark read, filters and mailbox settings",
        frozenset(
            {
                "propose_gmail_mailbox_change",
                "gmail_manage_labels",
                "gmail_manage_settings",
            }
        ),
    ),
    "calendar_read": (
        "events, free slots, availability, summary, invitations, event detail",
        frozenset(
            {
                "calendar_events",
                "calendar_free_slots",
                "calendar_summary",
                "calendar_availability",
                "calendar_invitations",
                "calendar_event_detail",
                "calendar_calendars",
            }
        ),
    ),
    "my_day": ("calendar, mail and tasks in one look", frozenset({"read_my_day"})),
    "calendar_insights": (
        "changes, patterns, meeting notes, shared free time, evidence",
        frozenset(
            {
                "calendar_changes",
                "calendar_insights",
                "calendar_meeting_notes",
                "calendar_evidence_check",
                "calendar_shared_free_slots",
                "calendar_opening_detail",
            }
        ),
    ),
    "calendar_write": (
        "create, move or cancel events, answer invitations",
        frozenset(
            {
                "propose_calendar_event",
                "propose_calendar_reschedule",
                "propose_calendar_cancellation",
                "confirm_prepared_calendar_proposal",
                "open_calendar_invitation",
            }
        ),
    ),
    "calendar_booking": (
        "booking links and recurring schedules, read or change",
        frozenset(
            {
                "propose_calendar_booking_link",
                "propose_calendar_schedule",
                "calendar_booking_links",
                "calendar_schedules",
            }
        ),
    ),
    "drive_read": (
        "find, list and read files",
        frozenset(
            {
                "discover_workspace_tools",
                "read_workspace_tool",
                "discover_google_drive_tools",
                "read_google_drive",
                "inspect_selected_drive_files",
                "read_selected_drive_search_result",
            }
        ),
    ),
    "drive_write": (
        "create, copy, move, comment, share or trash files",
        frozenset(
            {
                "create_drive_file",
                "copy_drive_file",
                "move_drive_file",
                "comment_on_drive_file",
                "propose_drive_file_share",
                "propose_drive_file_trash",
                "propose_drive_share",
                "propose_drive_bulk_share",
            }
        ),
    ),
    "contacts": (
        "search the person's contacts",
        frozenset(
            {
                "search_my_contacts",
            }
        ),
    ),
    "location": (
        "where I am, circles, who sees me, requests, history, share or stop",
        frozenset(
            {
                "get_my_location",
                "propose_location_action",
                "list_my_location_circles",
                "get_location_circle_members",
                "list_my_location_shares",
                "list_location_shared_with_me",
                "list_pending_location_requests",
                "list_my_outgoing_location_requests",
                "list_eligible_location_recipients",
                "get_location_sharing_history",
                "get_location_checkin_history",
                "get_last_sos_summary",
                "list_my_public_location_links",
                "get_location_setup_status",
                "get_my_location_live_summary",
            }
        ),
    ),
    "identity": (
        "KYC status and retry guidance",
        frozenset({"read_identity_verification"}),
    ),
    "sharing": (
        "ask someone for information or a document, counter, revoke, pricing, earnings, connection requests",
        frozenset(
            {
                "propose_information_request",
                "propose_document_request",
                "propose_request_counter_offer",
                "propose_request_revocation",
                "list_pending_connection_requests",
                "get_my_request_pricing",
                "propose_request_pricing_update",
                "get_my_earnings_summary",
                "list_my_payout_history",
            }
        ),
    ),
    "finance_markets": (
        "quotes, movers, ticker news, earnings, stock verdicts and debate",
        frozenset(
            {
                "show_stock_preview",
                "show_market_gainers",
                "get_market_quotes",
                "get_market_movers",
                "get_ticker_news",
                "get_cached_stock_verdict",
                "get_stock_verdict",
                "run_stock_debate",
                "get_earnings_summary",
            }
        ),
    ),
    "finance_portfolio": (
        "holdings snapshot and context, import, optimizer, portfolio goals",
        frozenset(
            {
                "show_portfolio_card",
                "show_portfolio_upload",
                "read_portfolio_snapshot",
                "read_portfolio_context",
                "import_portfolio_artifact",
                "run_portfolio_optimizer",
                "start_app_goal",
                "continue_app_goal",
            }
        ),
    ),
    "finance_advisors": (
        "find verified advisors, fees, review brief, enquiry or booking",
        frozenset(
            {
                "get_advisor_setup_status",
                "search_verified_advisors",
                "prepare_advisor_review_brief",
                "propose_advisor_enquiry_or_booking",
                "read_advisor_brochure_fees",
            }
        ),
    ),
    "wallet": (
        "saved cards, Plaid balances, cash flow",
        frozenset(
            {
                "propose_wallet_card_action",
                "sync_plaid_connector",
                "read_plaid_mirror",
                "read_plaid_financial_posture",
            }
        ),
    ),
    "receipts": (
        "purchases, spending totals, top spend, frequent products",
        frozenset(
            {
                "list_recent_receipts",
                "receipt_spending",
                "highest_receipt_spend",
                "most_frequently_purchased_products",
            }
        ),
    ),
    "personal_ledger": (
        "savings totals, recurring bill rules, payment prep, and order preferences",
        frozenset(
            {
                "record_savings_entry",
                "get_savings_ledger",
                "upsert_bill_rule",
                "list_bill_rules",
                "record_order_preference",
                "lookup_order_preferences",
                "prepare_bill_payment",
            }
        ),
    ),
    "messages": (
        "read and send messages to connections and circles",
        frozenset(
            {
                "list_recent_messages",
                "read_message_thread",
                "list_circle_messages",
                "list_circle_members",
                "propose_send_message",
                "propose_send_circle_message",
            }
        ),
    ),
    "chats": (
        "list, search, inspect, rename, switch, start, clear or delete chats",
        frozenset(
            {
                "list_chats",
                "search_chats",
                "inspect_chat",
                "propose_chat_task",
                "rename_chat",
                "switch_chat",
                "start_new_chat",
                "propose_clear_or_delete_chat",
            }
        ),
    ),
    "tasks": (
        "list, add, move, complete, remove tasks and reminders; feed activity",
        frozenset(
            {
                "list_tasks",
                "create_task",
                "complete_task",
                "reschedule_task",
                "propose_remove_task",
                "list_feed_activity",
                "dismiss_feed_item",
            }
        ),
    ),
    "planning_goals": (
        "goal plans, saved goal workspace, onboarding goals",
        frozenset(
            {
                "propose_goal_plan",
                "review_saved_goal_workspace",
                "resolve_onboarding_goal",
                "report_no_app_action",
            }
        ),
    ),
    "planning_schedules": (
        "recurring agent schedules and scheduled file organizing",
        frozenset(
            {
                "propose_pod_schedule",
                "review_pod_schedule_control",
                "propose_file_schedule",
            }
        ),
    ),
    "settings": (
        "theme, accent, agent name, model, style, notifications, core files",
        frozenset(
            {
                "set_theme",
                "set_accent_color",
                "set_agent_name",
                "set_reasoning_trace",
                "set_queue_while_replying",
                "check_or_enable_notifications",
                "list_available_models",
                "set_preferred_model",
                "propose_style_settings",
                "read_core_file",
                "propose_core_file_edit",
            }
        ),
    ),
    "memory": (
        "trace where a remembered claim came from, tidy saved memory",
        frozenset(
            {
                "trace_claim",
                "optimize_personal_memory",
            }
        ),
    ),
    "apps": (
        "the person's own custom connectors (MCP) and their tools",
        frozenset(
            {
                "probe_private_connector",
            }
        ),
    ),
    "computer": (
        "public product lookups, browser tasks and terminal sessions on the person's agent",
        frozenset(
            {
                "search_product_offers",
                "start_browser_task",
                "wait_for_browser_task",
                "terminal_start",
                "terminal_poll",
                "terminal_write",
                "terminal_stop",
            }
        ),
    ),
}

# Generated tool names (owner-added connectors) carry a fixed machine prefix
# from their toolset, never words from the person.
_GENERATED_NAME_FAMILIES: tuple[tuple[str, str], ...] = (
    ("mcp_", "apps"),
    ("connector_unavailable_", "apps"),
)

# Connector provider -> its families, in the order a first use needs them. The
# first is what a just-connected connector's continuation joins (a read).
CONNECTOR_FAMILIES: dict[str, tuple[str, ...]] = {
    "gmail": ("gmail_read", "gmail_write", "gmail_insights", "gmail_manage"),
    "calendar": ("calendar_read", "calendar_write", "calendar_insights", "calendar_booking"),
    "drive": ("drive_read", "drive_write"),
    "contacts": ("contacts",),
    "location": ("location",),
    "plaid": ("wallet",),
    "stripe": ("apps",),
    "custom": ("apps",),
    "browser": ("computer",),
}
# Typed connector continuation provider -> family (connector_continuation.py).
CONNECTOR_PROVIDER_FAMILIES: dict[str, str] = {
    provider: families[0] for provider, families in CONNECTOR_FAMILIES.items()
}

# Domain skill -> the read families its playbook drives. Loading the playbook
# with ``load_skill`` is One's own decision about the area, so those tools join on
# the next step, like ADK's ``adk_additional_tools`` (hushh_mcp/agents/one/skills/).
# Write families join only by use or ``load_tools``.
SKILL_TOOL_FAMILIES: dict[str, tuple[str, ...]] = {
    "app-control": ("tasks", "settings"),
    "bills-savings-and-orders": ("personal_ledger", "receipts"),
    "browser-and-blind-broker": ("computer",),
    "calendar-scheduling": ("calendar_read",),
    "chat-management": ("chats", "messages"),
    "consent-and-connections": ("sharing", "messages"),
    "contacts-and-people": ("contacts",),
    "custom-mcp-connectors": ("apps",),
    "drive-and-files": ("drive_read",),
    # Finance & Wallet families load together when the playbook is opened so advisor and Plaid tools stay ready.
    "finance-and-wallet": (
        "finance_portfolio",
        "finance_markets",
        "finance_advisors",
        "wallet",
        "receipts",
    ),
    "gmail-correspondence": ("gmail_read",),
    "goals-and-schedules": ("planning_goals", "planning_schedules"),
    "how-to-help": ("my_day",),
    "identity-verification": ("identity",),
    "location-and-safety": ("location",),
    "vault-memory-and-secrets": ("memory", "settings"),
}
# Opening a skill or one of its reference files declares that skill's tools.
_LOAD_SKILL_TOOL_NAMES = frozenset({"load_skill", "load_skill_resource"})

_FAMILY_BY_TOOL: dict[str, str] = {
    name: family_id for family_id, (_summary, names) in TOOL_FAMILIES.items() for name in names
}

LEGACY_FINANCE_CARD_TOOLS: frozenset[str] = frozenset(
    {
        "show_portfolio_card",
        "show_portfolio_upload",
        "show_market_gainers",
        "show_stock_preview",
    }
)
# Suppressed under STATE_NATIVE_VISUAL_CHAT so Root One relies on deterministic
# Morphy-One A2UI auto-projection instead of duplicate legacy show_* cards.
_STATE_NATIVE_VISUAL_CHAT = "temp:one_native_visual_chat"


def tool_family(name: str) -> str | None:
    """Family of a declared tool; ``None`` means core (always declared)."""
    family = _FAMILY_BY_TOOL.get(name)
    if family is not None:
        return family
    for prefix, generated_family in _GENERATED_NAME_FAMILIES:
        if name.startswith(prefix):
            return generated_family
    # Unregistered static names stay visible rather than unreachable; the
    # roster classification test keeps this set empty for shipped tools.
    return None


def _clean_families(raw: Any) -> list[str]:
    if not isinstance(raw, (list, tuple)):
        return []
    cleaned = (str(item or "").strip().lower() for item in raw)
    return list(dict.fromkeys(item for item in cleaned if item in TOOL_FAMILIES))


def _history_families(contents: Iterable[Any]) -> list[str]:
    """Families of tools already called in this conversation, in first-use order."""
    used: list[str] = []
    for content in contents:
        for part in getattr(content, "parts", None) or []:
            call = getattr(part, "function_call", None)
            response = getattr(part, "function_response", None)
            call_name = getattr(call, "name", None) if call is not None else None
            args = getattr(call, "args", None) if call is not None else None
            if call_name == LOAD_TOOLS_TOOL_NAME:
                if isinstance(args, Mapping):
                    used.extend(_clean_families(args.get("families")))
                continue
            if call_name in _LOAD_SKILL_TOOL_NAMES:
                if isinstance(args, Mapping):
                    skill = str(args.get("skill_name") or "").strip()
                    used.extend(SKILL_TOOL_FAMILIES.get(skill, ()))
                continue
            for name in (call_name, getattr(response, "name", None) if response else None):
                family = tool_family(name) if isinstance(name, str) else None
                if family is not None:
                    used.append(family)
    return list(dict.fromkeys(used))


def _continuation_family(state: Any) -> list[str]:
    families: list[str] = []
    marker = state.get(_STATE_CONNECTOR_CONTINUATION) if state is not None else None
    if isinstance(marker, Mapping):
        provider = str(marker.get("provider") or "").strip().lower()
        family = CONNECTOR_PROVIDER_FAMILIES.get(provider)
        if family:
            families.append(family)
    prepared_mail = state.get("hussh:mail_prepared_draft_proposals") if state is not None else None
    if isinstance(prepared_mail, Mapping) and prepared_mail:
        families.append("gmail_write")
    return families


def active_tool_families(state: Any, contents: Iterable[Any] = ()) -> list[str]:
    """Grow-only, join-ordered family list from session state and call history."""
    stored = _clean_families(state.get(STATE_ACTIVE_TOOL_FAMILIES) if state is not None else None)
    joined = [*stored, *_history_families(contents), *_continuation_family(state)]
    return list(dict.fromkeys(joined))


def _record_families(state: Any, families: list[str]) -> None:
    if state is None or not hasattr(state, "__setitem__"):
        return
    if _clean_families(state.get(STATE_ACTIVE_TOOL_FAMILIES)) != families:
        state[STATE_ACTIVE_TOOL_FAMILIES] = list(families)


def join_tool_families(state: Any, families: Iterable[str]) -> None:
    """Declare these families from the next model step, as if One had loaded them."""
    added = _clean_families(list(families))
    _record_families(state, list(dict.fromkeys([*active_tool_families(state), *added])))


def identity_read_available(*, typed_chat: bool) -> bool:
    from hushh_mcp.runtime_settings import pod_mode
    from hushh_mcp.services.pod_owner_cloud import private_pod_runtime

    return typed_chat and pod_mode() and private_pod_runtime()


def blocked_tool_families(*, typed_chat: bool = False) -> frozenset[str]:
    blocked = _blocked_connector_families()
    if not identity_read_available(typed_chat=typed_chat):
        blocked = blocked | {"identity"}
    return blocked


def _blocked_connector_families() -> frozenset[str]:
    """Families this deployment's policy refuses, so One is never told it has them.

    Google Contacts runs only in the owner's own cloud. A connector that is merely
    not connected yet is still offered: the owner can connect it here.
    """
    from hushh_mcp.runtime_settings import pod_mode
    from hushh_mcp.services.pod_owner_cloud import owner_cloud_agent

    return frozenset() if not pod_mode() or owner_cloud_agent() else frozenset({"contacts"})


def _planning_guide(state: Any, loaded: list[str]) -> dict[str, str]:
    """Goal tools arrive with their guide, so planning never starts without its rules."""
    from hushh_mcp.one_adk.goal_plan_proposal import goal_conversation_enabled
    from hushh_mcp.one_adk.skill_toolset import load_goal_planning_playbook

    if (
        "planning_goals" not in loaded
        or not callable(getattr(state, "get", None))
        or not goal_conversation_enabled(state.get)
    ):
        return {}
    return {"planning_guide": load_goal_planning_playbook()}


def load_tools(families: list[str], tool_context: Any = None) -> dict[str, Any]:
    """Placeholder docstring; replaced below from TOOL_FAMILIES (one source)."""
    from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE

    state = getattr(tool_context, "state", None)
    requested = [str(item or "").strip().lower() for item in families or []]
    blocked = blocked_tool_families(
        typed_chat=state is not None and state.get(STATE_EXECUTION_SURFACE) == "typed_chat"
    )
    unavailable = [item for item in _clean_families(requested) if item in blocked]
    loaded = [item for item in _clean_families(requested) if item not in blocked]
    unknown = [item for item in dict.fromkeys(requested) if item and item not in TOOL_FAMILIES]
    join_tool_families(state, loaded)
    tools = {family: sorted(TOOL_FAMILIES[family][1]) for family in loaded}
    return {
        "status": "ok" if loaded else "unavailable_here" if unavailable else "unknown_family",
        "loaded": loaded,
        "unknown": unknown,
        **({"unavailable_here": unavailable} if unavailable else {}),
        **_planning_guide(state, loaded),
        "available": sorted(set(TOOL_FAMILIES) - blocked),
        "tools": tools,
        "note": (
            "Loaded tools are available on your next step in this turn. A connector "
            "family shows no tools until that connector is connected; check it with "
            "manage_connector."
        ),
    }


def _load_tools_doc(blocked: frozenset[str] = frozenset()) -> str:
    return (
        "Load a family of tools before using it: call this first whenever the request needs "
        "a family below, then call the loaded tool in the same turn (load_skill loads its "
        "domain's families too). Loading shows and changes nothing and lasts for the whole "
        "conversation. Families:\n"
        + "\n".join(
            f"- {family}: {summary}"
            for family, (summary, _) in TOOL_FAMILIES.items()
            if family not in blocked
        )
        + '\n\nArgs:\n  families: Family ids to load, for example ["calendar_read"].'
    )


load_tools.__doc__ = _load_tools_doc()


def build_load_tools(*, typed_chat: bool = False) -> Any:
    """``load_tools`` whose catalog lists only what this deployment allows."""
    blocked = blocked_tool_families(typed_chat=typed_chat)
    if not blocked:
        return load_tools

    @functools.wraps(load_tools)
    def scoped(families: list[str], tool_context: Any = None) -> dict[str, Any]:
        return load_tools(families, tool_context)

    scoped.__doc__ = _load_tools_doc(blocked)
    return scoped


def _ordered_scoped_declarations(
    declarations: list[Any], families: list[str], front_doors: frozenset[str] = frozenset()
) -> tuple[list[Any], set[str]]:
    """Core and front doors sorted by name, then each active family's tools, in join order."""
    family_rank = {family: index for index, family in enumerate(families)}
    kept: list[tuple[int, str, Any]] = []
    removed: set[str] = set()
    for declaration in declarations:
        name = str(getattr(declaration, "name", "") or "")
        family = tool_family(name)
        if family is None or name in front_doors:
            kept.append((-1, name, declaration))
        elif family in family_rank:
            kept.append((family_rank[family], name, declaration))
        else:
            removed.add(name)
    kept.sort(key=lambda item: (item[0], item[1]))
    return [item[2] for item in kept], removed


# Connectors whose toolsets declare tools only while connected, so a declared
# tool is the connection state (workspace_toolsets.py gates them upstream).
CONNECTION_GATED_PROVIDERS: tuple[str, ...] = ("gmail", "calendar", "drive", "contacts")

# Front doors: while a gated connector is connected, the entry tools the root
# kernel routes that connector's requests to stay declared with the core set.
# Their families still join only by use or load_tools. Calendar has three, because
# asking what is on it, when people are free and to meet someone are all first
# requests, and a door that needs loading costs the owner one whole model step before it can open.
CONNECTOR_FRONT_DOORS: dict[str, tuple[str, ...]] = {
    "gmail": ("open_gmail_email_draft",),
    "calendar": (
        "calendar_events",
        "calendar_free_slots",
        "propose_calendar_event",
    ),
    "drive": ("discover_workspace_tools",),
    "contacts": ("search_my_contacts",),
}


# A private calendar can require an immediate request for the guest's free times.
# The cross-provider day brief belongs to One's how-to-help skill instead.
CONNECTOR_COMPANIONS: dict[str, tuple[str, ...]] = {
    "calendar": ("propose_information_request",),
}


def connected_connector_families(declarations: Iterable[Any]) -> dict[str, tuple[str, ...]]:
    """Connected gated connectors -> their families, read from this turn's declarations."""
    present = {tool_family(str(getattr(item, "name", "") or "")) for item in declarations}
    return {
        provider: CONNECTOR_FAMILIES[provider]
        for provider in CONNECTION_GATED_PROVIDERS
        if present.intersection(CONNECTOR_FAMILIES[provider])
    }


def _lean_schema(node: Any) -> Any:
    """One JSON Schema node without what its tool's signature generated and says nothing.

    ``"title": "Start At"`` repeats the argument's name, and "or null, null by default"
    repeats that it is optional, which leaving it out of ``required`` already says.
    """
    if not isinstance(node, dict):
        return node
    lean: dict[str, Any] = {}
    for key, value in node.items():
        if key == "title" and isinstance(value, str):
            continue
        if key in {"properties", "$defs"} and isinstance(value, dict):
            # Here the keys are names: an argument may itself be called "title".
            lean[key] = {name: _lean_schema(item) for name, item in value.items()}
        elif key == "anyOf" and isinstance(value, list):
            lean[key] = [_lean_schema(item) for item in value]
        elif key == "items":
            lean[key] = _lean_schema(value)
        else:
            lean[key] = value
    options = lean.get("anyOf")
    if "default" in lean and lean["default"] is None and isinstance(options, list):
        given = [item for item in options if item != {"type": "null"}]
        if len(given) == 1 and len(options) == 2 and isinstance(given[0], dict):
            rest = {k: v for k, v in lean.items() if k not in {"anyOf", "default"}}
            return {**given[0], **rest}
    return lean


def lean_declaration(declaration: Any) -> Any:
    """The same tool for the model, at fewer tokens. How a call is checked never changes.

    A connector the owner added keeps its schema exactly as its own server wrote it.
    """
    schema = getattr(declaration, "parameters_json_schema", None)
    if not isinstance(schema, dict) or tool_family(str(declaration.name or "")) == "apps":
        return declaration
    return declaration.model_copy(update={"parameters_json_schema": _lean_schema(schema)})


def scope_declarations(declarations: list[Any], families: list[str]) -> list[Any]:
    """The declarations one model step sends: core, connected front doors, families."""
    connected = connected_connector_families(declarations)
    front_doors = frozenset(
        door
        for provider in connected
        for door in (*CONNECTOR_FRONT_DOORS[provider], *CONNECTOR_COMPANIONS.get(provider, ()))
    )
    ordered, _removed = _ordered_scoped_declarations(declarations, families, front_doors)
    return ordered


def scope_tools_on_use_before_model(callback_context: Any, llm_request: Any) -> None:
    """Before-model callback: declare core tools plus families in use, grow-only."""
    suppress_legacy_finance_cards_before_model(callback_context, llm_request)
    config = getattr(llm_request, "config", None)
    existing_tools = list(getattr(config, "tools", None) or [])
    if config is None or not existing_tools:
        return
    state = getattr(callback_context, "state", None)
    if state is not None and not hasattr(state, "get"):
        state = None
    families = active_tool_families(state, getattr(llm_request, "contents", None) or [])
    _record_families(state, families)

    declarations: list[Any] = []
    others: list[Any] = []
    for tool in existing_tools:
        tool_declarations = getattr(tool, "function_declarations", None)
        if not tool_declarations:
            others.append(tool)
            continue
        declarations.extend(tool_declarations)
        remainder = tool.model_dump(exclude={"function_declarations"}, exclude_none=True)
        if remainder:
            others.append(tool.model_copy(update={"function_declarations": None}))
    ordered = [lean_declaration(item) for item in scope_declarations(declarations, families)]
    scoped: list[Any] = list(others)
    if ordered:
        scoped.append(genai_types.Tool(function_declarations=ordered))
    # tools_dict stays complete on purpose: see the module docstring.
    config.tools = scoped


def scope_live_tools_before_model(callback_context: Any, llm_request: Any) -> None:
    """Live audio callback: tools are fixed at connect time, so only drop legacy cards."""
    suppress_legacy_finance_cards_before_model(callback_context, llm_request)


def suppress_legacy_finance_cards_before_model(callback_context: Any, llm_request: Any) -> bool:
    """Suppress legacy show_* Finance card tools under STATE_NATIVE_VISUAL_CHAT.

    Preserves the exact relative declaration order of every remaining tool so Gemini's
    implicit prefix cache remains byte-stable across turns.
    """
    state = getattr(callback_context, "state", None)
    if (
        state is None
        or not hasattr(state, "get")
        or state.get(_STATE_NATIVE_VISUAL_CHAT) is not True
    ):
        return False
    config = getattr(llm_request, "config", None)
    existing_tools = list(getattr(config, "tools", None) or [])
    if config is None or not existing_tools:
        return False

    filtered_tools: list[Any] = []
    removed_names: set[str] = set()
    for tool in existing_tools:
        declarations = getattr(tool, "function_declarations", None)
        if not declarations:
            filtered_tools.append(tool)
            continue
        kept_decls = []
        for decl in declarations:
            name = str(getattr(decl, "name", "") or "")
            if name in LEGACY_FINANCE_CARD_TOOLS:
                removed_names.add(name)
            else:
                kept_decls.append(decl)
        if kept_decls:
            filtered_tools.append(
                tool
                if len(kept_decls) == len(declarations)
                else tool.model_copy(update={"function_declarations": kept_decls})
            )
        else:
            dumped = tool.model_dump(exclude={"function_declarations"}, exclude_none=True)
            if dumped:
                filtered_tools.append(tool.model_copy(update={"function_declarations": None}))

    if not removed_names:
        return False

    config.tools = filtered_tools
    tools_dict = getattr(llm_request, "tools_dict", None)
    if isinstance(tools_dict, dict):
        llm_request.tools_dict = {
            name: tool for name, tool in tools_dict.items() if name not in removed_names
        }
    return True


def _roster_entry_name(tool: Any) -> str:
    agent = getattr(tool, "agent", None)
    if agent is not None and getattr(agent, "name", None):
        return str(agent.name)
    name = getattr(tool, "name", None) or getattr(tool, "__name__", None)
    return str(name) if isinstance(name, str) and name else ""


def deduplicate_root_roster_tools(tools: list[Any]) -> list[Any]:
    """Deterministically deduplicate root One roster tools while preserving order."""
    seen_names: set[str] = set()
    seen_singleton_toolsets: set[str] = set()
    seen_agui_filters: set[str] = set()
    deduped: list[Any] = []

    for tool in tools:
        cls_name = type(tool).__name__
        if cls_name in {"OneSkillToolset", "SkillToolset", "RegisteredMcpToolset"}:
            key = "SkillToolset" if cls_name in {"OneSkillToolset", "SkillToolset"} else cls_name
            if key in seen_singleton_toolsets:
                continue
            seen_singleton_toolsets.add(key)
            if key == "SkillToolset":
                seen_names.update(getattr(tool, "exposed_tool_names", ()))
            deduped.append(tool)
            continue
        if cls_name in {
            "WorkspaceDomainToolset",
            "CalendarToolset",
            "GmailToolset",
            "DriveToolset",
            "ContactsToolset",
            "ChatManagementToolset",
            "ChatInspectionToolset",
            "CoreFilesToolset",
            "TasksAndFeedToolset",
            "PreferencesToolset",
            "MessagesAndCircleToolset",
        }:
            provider = str(
                getattr(tool, "provider", None) or getattr(tool, "name", None) or cls_name
            )
            key = f"DomainToolset:{cls_name}:{provider}"
            if key in seen_singleton_toolsets:
                continue
            seen_singleton_toolsets.add(key)
            seen_names.update(getattr(tool, "declared_names", ()))
            deduped.append(tool)
            continue
        if cls_name == "AGUIToolset":
            raw_filter = getattr(tool, "tool_filter", None)
            if isinstance(raw_filter, list):
                unique_filter = [
                    name
                    for name in dict.fromkeys(raw_filter)
                    if name not in seen_names and name not in seen_agui_filters
                ]
                if not unique_filter:
                    continue
                seen_agui_filters.update(unique_filter)
                if unique_filter != raw_filter:
                    tool.tool_filter = unique_filter
            deduped.append(tool)
            continue

        entry_name = _roster_entry_name(tool)
        if entry_name:
            if entry_name in seen_names:
                continue
            seen_names.add(entry_name)
        deduped.append(tool)

    return deduped


def deduplicate_llm_request_tools(callback_context: Any, llm_request: Any) -> None:
    """Guarantee zero duplicate FunctionDeclaration names in outgoing LlmRequest."""
    del callback_context
    config = getattr(llm_request, "config", None)
    if config is None:
        return
    raw_tools = getattr(config, "tools", None)
    if not isinstance(raw_tools, list) or not raw_tools:
        return

    seen_decls: set[str] = set()
    mutated = False
    cleaned_tools: list[Any] = []
    for entry in raw_tools:
        declarations = getattr(entry, "function_declarations", None)
        if not isinstance(declarations, list) or not declarations:
            cleaned_tools.append(entry)
            continue
        kept_decls = []
        for decl in declarations:
            decl_name = str(getattr(decl, "name", "") or "")
            if decl_name and decl_name in seen_decls:
                mutated = True
                continue
            if decl_name:
                seen_decls.add(decl_name)
            kept_decls.append(decl)
        if kept_decls:
            cleaned_tools.append(
                entry
                if len(kept_decls) == len(declarations)
                else entry.model_copy(update={"function_declarations": kept_decls})
            )
        else:
            mutated = True
            dumped = entry.model_dump(exclude={"function_declarations"}, exclude_none=True)
            if dumped:
                cleaned_tools.append(entry.model_copy(update={"function_declarations": None}))
    if mutated:
        config.tools = cleaned_tools
