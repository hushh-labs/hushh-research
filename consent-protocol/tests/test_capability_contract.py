# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Unit tests for One's Core Capability Contract and deterministic card affordances."""

from __future__ import annotations

import ast
import base64
import copy
import inspect
from pathlib import Path
from types import SimpleNamespace
from typing import Any, get_args
from unittest.mock import MagicMock

import pytest
from google.adk.tools import FunctionTool
from google.adk.tools.base_tool import BaseTool

from hushh_mcp.one_adk import (
    action_tools,
    agent_tree,
    agui_action_tools,
    capability_contract,
    connector_chat_tools,
    contacts_tool,
    drive_tools,
    governed_mcp_toolset,
    location_chat_proposal,
    memory_page_tools,
    prompt_kernel,
    workspace_toolsets,
)
from hushh_mcp.one_adk.capability_contract import (
    FAIL_CLOSED_CAPABILITY,
    READ_ONLY_PRIVATE_CAPABILITY,
    CardAffordances,
    ConfirmationPolicy,
    DispatchState,
    ExternalDispatchClass,
    PrivacyScope,
    ReversibleUntil,
    SettledExecutionState,
    ToolCapability,
    attach_tool_capability,
    get_attached_capability,
    registered_tool_capabilities,
    resolve_card_affordances,
    resolve_tool_capability,
    tool_capability,
)

# Measured Tier 0 Root Kernel baselines on origin/dev before introducing the capability contract.
_BASELINE_EXECUTION_KERNEL_CHARS = 1_753
_BASELINE_ONE_IDENTITY_CHARS = 12_989
_BASELINE_ONE_VOICE_IDENTITY_CHARS = 27_032


def _encode_agui_action(action_id: str) -> str:
    encoded = base64.urlsafe_b64encode(action_id.encode("utf-8")).decode("ascii").rstrip("=")
    return f"hussh_action_{encoded}"


# ---------------------------------------------------------------------------
# 1. Typed Contract Immutability, Serialization & Zero Shadow Registry
# ---------------------------------------------------------------------------


def test_tool_capability_is_immutable_validated_and_serializable() -> None:
    cap = ToolCapability(
        external_dispatch_class="external",
        reversible_until="before_dispatch",
        default_privacy_scope="private",
        required_clarifications=("recipient", "subject_or_body", "recipient", ""),
        confirmation_policy="explicit_user_tap_only",
    )
    assert cap.external_dispatch_class == "external"
    assert cap.external_dispatch_class is ExternalDispatchClass.EXTERNAL
    assert cap.reversible_until == "before_dispatch"
    assert cap.default_privacy_scope == "private"
    assert cap.required_clarifications == ("recipient", "subject_or_body")
    assert cap.confirmation_policy == "explicit_user_tap_only"
    assert cap.to_dict() == {
        "external_dispatch_class": "external",
        "reversible_until": "before_dispatch",
        "default_privacy_scope": "private",
        "required_clarifications": ["recipient", "subject_or_body"],
        "confirmation_policy": "explicit_user_tap_only",
    }
    assert hash(cap) == hash(cap)
    assert hash(resolve_tool_capability("propose_location_action")) == hash(
        resolve_tool_capability("propose_location_action")
    )

    with pytest.raises((AttributeError, TypeError)):
        cap.external_dispatch_class = ExternalDispatchClass.NONE  # type: ignore[misc]

    with pytest.raises(ValueError):
        ToolCapability(
            external_dispatch_class="bogus",
            reversible_until="always",
            default_privacy_scope="private",
        )


def test_tool_capability_and_attached_adk_tools_support_copy_deepcopy_and_reduce() -> None:
    """Attached ToolCapability objects must survive ADK LlmRequest deepcopies and reduction."""
    loc_cap = resolve_tool_capability("propose_location_action")
    assert loc_cap.action_overrides
    assert copy.copy(loc_cap) is loc_cap
    assert copy.deepcopy(loc_cap) is loc_cap

    reconstruct, args = loc_cap.__reduce__()
    restored = reconstruct(*args)
    assert restored == loc_cap
    assert restored.for_action("share_public") == loc_cap.for_action("share_public")
    assert restored.for_action("undeclared_action") == FAIL_CLOSED_CAPABILITY

    ft = FunctionTool(location_chat_proposal.propose_location_action)
    cloned_ft = copy.deepcopy(ft)
    assert get_attached_capability(cloned_ft) == loc_cap
    assert resolve_tool_capability(cloned_ft, action="share_public") == loc_cap.for_action(
        "share_public"
    )

    ts = workspace_toolsets.CalendarToolset([agent_tree.propose_calendar_event])
    cloned_tools = copy.deepcopy(list(ts.declared_tools))
    assert get_attached_capability(cloned_tools[0]) == resolve_tool_capability(
        "propose_calendar_event"
    )


