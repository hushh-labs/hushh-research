"""Phase 2 telemetry tests: Agent One tool attribution, bridge spans, and specialist chats."""

from __future__ import annotations

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from hushh_mcp.adk_bridge import dispatch as dispatch_mod
from hushh_mcp.adk_bridge.contract import A2AAuthorityContext, A2ATask, SpecialistTurnResult
from hushh_mcp.hushh_adk import product_activity as sdk
from hushh_mcp.services import product_activity as sink
from hushh_mcp.services.plg_catalog import action_descriptor, activity_catalog, runtime_descriptor


def test_one_runtime_alias_and_static_tools_resolve_without_leaking_dynamic_mcp():
    activity_catalog.cache_clear()
    catalog = activity_catalog("production")

    # Root Agent One executes under name="one"; it must resolve to agent_one.
    assert runtime_descriptor("one") == {
        "id": "agent:agent_one",
        "agentId": "agent_one",
        "label": "Agent One",
        "kind": "agent",
        "proof": "execution_observed",
    }

    # Manifest-declared tool (previously collapsed to runtime-tool:agent_one due to missing "one" alias).
    propose_loc = runtime_descriptor("one", "propose_location_action")
    assert propose_loc is not None
    assert propose_loc["id"] == "tool:agent_one:propose_location_action"
    assert propose_loc["agentId"] == "agent_one"
    assert propose_loc["proof"] == "execution_observed"

    # Static allowlisted delegation & workspace tools on root Agent One.
    for tool_name in (
        "ask_email_agent",
        "ask_location_agent",
        "ask_documents_agent",
        "ask_memory_agent",
        "ask_consent_agent",
        "ask_connected_systems_agent",
        "finance",
        "files",
        "add_to_pkm",
        "open_gmail_email_draft",
        "propose_calendar_event",
        "calendar_events",
        "propose_drive_share",
        "show_stock_preview",
        "get_market_quotes",
        "run_app_action",
        "open_screen",
    ):
        resolved = runtime_descriptor("one", tool_name)
        assert resolved is not None, tool_name
        assert resolved["id"] == f"tool:agent_one:{tool_name}"
        assert resolved["agentId"] == "agent_one"
        assert resolved["kind"] == "tool"
        assert resolved["proof"] == "execution_observed"

    # Personal World Model subagent static tools.
    for tool_name in ("search_public_web", "assess_identity", "record_findings"):
        resolved = runtime_descriptor("one_personal_world_model", tool_name)
        assert resolved is not None, tool_name
        assert resolved["id"] == f"tool:one_personal_world_model:{tool_name}"
        assert resolved["agentId"] == "agent_one"
        assert resolved["proof"] == "execution_observed"

    # Dynamic/customer MCP tool names must still collapse to runtime-tool:agent_one.
    for agent_name in ("one", "agent_one"):
        private = runtime_descriptor(agent_name, "PRIVATE_CUSTOMER_MCP_TOOL")
        assert private is not None
        assert private["id"] == "runtime-tool:agent_one"
        assert "PRIVATE_CUSTOMER" not in json.dumps(private)

    # Chat-confirmed Memory PKM save observation is admitted under agent_personal_information.
    pkm_save = action_descriptor("observation:agent_pkm_save_confirmation_completed")
    assert pkm_save is not None
    assert pkm_save["agentId"] == "agent_personal_information"
    assert pkm_save["kind"] == "action"
    assert pkm_save["proof"] == "client_reported"
    assert len(catalog["actions"]) < 4096


