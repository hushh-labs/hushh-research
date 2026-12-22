"""Contract tests for connection-gated Workspace BaseToolsets and ADK prefix-cache hygiene."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from ag_ui_adk import AGUIToolset
from google.genai import types

from hushh_mcp.one_adk import (
    agent_tree,
    agui_turn_timing,
    connector_chat_tools,
    prompt_kernel,
    workspace_toolsets,
)
from hushh_mcp.one_adk.account_context_contract import ACCOUNT_INSTRUCTION
from hushh_mcp.one_adk.email_memory_turn import (
    STATE_EMAIL_MEMORY_PENDING,
    admit_email_memory,
    email_memory_before_model,
)
from hushh_mcp.one_adk.external_read_boundary import append_tail_user_note
from hushh_mcp.one_adk.plaid_connector_tools import (
    PLAID_TOOLS_STATIC_RULE,
    STATE_PLAID_CLIENT_READY,
)
from hushh_mcp.one_adk.request_secrets import store_request_secret
from hushh_mcp.one_adk.search_answer import _append_grounded_sources
from hushh_mcp.one_adk.wiki_recall_tools import STATE_WIKI_CLIENT_READY, WIKI_RECALL_TOOLS_RULE
from hushh_mcp.one_adk.workspace_toolsets import (
    STATE_CONNECTED_WORKSPACE_PROVIDERS,
    CalendarToolset,
    ContactsToolset,
    DriveToolset,
    GmailToolset,
    expand_declared_tool_names,
)


def _dummy_a() -> dict[str, str]:
    """Dummy tool A."""
    return {"ok": "a"}


def _dummy_b() -> dict[str, str]:
    """Dummy tool B."""
    return {"ok": "b"}


async def test_legacy_hosted_pod_emits_zero_workspace_schemas(monkeypatch):
    monkeypatch.setattr(workspace_toolsets, "pod_mode", lambda: True)
    monkeypatch.setattr(workspace_toolsets, "private_pod_runtime", lambda: True)
    monkeypatch.setattr(workspace_toolsets, "personal_sandbox_workspace_runtime", lambda: False)
    toolset = CalendarToolset([_dummy_a, _dummy_b])
    ctx = SimpleNamespace(state={"temp:one_execution_surface": "typed_chat"})
    assert await toolset.get_tools(ctx) == []
    assert await toolset.get_tools(None) == []


async def test_personal_sandbox_gates_schemas_on_live_connection(monkeypatch):
    from hushh_mcp.services import pod_connector_credentials as creds

    monkeypatch.setattr(workspace_toolsets, "pod_mode", lambda: True)
    monkeypatch.setattr(workspace_toolsets, "private_pod_runtime", lambda: True)
    monkeypatch.setattr(workspace_toolsets, "personal_sandbox_workspace_runtime", lambda: True)
    monkeypatch.setattr(workspace_toolsets, "hosted_ace_runtime", lambda: True)
    monkeypatch.setattr(workspace_toolsets, "owner_cloud_agent", lambda: False)
    monkeypatch.setattr(
        creds,
        "connector_states",
        lambda: {
            "calendar": "absent",
            "gmail": "absent",
            "drive": "connected",
            "contacts": "absent",
        },
    )
    monkeypatch.setattr(creds, "connector_account_credentials", lambda provider: ())
    monkeypatch.setattr("hushh_mcp.services.pod_hub_client.hub_base_url", lambda: "")

    cal = CalendarToolset([_dummy_a])
    gmail = GmailToolset([_dummy_a])
    drive = DriveToolset([_dummy_a, _dummy_b])
    contacts = ContactsToolset([_dummy_a])

    # Warmup / unverified context performs zero hub calls and reflects in-memory state.
    warmup_ctx = SimpleNamespace(state={})
    assert await cal.get_tools(warmup_ctx) == []
    assert await gmail.get_tools(warmup_ctx) == []
    assert [t.name for t in await drive.get_tools(warmup_ctx)] == ["_dummy_a", "_dummy_b"]
    # Contacts stays owner-cloud-only inside Personal Sandbox.
    assert await contacts.get_tools(warmup_ctx) == []

    # Explicit per-turn allowlist overrides deterministically without I/O.
    explicit_ctx = SimpleNamespace(
        state={STATE_CONNECTED_WORKSPACE_PROVIDERS: ["calendar", "contacts"]}
    )
    assert [t.name for t in await cal.get_tools(explicit_ctx)] == ["_dummy_a"]
    assert await drive.get_tools(explicit_ctx) == []
    assert await contacts.get_tools(explicit_ctx) == []

    connected = {STATE_CONNECTED_WORKSPACE_PROVIDERS: ["gmail"]}
    mail = GmailToolset([_dummy_a, agent_tree.open_gmail_email_draft])
    for surface, expected in (
        ("typed_chat", ["_dummy_a", "open_gmail_email_draft"]),
        ("scheduled_task", ["_dummy_a"]),
    ):
        ctx = SimpleNamespace(state={**connected, "temp:one_execution_surface": surface})
        assert [tool.name for tool in await mail.get_tools(ctx)] == expected


@pytest.mark.parametrize("runtime", ["hub", "sandbox", "owner", "legacy"])
@pytest.mark.parametrize(
    "providers",
    [[], [" GMAIL "], ["drive", "calendar"], ["gmail", "drive", "calendar", "contacts"]],
)
async def test_provider_cues_follow_explicit_workspace_toolsets(monkeypatch, runtime, providers):
    pod = runtime != "hub"
    monkeypatch.setattr(workspace_toolsets, "private_pod_runtime", lambda: pod)
    monkeypatch.setattr(
        workspace_toolsets,
        "personal_sandbox_workspace_runtime",
        lambda: runtime in {"sandbox", "owner"},
    )
    for module in (workspace_toolsets, prompt_kernel):
        monkeypatch.setattr(module, "pod_mode", lambda: pod)
        monkeypatch.setattr(module, "owner_cloud_agent", lambda: runtime == "owner")
    monkeypatch.setattr(prompt_kernel, "hosted_ace_runtime", lambda: runtime == "sandbox")
    monkeypatch.setattr(prompt_kernel, "connector_feature_enabled", lambda *args: True)
    ctx = SimpleNamespace(
        state={
            "temp:one_execution_surface": "typed_chat",
            "hussh:user_id": "owner",
            STATE_CONNECTED_WORKSPACE_PROVIDERS: providers,
            prompt_kernel.STATE_DRIVE_SEARCH_SELECTION: "one_secret_ref:synthetic",
        }
    )
    blocks = agent_tree.build_one_instruction_blocks(ctx, split_clock=True, is_pod_mode=pod)
    gmail = bool(await GmailToolset([_dummy_a]).get_tools(ctx))
    drive = bool(await DriveToolset([_dummy_a]).get_tools(ctx))
    assert ("gmail_search_mail" in blocks.context) is gmail
    assert ("call get_current_time first" in blocks.volatile) is gmail
    assert ("inspect_selected_drive_files" in blocks.context) is drive
    assert ("call ask_documents_agent" in blocks.context) is (not pod)
    assert ("read_google_drive" in blocks.context) is (pod and drive)
    assert "ask_email_agent" in blocks.context
    assert ("EMAIL ADDRESSING" in blocks.legacy_draft) is gmail
    assert ("OWNER-SELECTED DRIVE RESULT" in blocks.volatile) is (drive and not pod)
    booking = "propose_calendar_booking_link" in blocks.context
    assert not booking or pod
    if pod:
        calendar = bool(await CalendarToolset([_dummy_a]).get_tools(ctx))
        assert booking is calendar
        contacts = bool(await ContactsToolset([_dummy_a]).get_tools(ctx))
        assert ("calendar_free_slots" in blocks.context) is calendar
        assert ("mail_sender_ordinal" in blocks.context) is (calendar and gmail)
        assert ("search_my_contacts" in blocks.context) is (calendar and contacts)


def test_booking_link_cue_preserves_review_boundary():
    from google.adk.tools import FunctionTool

    from hushh_mcp.agents.calendar import booking_tools, tools
    from hushh_mcp.one_adk import external_read_boundary as boundary
    from hushh_mcp.one_adk.skill_toolset import load_one_domain_skills

    state = {boundary.STATE_EXECUTION_SURFACE: "typed_chat"}
    cue = prompt_kernel._build_mail_calendar_cue(
        state.get,
        mail_admitted=False,
        providers=frozenset({"calendar"}),
        timezone_val="UTC",
        include_clock=False,
        pinned_instant=None,
        is_owner_pod=True,
    )
    assert "Read-only requests stay read-only" in cue
    assert "propose_calendar_booking_link" in cue and "settings.max_uses=1" in cue
    assert "before event or guest reads" in cue
    assert "calendar_schedules" in cue and "withhold" in cue
    skill = next(
        s.instructions for s in load_one_domain_skills() if s.name == "calendar-scheduling"
    )
    assert "settings.schedule_id" in skill and "booking_window_days" in skill
    assert "weekly" in skill and "overrides" in skill

    proposal = FunctionTool(booking_tools.propose_calendar_booking_link)
    ctx = SimpleNamespace(invocation_id="read", state=state, user_id="owner")
    args = {"settings": {"max_uses": 1}}
    assert boundary.before_external_read_tool(FunctionTool(tools.calendar_events), {}, ctx) is None
    assert boundary.before_external_read_model(ctx, SimpleNamespace(contents=[])) is None
    assert (
        boundary.before_external_read_tool(proposal, args, ctx)["reason"]
        == "connector_read_complete"
    )
    ctx.invocation_id = "fresh"
    assert boundary.before_external_read_tool(proposal, args, ctx) is None
    assert (
        boundary.before_external_read_tool(FunctionTool(booking_tools.calendar_schedules), {}, ctx)
        is None
    )
    assert boundary.before_external_read_model(ctx, SimpleNamespace(contents=[])) is None
    assert boundary.before_external_read_tool(proposal, args, ctx) is None


@pytest.mark.parametrize("providers", [None, "gmail", ["gmail", "drive"]])
def test_provider_cues_preserve_unknown_surface_and_feature_gates(monkeypatch, providers):
    state = {"temp:one_execution_surface": "typed_chat", "hussh:user_id": "owner"}
    if providers is not None:
        state[STATE_CONNECTED_WORKSPACE_PROVIDERS] = providers
    ctx = SimpleNamespace(state=state)
    monkeypatch.setattr(prompt_kernel, "connector_feature_enabled", lambda *args: True)
    enabled = agent_tree.build_one_instruction_blocks(ctx)
    assert "gmail_search_mail" in enabled.context
    assert "DRIVE READ ADMISSION: enabled" in enabled.context
    state["temp:one_execution_surface"] = "voice"
    voice = agent_tree.build_one_instruction_blocks(ctx)
    assert "propose_calendar_booking_link" not in voice.context
    assert "MAIL READ ADMISSION: disabled" in voice.context
    assert "DRIVE READ ADMISSION: disabled" in voice.context
    state["temp:one_execution_surface"] = "typed_chat"
    monkeypatch.setattr(prompt_kernel, "connector_feature_enabled", lambda *args: False)
    disabled = agent_tree.build_one_instruction_blocks(ctx)
    assert disabled.stable == enabled.stable
    assert "MAIL READ ADMISSION: disabled" in disabled.context
    assert "DRIVE READ ADMISSION: disabled" in disabled.context


@pytest.mark.parametrize("split", [True, False])
@pytest.mark.parametrize("explicit", [True, False])
@pytest.mark.parametrize("zone", ["America/Los_Angeles", None])
async def test_calendar_only_pod_preserves_turn_clock_and_specialists(
    monkeypatch, split, explicit, zone
):
    for module in (agent_tree, workspace_toolsets, prompt_kernel):
        monkeypatch.setattr(module, "pod_mode", lambda: True)
    monkeypatch.setattr(workspace_toolsets, "private_pod_runtime", lambda: True)
    monkeypatch.setattr(workspace_toolsets, "personal_sandbox_workspace_runtime", lambda: True)
    monkeypatch.setattr(prompt_kernel, "hosted_ace_runtime", lambda: True)
    monkeypatch.setattr(prompt_kernel, "owner_cloud_agent", lambda: False)
    monkeypatch.setattr(prompt_kernel, "connector_feature_enabled", lambda *args: True)
    lookup = AsyncMock(side_effect=lambda provider, state: provider == "calendar")
    monkeypatch.setattr(workspace_toolsets, "_pod_provider_connected", lookup)
    state = {
        "temp:one_execution_surface": "typed_chat",
        "temp:hussh:split_dynamic_context": split,
        "temp:hussh:turn_started_at": 1_800_000_000,
        "hussh:timezone": zone,
        "hussh:user_id": "owner",
    }
    if explicit:
        state[STATE_CONNECTED_WORKSPACE_PROVIDERS] = ["calendar"]
    ctx = SimpleNamespace(state=state, invocation_id="calendar-only")
    assert await CalendarToolset([_dummy_a]).get_tools(ctx)
    assert not await GmailToolset([_dummy_a]).get_tools(ctx)
    assert not await DriveToolset([_dummy_a]).get_tools(ctx)
    request = SimpleNamespace(
        contents=[types.Content(role="user", parts=[types.Part(text="Schedule")])]
    )
    prompt = agent_tree._one_runtime_instruction(ctx)
    agent_tree.inject_dynamic_turn_context_before_model(ctx, request)
    prompt += "".join(part.text for content in request.contents for part in content.parts)
    assert lookup.await_count == (0 if explicit else 3)
    assert "ask_email_agent" in prompt and "call ask_documents_agent" not in prompt
    assert "Calendar and Contacts tools are active" not in prompt
    if explicit:
        assert "mail_sender_ordinal" not in prompt and "gmail_search_mail" not in prompt
    else:
        assert "only when offered this turn" in prompt
    if zone:
        assert "Today=2027-01-15; tomorrow=2027-01-16 [America/Los_Angeles]" in prompt
    else:
        assert "Calendar date unknown: use get_current_time" in prompt


async def test_scheduled_mail_allows_reversible_drafts_and_blocks_send_or_delete(monkeypatch):
    from hushh_mcp.agents.email import workspace_tools

    service = AsyncMock()
    service.list_drafts.return_value = {"draft_ids": ["d-1"]}
    service.get_draft.return_value = {"to": "", "subject": "Old", "body": "Body"}
    service.create_draft.return_value = {
        "status": "draft_saved",
        "draft_only": True,
        "sent": False,
        "draft_id": "d-new",
        "to": "",
        "subject": "",
    }
    service.update_draft.return_value = {
        "status": "draft_saved",
        "draft_only": True,
        "sent": False,
        "draft_id": "d-1",
        "to": "",
        "subject": "Updated",
    }
    monkeypatch.setattr(workspace_tools, "_owner_id", AsyncMock(return_value="owner"))
    monkeypatch.setattr(
        workspace_tools, "get_gmail_labels_drafts_settings_service", lambda: service
    )
    ctx = SimpleNamespace(state={"temp:one_execution_surface": "scheduled_task"})
    for action in ("delete", "cancel_scheduled", "send_prepared"):
        response = await workspace_tools.gmail_manage_drafts(ctx, action=action, confirmed=True)
        assert response["status"] == "blocked"
    assert not service.mock_calls
    await workspace_tools.gmail_manage_drafts(ctx, action="list")
    service.list_drafts.assert_awaited_once()
    created = await workspace_tools.gmail_manage_drafts(ctx, action=" CREATE ", body="For review")
    assert created["status"] == "draft_saved"
    assert created["draft_only"] is True
    assert created["sent"] is False
    service.create_draft.assert_awaited_once()
    updated = await workspace_tools.gmail_manage_drafts(
        ctx, action="update", ordinal=1, subject="Updated"
    )
    assert updated["status"] == "draft_saved"
    service.update_draft.assert_awaited_once()


async def test_personal_sandbox_hub_bridged_credential_unlocks_toolset(monkeypatch):
    from hushh_mcp.services import pod_connector_credentials as creds

    monkeypatch.setattr(workspace_toolsets, "pod_mode", lambda: True)
    monkeypatch.setattr(workspace_toolsets, "private_pod_runtime", lambda: True)
    monkeypatch.setattr(workspace_toolsets, "personal_sandbox_workspace_runtime", lambda: True)
    monkeypatch.setattr(workspace_toolsets, "hosted_ace_runtime", lambda: True)
    monkeypatch.setattr(workspace_toolsets, "owner_cloud_agent", lambda: False)
    monkeypatch.setattr(
        creds,
        "connector_states",
        lambda: {"calendar": "absent", "gmail": "absent", "drive": "absent"},
    )
    monkeypatch.setattr(
        "hushh_mcp.services.pod_hub_client.hub_base_url", lambda: "https://hub.test"
    )
    monkeypatch.setattr(
        creds,
        "active_connector_credential",
        lambda provider: (
            SimpleNamespace(status=creds.STATUS_CONNECTED) if provider == "calendar" else None
        ),
    )

    cal = CalendarToolset([_dummy_a])
    live_ctx = SimpleNamespace(
        state={
            "temp:one_execution_surface": "typed_chat",
            "hussh:consent_token": "one_secret_ref:tok",
        }
    )

    # Isolate both local lookups from the machine's credential log. A broken
    # log must not fall through to the hub, while an empty healthy one may.
    def unreadable(provider):
        raise creds.ConnectorCredentialsUnavailable("unreadable fixture")

    monkeypatch.setattr(creds, "connector_account_credentials", unreadable)
    assert await cal.get_tools(live_ctx) == []
    monkeypatch.setattr(creds, "connector_account_credentials", lambda provider: ())
    assert [t.name for t in await cal.get_tools(live_ctx)] == ["_dummy_a"]


def test_root_agent_exposes_single_unified_agui_toolset_and_domain_toolsets():
    agent = agent_tree.build_one_text_agent(allow_workspace_tools=True)
    agui_toolsets = [tool for tool in agent.tools if isinstance(tool, AGUIToolset)]
    assert len(agui_toolsets) == 1
    providers = {
        tool.provider
        for tool in agent.tools
        if isinstance(tool, workspace_toolsets.WorkspaceDomainToolset)
    }
    assert {"calendar", "gmail", "drive"} <= providers
    names = expand_declared_tool_names(agent.tools)
    assert {"calendar_summary", "open_gmail_email_draft", "inspect_selected_drive_files"} <= names


def test_tool_schema_chars_measures_full_json_beyond_repr_truncation():
    decl = types.FunctionDeclaration(
        name="sample_tool",
        description="x" * 500,
        parameters_json_schema={
            "type": "object",
            "properties": {"field": {"type": "string", "description": "y" * 400}},
        },
    )
    tool = types.Tool(function_declarations=[decl] * 100)
    assert len(repr([tool])) < 10_000
    assert agui_turn_timing._tool_schema_chars([tool]) > 90_000


def test_prune_turn_conditional_tools_drops_open_screen_on_typed_chat():
    open_decl = types.FunctionDeclaration(name="open_screen", description="legacy")
    keep_decl = types.FunctionDeclaration(name="get_current_time", description="clock")
    request = SimpleNamespace(
        tools_dict={"open_screen": object(), "get_current_time": object()},
        config=types.GenerateContentConfig(
            tools=[types.Tool(function_declarations=[open_decl, keep_decl])]
        ),
    )
    ctx = SimpleNamespace(state={"temp:one_execution_surface": "typed_chat"})
    agui_turn_timing._prune_turn_conditional_tools(ctx, request)
    assert "open_screen" not in request.tools_dict
    assert [d.name for d in request.config.tools[0].function_declarations] == ["get_current_time"]


def test_tier0_static_prefix_is_byte_stable_under_2500_tokens_and_turn_rules_live_in_tail():
    bare_state = {
        "temp:one_execution_surface": "typed_chat",
        "temp:hussh:split_dynamic_context": True,
        "hussh:user_id": "owner",
    }
    full_state = {
        **bare_state,
        "temp:one_native_visual_chat": True,
        "temp:one_location_chat_review": True,
        "temp:one_location_chat_conversation": True,
        agent_tree.STATE_PKM_CONTEXT: store_request_secret(
            "## Profile\n- Prefers concise answers."
        ),
        agent_tree.STATE_ACCOUNT_CONTEXT_ENABLED: True,
        STATE_WIKI_CLIENT_READY: True,
        STATE_PLAID_CLIENT_READY: True,
    }
    bare_prefix, _, _ = agent_tree._compose_one_instruction_parts(
        SimpleNamespace(state=bare_state, invocation_id="inv_bare"), split_clock=True
    )
    full_prefix, _, dynamic_tail = agent_tree._compose_one_instruction_parts(
        SimpleNamespace(state=full_state, invocation_id="inv_full"), split_clock=True
    )
    assert bare_prefix == full_prefix
    assert 8_192 <= len(full_prefix) <= 13_000
    for rule in (
        agent_tree.SPENDING_GROUNDING_RULE,
        agent_tree.LIVE_MIRROR_FACTS_RULE,
        agent_tree.CORE_FILES_GROUNDING_RULE,
        ACCOUNT_INSTRUCTION,
        WIKI_RECALL_TOOLS_RULE,
        PLAID_TOOLS_STATIC_RULE,
    ):
        assert rule not in full_prefix
        assert rule in dynamic_tail


async def test_tail_user_note_keeps_system_instruction_immutable(monkeypatch):
    receipt = {
        "request_id": "a" * 36,
        "digest": "b" * 64,
        "receipt_ref": "pkm_plan_" + "c" * 32,
        "revision": 3,
        "saved_count": 1,
    }
    state = {
        "hussh:user_id": "owner",
        "hussh:consent_token": store_request_secret("tok"),
        STATE_EMAIL_MEMORY_PENDING: {
            k: receipt[k] for k in ("request_id", "digest", "receipt_ref")
        },
        **admit_email_memory({"emailMemoryCommit": receipt}, user_id="owner", admitted=True),
    }
    monkeypatch.setattr(
        "hushh_mcp.adk_bridge.delegation.validate_first_party_owner_token",
        AsyncMock(return_value=SimpleNamespace()),
    )
    monkeypatch.setattr(
        "hushh_mcp.services.personal_knowledge_model_service.get_pkm_service",
        lambda: SimpleNamespace(
            find_mutation_commits=AsyncMock(return_value=[{"exists": True, "data_version": 3}])
        ),
    )
    request = SimpleNamespace(
        config=types.GenerateContentConfig(system_instruction="STATIC PREFIX"),
        contents=[types.Content(role="user", parts=[types.Part(text="Saved?")])],
    )
    await email_memory_before_model(SimpleNamespace(state=state), request)
    assert request.config.system_instruction == "STATIC PREFIX"
    assert any("MEMORY COMMIT:" in (p.text or "") for p in request.contents[-1].parts)

    append_tail_user_note(request, "BOUNDARY NOTE")
    assert request.config.system_instruction == "STATIC PREFIX"
    assert any(p.text == "BOUNDARY NOTE" for p in request.contents[-1].parts)


async def test_manage_connector_reads_sandbox_credentials_directly(monkeypatch):
    from hushh_mcp.services import pod_connector_credentials as creds

    monkeypatch.setattr(connector_chat_tools, "pod_mode", lambda: True)
    monkeypatch.setattr(
        connector_chat_tools, "_admit_connector_owner", AsyncMock(return_value="u1")
    )
    monkeypatch.setattr("hushh_mcp.one_adk.pod_connector_tools.owner_cloud_agent", lambda: False)
    monkeypatch.setattr("hushh_mcp.services.pod_owner_cloud.hosted_ace_runtime", lambda: True)
    monkeypatch.setattr("hushh_mcp.services.pod_owner_cloud.private_pod_runtime", lambda: True)
    monkeypatch.setattr(creds, "ensure_loaded", AsyncMock(return_value=True))
    accounts = Mock(return_value=())
    monkeypatch.setattr(creds, "connector_account_credentials", accounts)

    ctx = SimpleNamespace(state={}, user_id="u1")
    result = await connector_chat_tools.manage_connector("gmail", ctx, operation="status")
    accounts.assert_called_once_with("gmail", include_hub_bridge=True)
    assert result["status"] == "connect_required"
    assert result["connection"] == "disconnected"
    assert result["connected"] is False


def test_append_grounded_sources_formats_unique_https_links():
    grounding = SimpleNamespace(
        grounding_chunks=[
            SimpleNamespace(
                web=SimpleNamespace(title="ADK Docs [v2]", uri="https://google.github.io/adk-docs/")
            ),
            SimpleNamespace(
                web=SimpleNamespace(title="Duplicate", uri="https://google.github.io/adk-docs/")
            ),
            SimpleNamespace(web=SimpleNamespace(title="Unsafe", uri="javascript:alert(1)")),
            SimpleNamespace(web=SimpleNamespace(title="Edition", uri="https://example.org/v(2)")),
            SimpleNamespace(
                web=SimpleNamespace(title="PyPI", uri="https://pypi.org/project/google-adk/")
            ),
        ]
    )
    rendered = _append_grounded_sources("Google ADK 2.15 adds plugins.", grounding)
    assert "- [ADK Docs (v2)](https://google.github.io/adk-docs/)" in rendered
    assert "- [PyPI](https://pypi.org/project/google-adk/)" in rendered
    assert "javascript:" not in rendered
    assert rendered.count("google.github.io/adk-docs/") == 1
    mixed = _append_grounded_sources(
        "See [home](https://google.github.io/) and https://pypi.org/project/google-adk/.",
        grounding,
    )
    assert mixed.count("https://google.github.io/adk-docs/") == 1
    assert mixed.count("https://example.org/v%282%29") == 1
    assert mixed.count("https://pypi.org/project/google-adk/") == 1
    assert _append_grounded_sources(mixed, grounding) == mixed