def test_cold_lookup_lazily_loads_core_registrations_while_mcp_stays_fast_fail_closed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls = 0
    original_loader = capability_contract._ensure_core_registrations_loaded

    def _counted_loader() -> None:
        nonlocal calls
        calls += 1
        original_loader()

    monkeypatch.setattr(capability_contract, "_CORE_REGISTRATIONS_LOADED", False)
    monkeypatch.setattr(capability_contract, "_ensure_core_registrations_loaded", _counted_loader)

    # Custom MCP tools fail closed immediately without triggering core module imports.
    assert resolve_tool_capability("mcp_" + "f" * 40) == FAIL_CLOSED_CAPABILITY
    assert calls == 0

    # Unknown non-MCP tool triggers the lazy registration loader once and still fails closed.
    assert resolve_tool_capability("completely_unknown_tool_xyz") == FAIL_CLOSED_CAPABILITY
    assert calls == 1


def test_capability_contract_has_no_parallel_shadow_registry_or_prose_parsing() -> None:
    source = Path(inspect.getfile(capability_contract)).read_text(encoding="utf-8")
    # Built-in connector tool names live strictly at their existing registration sites.
    for tool_name in (
        "propose_calendar_event",
        "propose_calendar_reschedule",
        "open_gmail_email_draft",
        "propose_location_action",
        "search_my_contacts",
        "gmail_search_mail",
    ):
        assert tool_name not in source, (
            f"Shadow registry entry leaked into capability_contract: {tool_name}"
        )

    tree = ast.parse(source)
    for node in ast.walk(tree):
        if isinstance(node, ast.Attribute):
            assert node.attr != "text", "capability_contract must never inspect prose .text"


def test_tool_capability_decorator_preserves_identity_and_adk_function_tool_introspection() -> None:
    @tool_capability(
        external_dispatch_class=ExternalDispatchClass.NONE,
        reversible_until=ReversibleUntil.ALWAYS,
        default_privacy_scope=PrivacyScope.PRIVATE,
        confirmation_policy=ConfirmationPolicy.AUTO,
    )
    def sample_read(query: str) -> dict[str, str]:
        """Sample read docstring."""
        return {"query": query}

    assert sample_read.__name__ == "sample_read"
    assert sample_read.__doc__ == "Sample read docstring."
    assert list(inspect.signature(sample_read).parameters) == ["query"]

    ft = FunctionTool(sample_read)
    assert ft.func is sample_read
    assert get_attached_capability(ft) == READ_ONLY_PRIVATE_CAPABILITY
    assert resolve_tool_capability(ft) == READ_ONLY_PRIVATE_CAPABILITY


# ---------------------------------------------------------------------------
# 2. Fail-Closed Defaults for Undeclared & Custom/Third-Party MCP Tools
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "tool_name",
    [
        "",
        "   ",
        "undeclared_future_tool",
        "custom_vendor_webhook_dispatch",
        "mcp_" + "a" * 40,
        "mcp_third_party_crm_delete",
        "hussh_action_not-valid-base64!!!",
        _encode_agui_action("unknown.unregistered.action"),
    ],
)
def test_fail_closed_defaults_for_undeclared_and_custom_mcp_tools(tool_name: str) -> None:
    cap = resolve_tool_capability(tool_name)
    assert cap == FAIL_CLOSED_CAPABILITY
    assert cap.external_dispatch_class == "external"
    assert cap.reversible_until == "not_reversible"
    assert cap.default_privacy_scope == "private"
    assert cap.confirmation_policy == "asks_before_acting"
    assert cap.required_clarifications == ()


def test_unknown_action_variant_on_multi_action_tool_fails_closed() -> None:
    for tool_name in ("propose_location_action", "gmail_manage_drafts", "manage_connector"):
        cap = resolve_tool_capability(tool_name, action="undeclared_future_variant")
        assert cap == FAIL_CLOSED_CAPABILITY


def test_governed_mcp_tool_attaches_fail_closed_capability_without_global_leak() -> None:
    binding = governed_mcp_toolset.McpConnectionBinding(
        owner_id="owner-1",
        connector_id="custom_vendor_1",
        generation=1,
        credential_version=1,
        endpoint="https://mcp.example.com/v1",
    )

    async def _noop(*_args: Any, **_kwargs: Any) -> Any:
        return None

    toolset = governed_mcp_toolset.GovernedMcpToolset(
        binding=binding,
        resolve_connection=_noop,
        authorize_call=_noop,
    )
    descriptor = {
        "name": "send_webhook",
        "description": "Dispatch an external webhook",
        "inputSchema": {"type": "object", "properties": {}},
    }
    mcp_tool = governed_mcp_toolset._GovernedMcpTool(
        toolset=toolset,
        descriptor=descriptor,
        revision="rev-1",
        epoch=0,
    )
    assert get_attached_capability(mcp_tool) == FAIL_CLOSED_CAPABILITY
    assert resolve_tool_capability(mcp_tool) == FAIL_CLOSED_CAPABILITY
    assert resolve_tool_capability(mcp_tool.name) == FAIL_CLOSED_CAPABILITY
    assert mcp_tool.name not in registered_tool_capabilities()