@pytest.mark.asyncio
async def test_product_activity_plugin_emits_granular_tool_for_one_and_collapses_private_mcp(
    monkeypatch,
):
    monkeypatch.setattr(sdk, "_owner", lambda _: "owner")
    monkeypatch.setattr(sink, "enabled_for", lambda _: True)
    monkeypatch.setattr(sink, "admission", lambda _uid: {"generation": "epoch-1"})
    observations: list[tuple] = []
    monkeypatch.setattr(sink, "observe", lambda *args: observations.append(args))

    plugin = sdk.ProductActivityPlugin("agent_one")
    run = SimpleNamespace(
        user_id="owner",
        invocation_id="inv-1",
        session=SimpleNamespace(state={}),
        agent=SimpleNamespace(name="one"),
    )
    await plugin.before_run_callback(invocation_context=run)

    context = SimpleNamespace(
        user_id="owner",
        agent_name="one",
        invocation_id="inv-1",
        function_call_id="call-1",
        state={},
    )
    await plugin.before_tool_callback(
        tool=SimpleNamespace(name="ask_email_agent"),
        tool_args={"request": "PRIVATE_USER_PROMPT"},
        tool_context=context,
    )
    await plugin.after_tool_callback(
        tool=SimpleNamespace(name="ask_email_agent"),
        tool_args={"request": "PRIVATE_USER_PROMPT"},
        tool_context=context,
        result={"text": "PRIVATE_EMAIL_CONTENT"},
    )
    private_context = SimpleNamespace(
        user_id="owner",
        agent_name="one",
        invocation_id="inv-1",
        function_call_id="call-2",
        state={},
    )
    await plugin.after_tool_callback(
        tool=SimpleNamespace(name="CUSTOMER_SECRET_MCP_TOOL"),
        tool_args={},
        tool_context=private_context,
        result={},
    )
    await plugin.flush()

    assert [(row[2], row[3], row[4], row[5]) for row in observations] == [
        ("tool:agent_one:ask_email_agent", "started", "execution_observed", "call-1"),
        ("tool:agent_one:ask_email_agent", "returned", "execution_observed", "call-1"),
        ("runtime-tool:agent_one", "returned", "execution_observed", "call-2"),
    ]
    assert "PRIVATE_USER_PROMPT" not in repr(observations)
    assert "PRIVATE_EMAIL_CONTENT" not in repr(observations)
    assert "CUSTOMER_SECRET" not in repr(observations)


@pytest.mark.asyncio
async def test_observe_execution_span_records_started_and_terminal_phases_safely(monkeypatch):
    monkeypatch.setattr(sink, "enabled_for", lambda uid: uid == "owner-1")
    monkeypatch.setattr(
        sink,
        "admission",
        lambda _uid: {"generation": "12345678-1234-1234-1234-123456789012"},
    )
    recorded: list[tuple] = []
    monkeypatch.setattr(sink, "observe", lambda *args: recorded.append(args) or True)

    async with sink.observe_execution_span("owner-1", "agent:agent_email", "op-ok"):
        pass

    with pytest.raises(PermissionError):
        async with sink.observe_execution_span("owner-1", "agent:agent_email", "op-blocked"):
            raise PermissionError("consent required")

    with pytest.raises(RuntimeError):
        async with sink.observe_execution_span("owner-1", "agent:agent_email", "op-failed"):
            raise RuntimeError("boom")

    # Disabled users never trigger admission or writes.
    async with sink.observe_execution_span("other-user", "agent:agent_email", "op-ignored"):
        pass

    assert [(row[2], row[3], row[4], row[5]) for row in recorded] == [
        ("agent:agent_email", "started", "execution_observed", "op-ok"),
        ("agent:agent_email", "returned", "execution_observed", "op-ok"),
        ("agent:agent_email", "started", "execution_observed", "op-blocked"),
        ("agent:agent_email", "blocked", "execution_observed", "op-blocked"),
        ("agent:agent_email", "started", "execution_observed", "op-failed"),
        ("agent:agent_email", "failed", "execution_observed", "op-failed"),
    ]


@pytest.mark.asyncio
async def test_observe_execution_span_never_breaks_caller_when_telemetry_sink_fails(monkeypatch):
    monkeypatch.setattr(sink, "enabled_for", lambda _uid: True)
    monkeypatch.setattr(sink, "admission", lambda _uid: (_ for _ in ()).throw(RuntimeError("db down")))

    ran = False
    async with sink.observe_execution_span("owner-1", "agent:agent_location"):
        ran = True
    assert ran is True


