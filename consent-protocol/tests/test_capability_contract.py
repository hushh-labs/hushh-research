# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Unit tests for One's Core Capability Contract and deterministic card affordances."""

from __future__ import annotations

import ast
import base64
import inspect
from pathlib import Path
from types import SimpleNamespace
from typing import Any, get_args

import pytest
from google.adk.tools import FunctionTool

from hushh_mcp.one_adk import (
    action_tools,
    agent_tree,
    agui_action_tools,
    capability_contract,
    connector_chat_tools,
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


def test_allow_undo_flips_false_once_external_guest_dispatch_occurs() -> None:
    cal_cap = resolve_tool_capability("propose_calendar_event")
    assert cal_cap.reversible_until == "before_dispatch"

    # Solo personal event executed without external guest dispatch -> Undo stays available.
    solo_after = resolve_card_affordances(
        cal_cap,
        SettledExecutionState(
            executed=True,
            externally_dispatched=False,
            resolved_clarifications=frozenset({"title", "proposed_time"}),
        ),
    )
    assert isinstance(solo_after, CardAffordances)
    assert solo_after.allow_undo is True
    assert solo_after.allow_send is False
    assert solo_after.rendered_actions == ("undo",)
    assert solo_after.primary_action_label == "Undo"

    # External guest invite dispatched -> allow_undo MUST flip to False, zero Undo button.
    guest_after = resolve_card_affordances(
        cal_cap,
        SettledExecutionState(
            executed=True,
            externally_dispatched=True,
            resolved_clarifications=frozenset({"title", "proposed_time"}),
        ),
    )
    assert guest_after.allow_undo is False
    assert guest_after.allow_send is False
    assert "undo" not in guest_after.rendered_actions
    assert guest_after.rendered_actions == ()
    assert guest_after.primary_action_label is None

    # Irreversible capability -> allow_undo is ALWAYS False even before dispatch.
    mcp_cap = resolve_tool_capability("mcp_custom_unknown")
    mcp_before = resolve_card_affordances(mcp_cap, SettledExecutionState(executed=False))
    mcp_after = resolve_card_affordances(
        mcp_cap, SettledExecutionState(executed=True, externally_dispatched=True)
    )
    assert mcp_before.allow_undo is False
    assert mcp_after.allow_undo is False
    assert "undo" not in mcp_after.rendered_actions


def test_allow_send_flips_false_for_draft_only_or_unresolved_clarifications() -> None:
    mail_cap = resolve_tool_capability("open_gmail_email_draft")

    # User explicitly asked for a draft / not to send -> allow_send MUST be False.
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
    assert draft_only.allow_undo is True
    assert "send" not in draft_only.rendered_actions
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
    assert aff.allow_send is False
    assert aff.allow_public_link is False
    assert aff.missing_clarifications == ("recipient", "subject_or_body")


def test_one_voice_toolspec_resolves_via_gateway_action_id() -> None:
    fake_spec = SimpleNamespace(
        name="voice_public_link", gateway_action_id="location.create_public_link"
    )
    cap = resolve_tool_capability(fake_spec)
    assert cap.default_privacy_scope == "public_explicit_only"
    assert cap.confirmation_policy == "explicit_user_tap_only"

    attached_tool = SimpleNamespace(name="custom_attached")
    attach_tool_capability(attached_tool, READ_ONLY_PRIVATE_CAPABILITY, register_name=False)
    assert resolve_tool_capability(attached_tool) == READ_ONLY_PRIVATE_CAPABILITY


# ---------------------------------------------------------------------------
# 5. Root Kernel Size Invariant (Zero Bloat)
# ---------------------------------------------------------------------------


def test_root_kernel_length_did_not_grow() -> None:
    exec_kernel = prompt_kernel.ONE_HARNESS_EXECUTION_KERNEL
    identity = agent_tree.ONE_IDENTITY_INSTRUCTION
    voice_identity = agent_tree.ONE_VOICE_IDENTITY_INSTRUCTION

    assert len(exec_kernel) <= _BASELINE_EXECUTION_KERNEL_CHARS
    assert len(identity) <= _BASELINE_ONE_IDENTITY_CHARS
    assert 8_192 <= len(identity) <= 13_000
    assert len(voice_identity) <= _BASELINE_ONE_VOICE_IDENTITY_CHARS
    assert "capability contract" in exec_kernel
    assert "fail-closed" in exec_kernel
    assert "\u2014" not in exec_kernel and "\u2013" not in exec_kernel