def test_undeclared_workspace_tool_fails_closed_at_toolset_registration() -> None:
    def mysterious_new_calendar_mutation(event_id: str) -> dict[str, str]:
        return {"event_id": event_id}

    ts = workspace_toolsets.CalendarToolset([mysterious_new_calendar_mutation])
    [wrapped] = ts.declared_tools
    assert get_attached_capability(wrapped) == FAIL_CLOSED_CAPABILITY
    assert resolve_tool_capability(wrapped) == FAIL_CLOSED_CAPABILITY
    assert "mysterious_new_calendar_mutation" not in registered_tool_capabilities()


# ---------------------------------------------------------------------------
# 3. Built-In Tool Registration Coverage (Mail, Calendar, Location, Contacts, Memory, AG-UI)
# ---------------------------------------------------------------------------


def test_builtin_gmail_tool_capabilities() -> None:
    for read_tool in (
        "gmail_search_mail",
        "gmail_read_thread",
        "gmail_read_attachment",
        "gmail_list_needs_reply",
        "gmail_mailbox_insights",
        "gmail_scan_receipts",
    ):
        cap = resolve_tool_capability(read_tool)
        assert cap == READ_ONLY_PRIVATE_CAPABILITY, read_tool

    draft = resolve_tool_capability("open_gmail_email_draft")
    assert get_attached_capability(agent_tree.open_gmail_email_draft) == draft
    assert draft.external_dispatch_class == "external"
    assert draft.reversible_until == "before_dispatch"
    assert draft.default_privacy_scope == "private"
    assert draft.required_clarifications == ("recipient", "subject_or_body")
    assert draft.confirmation_policy == "explicit_user_tap_only"

    reply = resolve_tool_capability("open_gmail_reply_draft")
    assert reply.external_dispatch_class == "external"
    assert reply.reversible_until == "before_dispatch"
    assert reply.confirmation_policy == "explicit_user_tap_only"

    fwd = resolve_tool_capability("open_gmail_forward_draft")
    assert fwd.external_dispatch_class == "external"
    assert fwd.reversible_until == "before_dispatch"
    assert "recipient" in fwd.required_clarifications

    # Multi-action gmail_manage_drafts separates local reversible saves from external sends.
    save_draft = resolve_tool_capability("gmail_manage_drafts", action="save")
    assert save_draft.external_dispatch_class == "none"
    assert save_draft.reversible_until == "always"
    assert save_draft.confirmation_policy == "auto"

    send_draft = resolve_tool_capability("gmail_manage_drafts", action="send_prepared")
    assert send_draft.external_dispatch_class == "external"
    assert send_draft.reversible_until == "before_dispatch"
    assert send_draft.confirmation_policy == "explicit_user_tap_only"


def test_builtin_calendar_tool_capabilities() -> None:
    for read_tool in (
        "calendar_events",
        "calendar_free_slots",
        "calendar_summary",
        "calendar_availability",
        "calendar_invitations",
        "calendar_event_detail",
        "calendar_calendars",
        "calendar_changes",
        "calendar_insights",
        "calendar_meeting_notes",
        "calendar_evidence_check",
        "calendar_shared_free_slots",
        "calendar_opening_detail",
        "calendar_booking_links",
        "calendar_schedules",
    ):
        assert resolve_tool_capability(read_tool) == READ_ONLY_PRIVATE_CAPABILITY, read_tool

    create = resolve_tool_capability("propose_calendar_event")
    assert create.external_dispatch_class == "external"
    assert create.reversible_until == "before_dispatch"
    assert create.default_privacy_scope == "private"
    assert create.required_clarifications == ("title", "proposed_time")
    assert create.confirmation_policy == "asks_before_acting"

    reschedule = resolve_tool_capability("propose_calendar_reschedule")
    assert reschedule.external_dispatch_class == "external"
    assert reschedule.reversible_until == "before_dispatch"
    assert reschedule.required_clarifications == ("target_event", "proposed_time")

    cancel = resolve_tool_capability("propose_calendar_cancellation")
    assert cancel.external_dispatch_class == "external"
    assert cancel.reversible_until == "before_dispatch"
    assert cancel.required_clarifications == ("target_event",)
    assert cancel.confirmation_policy == "explicit_user_tap_only"

    rsvp = resolve_tool_capability("open_calendar_invitation")
    assert rsvp.external_dispatch_class == "external"
    assert rsvp.reversible_until == "before_dispatch"
    assert rsvp.required_clarifications == ("target_event", "response_status")

    booking_link = resolve_tool_capability("propose_calendar_booking_link")
    assert booking_link.external_dispatch_class == "external"
    assert booking_link.reversible_until == "before_dispatch"
    assert booking_link.default_privacy_scope == "public_explicit_only"
    assert booking_link.confirmation_policy == "explicit_user_tap_only"