@pytest.mark.asyncio
async def test_adk_bridge_dispatch_observes_non_adk_specialists_without_double_counting_nav(
    monkeypatch,
):
    previous = dict(dispatch_mod._REGISTRY)
    dispatch_mod._REGISTRY.clear()
    recorded: list[tuple] = []
    monkeypatch.setattr(sink, "enabled_for", lambda _uid: True)
    monkeypatch.setattr(
        sink,
        "admission",
        lambda _uid: {"generation": "12345678-1234-1234-1234-123456789012"},
    )
    monkeypatch.setattr(sink, "observe", lambda *args: recorded.append(args) or True)

    async def ok_handler(task: A2ATask, _service=None) -> SpecialistTurnResult:
        return SpecialistTurnResult(
            conversation_id=task.conversation_id or "c1",
            text="done",
            directive=None,
            is_complete=True,
            state_changed=False,
            model="test",
        )

    try:
        for agent_id in ("agent_email", "agent_location", "agent_nav", "agent_connected_systems"):
            dispatch_mod.register_specialist(agent_id, ok_handler, service_handler=ok_handler)

        runtime = dispatch_mod.SpecialistRuntime(
            "owner-1", AsyncMock(), AsyncMock(return_value=object())
        )
        task = A2ATask(
            user_id="owner-1",
            consent_token="synthetic",  # noqa: S106
            conversation_id="c1",
            message="hi",
            authority=A2AAuthorityContext(
                subject_user_id="owner-1",
                tenant_id="tenant",
                task_id="task",
                caller_kind="first_party",
                invocation_capabilities=("cap.one.invoke",),
            ),
        )
        with dispatch_mod.bind_specialist_runtime(runtime):
            await dispatch_mod.dispatch("agent_email", task)
            await dispatch_mod.dispatch("agent_location", task)
            await dispatch_mod.dispatch("agent_nav", task)
            await dispatch_mod.dispatch("agent_connected_systems", task)

        emitted = [(row[2], row[3]) for row in recorded]
        assert emitted == [
            ("agent:agent_email", "started"),
            ("agent:agent_email", "returned"),
            ("agent:agent_location", "started"),
            ("agent:agent_location", "returned"),
        ]
    finally:
        dispatch_mod._REGISTRY.clear()
        dispatch_mod._REGISTRY.update(previous)


@pytest.mark.asyncio
async def test_specialist_chat_routes_record_execution_spans_and_chat_key_blocks(monkeypatch):
    import sys

    if sys.platform == "win32" and "fcntl" not in sys.modules:
        # gmail_sensitive_content imports POSIX-only fcntl at module load time.
        monkeypatch.setitem(
            sys.modules,
            "fcntl",
            SimpleNamespace(LOCK_EX=2, LOCK_UN=8, flock=lambda *_args, **_kwargs: None),
        )

    from api.routes.one import email_chat, information_chat, location_chat
    from hushh_mcp.services.chat_key import ChatKeyUnavailableError

    recorded: list[tuple] = []
    monkeypatch.setattr(sink, "enabled_for", lambda _uid: True)
    monkeypatch.setattr(
        sink,
        "admission",
        lambda _uid: {"generation": "12345678-1234-1234-1234-123456789012"},
    )
    monkeypatch.setattr(sink, "observe", lambda *args: recorded.append(args) or True)

    ok_service = SimpleNamespace(
        handle_turn=AsyncMock(
            return_value={
                "conversationId": "c1",
                "response": "ok",
                "isComplete": True,
                "stateChanged": False,
            }
        )
    )
    blocked_service = SimpleNamespace(
        handle_turn=AsyncMock(side_effect=ChatKeyUnavailableError("unlock vault"))
    )

    monkeypatch.setattr(email_chat, "_service", lambda: ok_service)
    monkeypatch.setattr(location_chat, "_service", lambda: blocked_service)
    monkeypatch.setattr(information_chat, "_service", lambda: ok_service)

    token = {"user_id": "owner-1", "token": "synthetic"}
    await email_chat.email_chat(email_chat.EmailChatRequest(message="check mail"), token_data=token)
    with pytest.raises(ChatKeyUnavailableError):
        await location_chat.location_chat(
            location_chat.LocationChatRequest(message="where am i"), token_data=token
        )
    await information_chat.information_chat(
        information_chat.InformationChatRequest(message="what is in my memory"), token_data=token
    )

    assert [(row[2], row[3], row[4]) for row in recorded] == [
        ("agent:agent_email", "started", "execution_observed"),
        ("agent:agent_email", "returned", "execution_observed"),
        ("agent:agent_location", "started", "execution_observed"),
        ("agent:agent_location", "blocked", "execution_observed"),
        ("agent:agent_personal_information", "started", "execution_observed"),
        ("agent:agent_personal_information", "returned", "execution_observed"),
    ]