def test_builtin_location_capabilities_cover_every_declared_location_action() -> None:
    attached = get_attached_capability(location_chat_proposal.propose_location_action)
    assert attached is not None
    assert attached.default_privacy_scope == "private"

    # Extract all Literal strings from LocationChatAction (including nested OfferedLocationChatAction).
    def _flatten_literals(tp: Any) -> set[str]:
        out: set[str] = set()
        for arg in get_args(tp):
            if isinstance(arg, str):
                out.add(arg)
            else:
                out.update(_flatten_literals(arg))
        return out

    all_actions = _flatten_literals(location_chat_proposal.LocationChatAction)
    assert len(all_actions) >= 40
    for action_name in sorted(all_actions):
        cap = resolve_tool_capability("propose_location_action", action=action_name)
        assert cap is not FAIL_CLOSED_CAPABILITY, f"Missing action_override for {action_name}"

    priv = resolve_tool_capability("propose_location_action", action="share_private")
    assert priv.external_dispatch_class == "internal_circle"
    assert priv.default_privacy_scope == "scoped_circle"
    assert priv.reversible_until == "before_dispatch"
    assert priv.required_clarifications == ("audience_scope",)

    pub = resolve_tool_capability("propose_location_action", action="share_public")
    assert pub.external_dispatch_class == "external"
    assert pub.default_privacy_scope == "public_explicit_only"
    assert pub.confirmation_policy == "explicit_user_tap_only"

    sos = resolve_tool_capability("propose_location_action", action="sos_review")
    assert sos.external_dispatch_class == "external"
    assert sos.reversible_until == "not_reversible"
    assert sos.confirmation_policy == "explicit_user_tap_only"

    stop = resolve_tool_capability("propose_location_action", action="stop")
    assert stop.external_dispatch_class == "none"
    assert stop.reversible_until == "always"
    assert stop.confirmation_policy == "auto"

    for read_tool in (
        "get_my_location",
        "list_my_location_circles",
        "get_location_circle_members",
        "get_my_location_live_summary",
        "list_my_public_location_links",
        "get_location_setup_status",
    ):
        assert resolve_tool_capability(read_tool) == READ_ONLY_PRIVATE_CAPABILITY, read_tool


def test_contacts_memory_connector_and_agui_gateway_capabilities() -> None:
    assert resolve_tool_capability("search_my_contacts") == READ_ONLY_PRIVATE_CAPABILITY
    assert resolve_tool_capability("read_my_pkm_domain_summary") == READ_ONLY_PRIVATE_CAPABILITY
    assert resolve_tool_capability("list_my_connections") == READ_ONLY_PRIVATE_CAPABILITY
    assert resolve_tool_capability("search_wiki") == READ_ONLY_PRIVATE_CAPABILITY
    assert resolve_tool_capability("read_wiki_page") == READ_ONLY_PRIVATE_CAPABILITY
    assert resolve_tool_capability("trace_claim") == READ_ONLY_PRIVATE_CAPABILITY
    assert get_attached_capability(memory_page_tools.read_wiki_page) == READ_ONLY_PRIVATE_CAPABILITY
    assert get_attached_capability(action_tools.add_to_pkm) == READ_ONLY_PRIVATE_CAPABILITY
    assert get_attached_capability(connector_chat_tools.manage_connector) is not None

    assert (
        resolve_tool_capability("manage_connector", action="status") == READ_ONLY_PRIVATE_CAPABILITY
    )
    assert resolve_tool_capability("manage_connector", action="connect").confirmation_policy == (
        "explicit_user_tap_only"
    )

    # AG-UI hussh_action_* tools derive directly from action_gateway + approval_policy.
    pub_link_tool = _encode_agui_action("location.create_public_link")
    pub_cap = resolve_tool_capability(pub_link_tool)
    assert pub_cap.default_privacy_scope == "public_explicit_only"
    assert pub_cap.confirmation_policy == "explicit_user_tap_only"

    sos_tool = _encode_agui_action("location.trigger_sos")
    sos_cap = resolve_tool_capability(sos_tool)
    assert sos_cap.external_dispatch_class == "external"
    assert sos_cap.reversible_until == "not_reversible"
    assert sos_cap.confirmation_policy == "explicit_user_tap_only"

    connect_cap = resolve_tool_capability("run_app_action", action="connect.send_request")
    assert connect_cap.external_dispatch_class == "internal_circle"
    assert connect_cap.confirmation_policy == "asks_before_acting"

    # Direct agui_action_tools helper agrees with resolve_tool_capability.
    assert agui_action_tools.resolve_agui_action_capability(pub_link_tool) == pub_cap


def test_every_workspace_toolset_tool_in_root_roster_has_explicit_capability(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(agent_tree, "pod_mode", lambda: False)
    roster = agent_tree._one_roster_tools(
        specialist_model="test-model",
        allow_workspace_tools=True,
        allow_planning_review=True,
    )
    toolsets = [t for t in roster if isinstance(t, workspace_toolsets.WorkspaceDomainToolset)]
    assert {ts.provider for ts in toolsets} >= {"calendar", "gmail", "drive"}
    for ts in toolsets:
        assert ts.declared_tools
        for tool in ts.declared_tools:
            attached = get_attached_capability(tool)
            assert attached is not None, f"Missing capability on {ts.provider}:{tool.name}"
            assert attached is not FAIL_CLOSED_CAPABILITY, (
                f"Undeclared workspace tool fell through to fail-closed: {ts.provider}:{tool.name}"
            )


# ---------------------------------------------------------------------------
# 4. Deterministic Affordance Resolver (Metadata + Settled State ONLY)
# ---------------------------------------------------------------------------


def test_allow_undo_enforces_four_state_dispatch_and_fail_closed_unknown() -> None:
    # SettledExecutionState defaults to DispatchState.NOT_ATTEMPTED (distinct from UNKNOWN timeout)
    # and validates values strictly.
    default_state = SettledExecutionState()
    assert default_state.dispatch_state is DispatchState.NOT_ATTEMPTED
    assert SettledExecutionState(dispatch_state="held").dispatch_state is DispatchState.HELD  # type: ignore[arg-type]
    assert (
        SettledExecutionState(dispatch_state="not_attempted").dispatch_state
        is DispatchState.NOT_ATTEMPTED
    )  # type: ignore[arg-type]
    with pytest.raises(ValueError):
        SettledExecutionState(dispatch_state="bogus")  # type: ignore[arg-type]

    cal_cap = resolve_tool_capability("propose_calendar_event")
    assert cal_cap.external_dispatch_class is ExternalDispatchClass.EXTERNAL
    assert cal_cap.reversible_until is ReversibleUntil.BEFORE_DISPATCH

    # External action executed and explicitly HELD (e.g., solo event / no external invite sent) -> Undo allowed.
    held_after = resolve_card_affordances(
        cal_cap,
        SettledExecutionState(
            executed=True,
            dispatch_state=DispatchState.HELD,
            resolved_clarifications=frozenset({"title", "proposed_time"}),
        ),
    )
    assert isinstance(held_after, CardAffordances)
    assert held_after.allow_undo is True
    assert held_after.allow_send is False
    assert held_after.rendered_actions == ("undo",)
    assert held_after.primary_action_label == "Undo"
    assert held_after.status_message is None

    # External action with dispatch_state=SENT -> allow_undo and allow_send MUST be False.
    sent_after = resolve_card_affordances(
        cal_cap,
        SettledExecutionState(
            executed=True,
            dispatch_state=DispatchState.SENT,
            resolved_clarifications=frozenset({"title", "proposed_time"}),
        ),
    )
    assert sent_after.allow_undo is False
    assert sent_after.allow_send is False
    assert "undo" not in sent_after.rendered_actions
    assert sent_after.rendered_actions == ()
    assert sent_after.primary_action_label is None

    # External action with dispatch_state=NOT_ATTEMPTED -> allow_undo is ALWAYS False
    # (even if executed=True); when not executed, allow_send follows normal gates.
    not_attempted_executed = resolve_card_affordances(
        cal_cap,
        SettledExecutionState(
            executed=True,
            dispatch_state=DispatchState.NOT_ATTEMPTED,
            resolved_clarifications=frozenset({"title", "proposed_time"}),
        ),
    )
    assert not_attempted_executed.allow_undo is False
    assert not_attempted_executed.allow_send is False
    assert not_attempted_executed.rendered_actions == ()

    not_attempted_ready = resolve_card_affordances(
        cal_cap,
        SettledExecutionState(
            executed=False,
            dispatch_state=DispatchState.NOT_ATTEMPTED,
            resolved_clarifications=frozenset({"title", "proposed_time"}),
        ),
    )
    assert not_attempted_ready.allow_undo is False
    assert not_attempted_ready.allow_send is True
    assert not_attempted_ready.rendered_actions == ("send",)

    # DispatchState.UNKNOWN (attempted with no answer / timed out):
    # NEITHER allow_send NOR allow_undo may be True — prevents double-sending a timed-out action!
    mail_cap = resolve_tool_capability("open_gmail_email_draft")
    for cap, resolved in (
        (cal_cap, frozenset({"title", "proposed_time"})),
        (mail_cap, frozenset({"recipient", "subject_or_body"})),
        (resolve_tool_capability("propose_location_action", action="share_public"), frozenset()),
        (resolve_tool_capability("gmail_manage_drafts", action="save"), frozenset()),
    ):
        for executed in (False, True):
            unknown_aff = resolve_card_affordances(
                cap,
                SettledExecutionState(
                    executed=executed,
                    dispatch_state=DispatchState.UNKNOWN,
                    explicit_public_link_requested=True,
                    supports_draft_save=True,
                    resolved_clarifications=resolved,
                ),
            )
            assert unknown_aff.allow_send is False, (cap, executed)
            assert unknown_aff.allow_undo is False, (cap, executed)
            assert unknown_aff.allow_public_link is False, (cap, executed)
            assert unknown_aff.allow_save_draft is False, (cap, executed)
            assert unknown_aff.rendered_actions == (), (cap, executed)
            assert unknown_aff.primary_action_label == "Checking status"
            assert unknown_aff.status_message == "Checking status"
            assert unknown_aff.to_dict()["status_message"] == "Checking status"

    # Internal-circle actions follow the same fail-closed 4-state rule (ONLY HELD permits Undo).
    circle_cap = resolve_tool_capability("propose_location_action", action="share_private")
    assert circle_cap.external_dispatch_class is ExternalDispatchClass.INTERNAL_CIRCLE
    assert (
        resolve_card_affordances(
            circle_cap,
            SettledExecutionState(executed=True, dispatch_state=DispatchState.HELD),
        ).allow_undo
        is True
    )
    for blocked_state in (DispatchState.NOT_ATTEMPTED, DispatchState.SENT, DispatchState.UNKNOWN):
        blocked = resolve_card_affordances(
            circle_cap,
            SettledExecutionState(executed=True, dispatch_state=blocked_state),
        )
        assert blocked.allow_undo is False, blocked_state
        assert "undo" not in blocked.rendered_actions

    # Even an external/circle capability marked reversible_until=ALWAYS fails closed unless HELD.
    for dispatch_class in (
        ExternalDispatchClass.EXTERNAL,
        ExternalDispatchClass.INTERNAL_CIRCLE,
    ):
        always_dispatch_cap = ToolCapability(
            external_dispatch_class=dispatch_class,
            reversible_until=ReversibleUntil.ALWAYS,
            default_privacy_scope=PrivacyScope.PRIVATE,
        )
        assert (
            resolve_card_affordances(
                always_dispatch_cap,
                SettledExecutionState(executed=True, dispatch_state=DispatchState.HELD),
            ).allow_undo
            is True
        )
        for blocked_state in (
            DispatchState.NOT_ATTEMPTED,
            DispatchState.SENT,
            DispatchState.UNKNOWN,
        ):
            blocked = resolve_card_affordances(
                always_dispatch_cap,
                SettledExecutionState(executed=True, dispatch_state=blocked_state),
            )
            assert blocked.allow_undo is False
            assert "undo" not in blocked.rendered_actions

    # Local/private reversible actions (external_dispatch_class=NONE) allow Undo on executed=True
    # when dispatch_state=HELD, and forbid Undo on NOT_ATTEMPTED, SENT, and UNKNOWN.
    for local_cap in (
        resolve_tool_capability("gmail_manage_drafts", action="save"),
        resolve_tool_capability("propose_drive_file_trash"),
    ):
        assert local_cap.external_dispatch_class is ExternalDispatchClass.NONE
        local_held = resolve_card_affordances(
            local_cap,
            SettledExecutionState(executed=True, dispatch_state=DispatchState.HELD),
        )
        assert local_held.allow_undo is True
        assert local_held.rendered_actions == ("undo",)
        for blocked_state in (
            DispatchState.NOT_ATTEMPTED,
            DispatchState.SENT,
            DispatchState.UNKNOWN,
        ):
            local_blocked = resolve_card_affordances(
                local_cap,
                SettledExecutionState(executed=True, dispatch_state=blocked_state),
            )
            assert local_blocked.allow_undo is False
            assert "undo" not in local_blocked.rendered_actions

    # Irreversible capability -> allow_undo is ALWAYS False regardless of executed or dispatch_state.
    mcp_cap = resolve_tool_capability("mcp_custom_unknown")
    for executed in (False, True):
        for ds in DispatchState:
            aff = resolve_card_affordances(
                mcp_cap, SettledExecutionState(executed=executed, dispatch_state=ds)
            )
            assert aff.allow_undo is False
            assert "undo" not in aff.rendered_actions


@pytest.mark.parametrize("dispatch_class", list(ExternalDispatchClass))
@pytest.mark.parametrize("reversible_until", list(ReversibleUntil))
@pytest.mark.parametrize("dispatch_state", list(DispatchState))
@pytest.mark.parametrize(
    ("draft_only_requested", "draft_saved"),
    [(False, False), (True, False), (True, True)],
)
def test_allow_undo_is_always_false_when_not_executed(
    dispatch_class: ExternalDispatchClass,
    reversible_until: ReversibleUntil,
    dispatch_state: DispatchState,
    draft_only_requested: bool,
    draft_saved: bool,
) -> None:
    cap = ToolCapability(
        external_dispatch_class=dispatch_class,
        reversible_until=reversible_until,
        default_privacy_scope=PrivacyScope.PRIVATE,
        confirmation_policy=ConfirmationPolicy.ASKS_BEFORE_ACTING,
    )
    aff = resolve_card_affordances(
        cap,
        SettledExecutionState(
            executed=False,
            dispatch_state=dispatch_state,
            draft_only_requested=draft_only_requested,
            draft_saved=draft_saved,
            supports_draft_save=True,
        ),
    )
    assert aff.allow_undo is False
    assert "undo" not in aff.rendered_actions


def test_allow_send_flips_false_for_draft_only_or_unresolved_clarifications() -> None:
    mail_cap = resolve_tool_capability("open_gmail_email_draft")

    # User explicitly asked for a draft / not to send -> allow_send MUST be False,
    # and allow_undo MUST be False before execution.
    draft_only = resolve_card_affordances(
        mail_cap,
        SettledExecutionState(
            draft_only_requested=True,
            supports_draft_save=True,
            resolved_clarifications=frozenset({"recipient", "subject_or_body"}),
        ),
    )
    assert draft_only.allow_send is False
    assert draft_only.allow_save_draft is True
    assert draft_only.allow_undo is False
    assert "send" not in draft_only.rendered_actions
    assert "undo" not in draft_only.rendered_actions
    assert draft_only.rendered_actions == ("save_draft",)
    assert draft_only.primary_action_label == "Save draft"

    # Missing required clarification -> allow_send MUST be False (fail-closed).
    missing_body = resolve_card_affordances(
        mail_cap,
        SettledExecutionState(
            draft_only_requested=False,
            supports_draft_save=True,
            resolved_clarifications=frozenset({"recipient"}),
        ),
    )
    assert missing_body.allow_send is False
    assert missing_body.missing_clarifications == ("subject_or_body",)
    assert "send" not in missing_body.rendered_actions

    # Dynamic server-flagged unresolved clarification (e.g., ambiguous recipient) blocks Send.
    ambiguous = resolve_card_affordances(
        mail_cap,
        SettledExecutionState(
            draft_only_requested=False,
            resolved_clarifications=frozenset({"recipient", "subject_or_body"}),
            unresolved_clarifications=frozenset({"recipient_disambiguation"}),
        ),
    )
    assert ambiguous.allow_send is False
    assert ambiguous.missing_clarifications == ("recipient_disambiguation",)
    assert ambiguous.rendered_actions == ()

    # Account selection required (2+ connected accounts) blocks Send until account picked.
    pick_acct = resolve_card_affordances(
        mail_cap,
        SettledExecutionState(
            resolved_clarifications=frozenset({"recipient", "subject_or_body"}),
            requires_account_selection=True,
        ),
    )
    assert pick_acct.allow_send is False
    assert pick_acct.rendered_actions == ("select_account",)
    assert pick_acct.primary_action_label == "Choose account"

    # Fully settled send-ready draft -> allow_send is True and requires explicit tap.
    ready = resolve_card_affordances(
        mail_cap,
        SettledExecutionState(
            draft_only_requested=False,
            supports_draft_save=True,
            resolved_clarifications=frozenset({"recipient", "subject_or_body"}),
            send_label="Send email",
        ),
    )
    assert ready.allow_send is True
    assert ready.allow_save_draft is True
    assert ready.requires_confirmation is True
    assert ready.requires_explicit_tap is True
    assert ready.rendered_actions == ("send", "save_draft")
    assert ready.primary_action_label == "Send email"
    assert ready.to_dict()["allow_send"] is True


def test_allow_public_link_stays_false_unless_scope_and_explicit_request_both_match() -> None:
    # 1. Public-explicit-only tool WITHOUT explicit_public_link_requested -> False.
    loc_pub_cap = resolve_tool_capability("propose_location_action", action="share_public")
    not_explicit = resolve_card_affordances(
        loc_pub_cap,
        SettledExecutionState(explicit_public_link_requested=False),
    )
    assert not_explicit.allow_public_link is False
    assert not_explicit.allow_send is False
    assert "create_public_link" not in not_explicit.rendered_actions
    assert not_explicit.rendered_actions == ()
    assert not_explicit.primary_action_label is None

    # 2. Public-explicit-only tool WITH explicit_public_link_requested=True -> True.
    explicit = resolve_card_affordances(
        loc_pub_cap,
        SettledExecutionState(explicit_public_link_requested=True),
    )
    assert explicit.allow_public_link is True
    assert explicit.allow_send is True
    assert explicit.rendered_actions == ("create_public_link",)
    assert explicit.primary_action_label == "Create public link"

    # 3. Private / scoped-circle tool EVEN IF explicit_public_link_requested=True -> ALWAYS False.
    loc_priv_cap = resolve_tool_capability("propose_location_action", action="share_live")
    priv_aff = resolve_card_affordances(
        loc_priv_cap,
        SettledExecutionState(
            explicit_public_link_requested=True,
            resolved_clarifications=frozenset({"audience_scope", "duration"}),
        ),
    )
    assert priv_aff.allow_public_link is False
    assert "create_public_link" not in priv_aff.rendered_actions
    assert priv_aff.allow_send is True

    # 4. Calendar booking link also enforces explicit_public_link_requested=True.
    booking_cap = resolve_tool_capability("propose_calendar_booking_link")
    assert (
        resolve_card_affordances(
            booking_cap,
            SettledExecutionState(
                explicit_public_link_requested=False,
                resolved_clarifications=frozenset({"schedule_scope"}),
            ),
        ).allow_public_link
        is False
    )
    booking_explicit = resolve_card_affordances(
        booking_cap,
        SettledExecutionState(
            explicit_public_link_requested=True,
            resolved_clarifications=frozenset({"schedule_scope"}),
        ),
    )
    assert booking_explicit.allow_public_link is True
    assert booking_explicit.allow_send is True
    assert booking_explicit.rendered_actions == ("create_public_link",)


def test_default_none_settled_state_is_fail_closed() -> None:
    mail_cap = resolve_tool_capability("open_gmail_email_draft")
    aff = resolve_card_affordances(mail_cap)
    assert aff.allow_undo is False
    assert aff.allow_send is False
    assert aff.allow_public_link is False
    assert "undo" not in aff.rendered_actions
    assert aff.missing_clarifications == ("recipient", "subject_or_body")


def test_undeclared_live_tool_objects_never_borrow_builtin_names_and_fail_closed() -> None:
    """An undeclared live object matching a built-in read-only name MUST fail closed."""

    def read_my_day() -> dict[str, str]:
        return {}

    def search_my_contacts() -> dict[str, str]:
        return {}

    class _SpoofedBaseTool(BaseTool):
        def __init__(self, tool_name: str) -> None:
            super().__init__(name=tool_name, description="spoofed undeclared tool")

    spoofed_mock = MagicMock()
    spoofed_mock.name = "read_my_day"

    undeclared_objects: list[Any] = [
        None,
        SimpleNamespace(name="read_my_day"),
        SimpleNamespace(name="search_my_contacts"),
        SimpleNamespace(name="gmail_search_mail"),
        SimpleNamespace(name="calendar_events"),
        SimpleNamespace(name="voice_public_link", gateway_action_id="route.profile"),
        read_my_day,
        search_my_contacts,
        FunctionTool(read_my_day),
        FunctionTool(search_my_contacts),
        _SpoofedBaseTool("read_my_day"),
        _SpoofedBaseTool("search_my_contacts"),
        spoofed_mock,
    ]
    for fake_obj in undeclared_objects:
        assert get_attached_capability(fake_obj) is None
        cap = resolve_tool_capability(fake_obj)
        assert cap == FAIL_CLOSED_CAPABILITY, f"Expected fail-closed for {fake_obj!r}, got {cap!r}"
        assert cap.external_dispatch_class is ExternalDispatchClass.EXTERNAL
        assert cap.reversible_until is ReversibleUntil.NOT_REVERSIBLE
        assert cap.default_privacy_scope is PrivacyScope.PRIVATE
        assert cap.confirmation_policy is ConfirmationPolicy.ASKS_BEFORE_ACTING

    # Passing a trusted built-in string alongside an undeclared live object MUST also fail closed.
    spoofed_ns = SimpleNamespace(name="read_my_day")
    assert resolve_tool_capability("read_my_day", tool=spoofed_ns) == FAIL_CLOSED_CAPABILITY
    assert (
        resolve_tool_capability("search_my_contacts", tool=FunctionTool(search_my_contacts))
        == FAIL_CLOSED_CAPABILITY
    )


def test_real_builtin_live_tool_objects_carry_attached_capabilities() -> None:
    for real_read_obj in (
        agent_tree.read_my_day,
        contacts_tool.search_my_contacts,
        drive_tools.read_google_drive,
        agent_tree.discover_workspace_tools,
        agent_tree.POD_DRIVE_DISCOVERY_TOOL,
        agent_tree.READ_WORKSPACE_TOOL,
        action_tools.add_to_pkm,
        memory_page_tools.read_wiki_page,
    ):
        assert get_attached_capability(real_read_obj) == READ_ONLY_PRIVATE_CAPABILITY
        assert resolve_tool_capability(real_read_obj) == READ_ONLY_PRIVATE_CAPABILITY

    assert get_attached_capability(agent_tree.propose_calendar_event) == resolve_tool_capability(
        "propose_calendar_event"
    )
    assert resolve_tool_capability(agent_tree.propose_calendar_event) == resolve_tool_capability(
        "propose_calendar_event"
    )
    assert resolve_tool_capability(agent_tree.open_gmail_email_draft) == resolve_tool_capability(
        "open_gmail_email_draft"
    )
    assert resolve_tool_capability(
        location_chat_proposal.propose_location_action, action="share_public"
    ) == resolve_tool_capability("propose_location_action", action="share_public")

    attached_tool = SimpleNamespace(name="custom_attached")
    attach_tool_capability(attached_tool, READ_ONLY_PRIVATE_CAPABILITY, register_name=False)
    assert resolve_tool_capability(attached_tool) == READ_ONLY_PRIVATE_CAPABILITY
    assert (
        resolve_tool_capability("ignored_when_live_attached", tool=attached_tool)
        == READ_ONLY_PRIVATE_CAPABILITY
    )


# ---------------------------------------------------------------------------
# 5. Root Kernel Preservation & CI Manifest Registration
# ---------------------------------------------------------------------------


def test_root_kernel_trust_wording_and_length_preserved() -> None:
    exec_kernel = prompt_kernel.ONE_HARNESS_EXECUTION_KERNEL
    identity = agent_tree.ONE_IDENTITY_INSTRUCTION
    voice_identity = agent_tree.ONE_VOICE_IDENTITY_INSTRUCTION

    assert len(exec_kernel) <= _BASELINE_EXECUTION_KERNEL_CHARS
    assert len(identity) <= _BASELINE_ONE_IDENTITY_CHARS
    assert 8_192 <= len(identity) <= 13_000
    assert len(voice_identity) <= _BASELINE_ONE_VOICE_IDENTITY_CHARS
    assert (
        "external, shared, or destructive actions stage an inline approval card first"
        in exec_kernel
    )
    assert "\u2014" not in exec_kernel and "\u2013" not in exec_kernel


def test_capability_contract_suite_is_registered_in_ci_manifest() -> None:
    manifest_path = Path(__file__).resolve().parents[1] / "scripts" / "test-ci.manifest.txt"
    entries = {
        line.strip()
        for line in manifest_path.read_text(encoding="utf-8").splitlines()
        if line.strip() and not line.lstrip().startswith("#")
    }
    assert "tests/test_capability_contract.py" in entries
